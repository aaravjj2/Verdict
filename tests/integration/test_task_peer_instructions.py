"""What a counterparty may read in a task's `instructions`, and what only the lender may read.

Two defects motivate this file.

1. The redaction was gated on provenance. `format_task` replaced `instructions` only when
   `origin_run_id` was set, so a task created without an origin — which is every counterparty
   invitation issued through `/v1/loans/{id}/counterparty-invitations`, because that route sends no
   origin — reached the counterparty verbatim. Provenance must not be what decides disclosure.

2. The replacement sentence was chosen by `kind` alone, so it named binder fields on a request whose
   authoritative scope (`permitted_fields`, the column the submission validator enforces) permitted
   something else.

The rule under test: the instructions a counterparty reads are a function of `permitted_fields` —
the same value that governs what it may submit — and of nothing else. A request that permits only
`binder_status` describes `binder_status`. The lender keeps the stored text and the origin.
"""

from __future__ import annotations

import json
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from mortgage import organizations
from mortgage.api.app import create_app
from mortgage.db import ROOT, Database, Settings, clock, execute, one
from mortgage.services import tasks as task_service

ORIGIN = "http://127.0.0.1"
PASS = "synthetic-passphrase-2026"
LENDER_TEXT = "Private finding FINANCIAL claim 0 of run run-internal-7; report 3f" + "a" * 52


def read(response, status: int = 200):
    assert response.status_code == status, (response.status_code, response.text)
    return response.json()


def bearer(identity: dict) -> dict[str, str]:
    return {"Authorization": f"Bearer {identity['token']}"}


def browser(headers: dict[str, str] | None = None) -> dict[str, str]:
    return {"Origin": ORIGIN, "x-verdict-request": "1", **(headers or {})}


@pytest.fixture
def world(tmp_path):
    clock.offset = timedelta(0)
    settings = Settings(f"sqlite:///{tmp_path / 'workspace.db'}", tmp_path / "artifacts", False, b"test-only")
    db = Database(settings.database_url)
    db.migrate()
    tenant = organizations.initialize(db, "Synthetic privacy office")["tenant_id"]
    closer = organizations.enroll(db, tenant, "closer", "Casey Closer", "closer", 1)
    app = create_app(settings, db)
    yield {"db": db, "tenant": tenant, "app": app, "closer": closer,
           "client": TestClient(app, base_url=ORIGIN)}
    db.engine.dispose()


def make_loan(world, ref: str) -> str:
    sample = json.loads((ROOT / "fixtures" / "synthetic" / "scenario_a" / "loan.json").read_bytes())
    terms = {key: sample["loan"][key] for key in
             ("closing_date", "principal_minor", "note_rate_pct", "payment_minor", "term_months")}
    loan = read(world["client"].post("/v1/loans", headers={**bearer(world["closer"]), "Idempotency-Key": f"loan-{ref}"},
                                     json={"external_ref": ref, "terms": terms,
                                           "loan_estimate": sample["disclosures"]["le"]}), 201)
    return loan["loan_id"]


def invite(world, loan_id: str, kind: str, key: str, **extra) -> dict:
    body = {"display_name": f"Synthetic {kind}", "kind": kind, "expires_in_seconds": 3600, **extra}
    return read(world["client"].post(f"/v1/loans/{loan_id}/counterparty-invitations",
                                     headers=browser({**bearer(world["closer"]), "Idempotency-Key": key}),
                                     json=body), 201)


def accept(world, code: str) -> TestClient:
    peer = TestClient(world["app"], base_url=ORIGIN)
    read(peer.post("/v1/invitations/accept", headers=browser(),
                   json={"invitation_code": code, "passphrase": PASS}))
    return peer


def stored_task(world, task_id: str) -> dict:
    with world["db"].read() as conn:
        return one(conn, "SELECT * FROM task WHERE tenant_id = :t AND task_id = :k", t=world["tenant"], k=task_id)


def set_scope(world, task_id: str, permitted: list[str], *, origin: bool) -> None:
    """Rewrite the row the way an older build or an out-of-band fixture could have left it."""
    from mortgage.db import dumps, execute
    with world["db"].tx() as conn:
        execute(conn, """UPDATE task SET permitted_fields_json = :p, instructions = :i,
                         origin_run_id = :r, origin_report_hash = :h, origin_claim_group = :g,
                         origin_claim_type = :y, origin_claim_index = :n
                         WHERE tenant_id = :t AND task_id = :k""",
                p=dumps(permitted), i=LENDER_TEXT,
                r="run-internal-7" if origin else None,
                h=("3f" + "a" * 62) if origin else None,
                g="observations" if origin else None, y="FINANCIAL" if origin else None,
                n=0 if origin else None, t=world["tenant"], k=task_id)


def peer_views(world, peer: TestClient, task_id: str) -> list[dict]:
    detail = read(peer.get(f"/v1/tasks/{task_id}"))
    listed = read(peer.get("/v1/assigned-tasks"))["items"]
    match = [item for item in listed if item["task_id"] == task_id]
    assert len(match) == 1, listed
    return [detail, match[0]]


@pytest.mark.parametrize("origin", [False, True], ids=["no-origin", "with-origin"])
@pytest.mark.parametrize("source", ["api", "stored-row"])
def test_instructions_describe_the_permitted_scope(world, origin, source):
    """A counterparty reads a scope description, never the lender's note, on list and detail alike."""
    loan_id = make_loan(world, f"SYN-PRIV-{str(origin).upper()}-{source.upper()}")
    extra = {"instructions": LENDER_TEXT} if source == "api" else {}
    issued = invite(world, loan_id, "INSURANCE_BINDER", f"k-{origin}-{source}", **extra)
    if source == "api":
        # Assert the storage *before* set_scope rewrites the column, or this proves nothing about the API.
        assert stored_task(world, issued["task_id"])["instructions"] == LENDER_TEXT
    peer = accept(world, issued["invitation_code"])
    # Pin the scope on both paths: this test is about the projection, not about the invite default.
    set_scope(world, issued["task_id"], ["binder_status"], origin=origin)

    for view in peer_views(world, peer, issued["task_id"]):
        assert view["permitted_fields"] == ["binder_status"]
        assert view["instructions"] != LENDER_TEXT
        for leaked in ("Private", "FINANCIAL", "run-internal-7", "3f" + "a" * 52, "report"):
            assert leaked not in view["instructions"], (leaked, view["instructions"])
        assert "binder status" in view["instructions"]
        assert "origin" not in view


def test_lender_keeps_the_stored_text_and_the_origin(world):
    """Redaction is a counterparty projection; the lender's read is unchanged."""
    loan_id = make_loan(world, "SYN-PRIV-LENDER")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-lender")
    set_scope(world, issued["task_id"], ["binder_status"], origin=True)

    detail = read(world["client"].get(f"/v1/tasks/{issued['task_id']}", headers=bearer(world["closer"])))
    assert detail["instructions"] == LENDER_TEXT
    assert detail["origin"]["run_id"] == "run-internal-7"

    listed = read(world["client"].get(f"/v1/loans/{loan_id}/tasks", headers=bearer(world["closer"])))["items"]
    row = next(item for item in listed if item["task_id"] == issued["task_id"])
    assert row["instructions"] == LENDER_TEXT and row["origin"]["run_id"] == "run-internal-7"


def test_wording_follows_scope_not_task_kind(world):
    """An expanded scope is described by its own fields; kind alone must not decide the sentence."""
    loan_id = make_loan(world, "SYN-PRIV-SCOPE")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-scope")
    peer = accept(world, issued["invitation_code"])
    expanded = ["binder_status", "coverage_amount_minor", "annual_premium_minor"]
    set_scope(world, issued["task_id"], expanded, origin=True)

    for view in peer_views(world, peer, issued["task_id"]):
        assert view["permitted_fields"] == expanded
        assert "coverage amount" in view["instructions"]
        assert "annual premium" in view["instructions"]
        assert "fee" not in view["instructions"]


def test_an_insurance_scope_narrowed_to_a_title_fee_reads_as_a_fee(world):
    """The sentence is a function of the stored scope, so a binder task scoped to a fee must not say "binder"."""
    loan_id = make_loan(world, "SYN-PRIV-NARROW")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-narrow")
    peer = accept(world, issued["invitation_code"])
    set_scope(world, issued["task_id"], ["fee_key", "amount_minor"], origin=True)

    for view in peer_views(world, peer, issued["task_id"]):
        assert "the fee key" in view["instructions"]
        assert "the revised amount" in view["instructions"]
        assert "binder status" not in view["instructions"], view["instructions"]
        assert "coverage" not in view["instructions"], view["instructions"]


@pytest.mark.parametrize("permitted", [[], ["unmapped_field"]], ids=["empty-scope", "unmapped-field"])
@pytest.mark.parametrize("origin", [False, True], ids=["no-origin", "with-origin"])
def test_a_scope_with_no_description_never_falls_back_to_the_lender_note(world, permitted, origin):
    """No permitted field means no description to derive; the fallback must still be safe.

    Both origin states are exercised: the null-origin row is the one the original gate let through, so an
    empty scope must not become a second route to the lender's note.
    """
    loan_id = make_loan(world, f"SYN-PRIV-EMPTY-{len(permitted)}-{str(origin).upper()}")
    issued = invite(world, loan_id, "INSURANCE_BINDER", f"k-empty-{len(permitted)}-{origin}")
    peer = accept(world, issued["invitation_code"])
    set_scope(world, issued["task_id"], permitted, origin=origin)

    for view in peer_views(world, peer, issued["task_id"]):
        assert view["permitted_fields"] == permitted
        # Pinned to the exact fallback: a kind-keyed sentence ("binder status, coverage amount, ...")
        # would pass every negative assertion below.
        assert view["instructions"] == "Confirm the details requested for this case.", view["instructions"]
        for leaked in (LENDER_TEXT, "Private", "FINANCIAL", "run-internal-7"):
            assert leaked not in str(view)


def test_crossing_the_kind_boundary_does_not_widen_what_a_peer_reads(world):
    """A binder-kind row whose scope permits a fee must describe the fee, never binder fields.

    This is the sharpest form of the defect: `kind` says INSURANCE_BINDER, so the old sentence named
    binder fields on a request that permits none of them.
    """
    loan_id = make_loan(world, "SYN-PRIV-KIND")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-kind")
    peer = accept(world, issued["invitation_code"])
    set_scope(world, issued["task_id"], ["fee_key"], origin=True)

    for view in peer_views(world, peer, issued["task_id"]):
        assert view["kind"] == "INSURANCE_BINDER"
        assert view["permitted_fields"] == ["fee_key"]
        assert "fee key" in view["instructions"]
        assert "binder status" not in view["instructions"]
        assert "coverage amount" not in view["instructions"]


def test_a_title_kind_row_with_a_binder_scope_describes_only_the_binder_scope(world):
    """The reverse divergence: TITLE_FEE_REVISION kind, binder scope. Wording must follow the scope."""
    loan_id = make_loan(world, "SYN-PRIV-REVERSE")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-reverse")
    peer = accept(world, issued["invitation_code"])
    with world["db"].tx() as conn:
        execute(conn, "UPDATE task SET kind = 'TITLE_FEE_REVISION' WHERE tenant_id = :t AND task_id = :k",
                t=world["tenant"], k=issued["task_id"])
    set_scope(world, issued["task_id"], ["binder_status", "effective_date"], origin=True)

    for view in peer_views(world, peer, issued["task_id"]):
        assert view["kind"] == "TITLE_FEE_REVISION"
        assert "binder status" in view["instructions"] and "effective date" in view["instructions"]
        assert "fee" not in view["instructions"] and "revised amount" not in view["instructions"]


def test_a_malformed_scope_column_degrades_the_row_instead_of_failing_the_read(world):
    """One hand-edited row must not turn the counterparty's whole queue into a 500."""
    loan_id = make_loan(world, "SYN-PRIV-MALFORMED")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-malformed")
    peer = accept(world, issued["invitation_code"])
    for bad in ("not json", "null", '"binder_status"', '{"binder_status": true}'):
        with world["db"].tx() as conn:
            execute(conn, "UPDATE task SET permitted_fields_json = :v, instructions = :i WHERE tenant_id = :t AND task_id = :k",
                    v=bad, i=LENDER_TEXT, t=world["tenant"], k=issued["task_id"])
        for view in peer_views(world, peer, issued["task_id"]):
            # The read still succeeds, and an undecodable scope can never become the lender's note.
            assert LENDER_TEXT not in view["instructions"], (bad, view["instructions"])
            assert "binder status" not in view["instructions"], (bad, view["instructions"])


def test_another_tenant_cannot_read_the_request(world):
    """Cross-tenant reads stay inaccessible whatever the scope says."""
    loan_id = make_loan(world, "SYN-PRIV-TENANT")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-tenant")
    other = organizations.initialize(world["db"], "Other office")
    assert other["tenant_id"] != world["tenant"]
    stranger = organizations.enroll(world["db"], other["tenant_id"], "closer", "Other Closer", "closer", 1)
    assert world["client"].get(f"/v1/tasks/{issued['task_id']}", headers=bearer(stranger)).status_code == 404
    # The stranger's loan list carries no fragment of the request or of the lender's note.
    listing = read(world["client"].get("/v1/loans", headers=bearer(stranger)))
    assert issued["task_id"] not in json.dumps(listing)
    assert LENDER_TEXT not in json.dumps(listing)
    with world["db"].read() as conn:
        assert one(conn, "SELECT COUNT(*) AS n FROM task WHERE tenant_id = :t", t=other["tenant_id"])["n"] == 0


def test_revoked_request_is_unreadable_and_preserved(world):
    """Revocation closes the peer read and leaves the lender's copy, and its redaction, intact."""
    loan_id = make_loan(world, "SYN-PRIV-REVOKE")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-revoke")
    peer = accept(world, issued["invitation_code"])
    set_scope(world, issued["task_id"], ["binder_status"], origin=True)
    before = peer_views(world, peer, issued["task_id"])

    read(world["client"].post(f"/v1/tasks/{issued['task_id']}/access/revoke",
                              headers=browser(bearer(world["closer"])), json={"reason": "synthetic withdrawal"}))

    assert peer.get(f"/v1/tasks/{issued['task_id']}").status_code == 401
    # The peer's whole session is dead, so even its queue refuses it rather than returning an empty list.
    assert peer.get("/v1/assigned-tasks").status_code == 401
    lender = read(world["client"].get(f"/v1/tasks/{issued['task_id']}", headers=bearer(world["closer"])))
    assert lender["instructions"] == LENDER_TEXT and lender["access_revoked"] is True
    # The pre-revocation peer read was redacted, and list and detail agreed before access closed.
    assert LENDER_TEXT not in before[0]["instructions"]
    assert before[0]["instructions"] == before[1]["instructions"]


def test_scope_description_is_pure(world):
    """The description is derived only from permitted fields, so the same scope always reads the same."""
    peer_scope = ["binder_status", "effective_date"]
    first = task_service.peer_instructions(peer_scope)
    assert first == task_service.peer_instructions(list(peer_scope))
    assert "binder status" in first and "effective date" in first
    assert task_service.peer_instructions(["fee_key"]) != first
    assert "binder status" not in task_service.peer_instructions(["fee_key"])
    # No scope worth describing means no field is named at all - never another kind's fields.
    for unnamed in ([], ["unmapped_field"], None, "binder_status", {"binder_status": True}):
        sentence = task_service.peer_instructions(unnamed)
        assert "binder status" not in sentence and "coverage" not in sentence, (unnamed, sentence)
        assert sentence == "Confirm the details requested for this case.", (unnamed, sentence)


def test_the_counterparty_never_reads_an_internal_loan_revision(world):
    """`applied_version` and `expected_version` are fleet bookkeeping the receipt and submit paths already withhold."""
    loan_id = make_loan(world, "SYN-PRIV-VERSION")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-version")
    peer = accept(world, issued["invitation_code"])
    submitted = read(peer.post(f"/v1/tasks/{issued['task_id']}/submissions", headers=browser({"Idempotency-Key": "v-1"}),
                               json={"fields": {"binder_status": "BOUND", "coverage_amount_minor": 25000000,
                                                "effective_date": "2026-11-01"}}), 201)
    assert "evidence_applied_to_version" not in submitted

    detail = read(peer.get(f"/v1/tasks/{issued['task_id']}"))
    listed = next(item for item in read(peer.get("/v1/assigned-tasks"))["items"]
                  if item["task_id"] == issued["task_id"])
    for view in (detail, listed):
        assert view["submissions"], view
        for submission in view["submissions"]:
            assert "applied_version" not in submission, submission
        assert "expected_version" not in view, view

    # The lender keeps both; the peer's detail/list withholding is unconditional for any peer credential.
    lender = read(world["client"].get(f"/v1/loans/{loan_id}/tasks", headers=bearer(world["closer"])))["items"]
    lender_row = next(item for item in lender if item["task_id"] == issued["task_id"])
    assert lender_row["submissions"][0]["applied_version"] is not None
    assert "expected_version" in lender_row


def test_an_organization_level_peer_inbox_publishes_the_same_redacted_shape(world):
    """`/v1/assigned-tasks` has two branches; the org-level one is a different formatter call and must agree."""
    desk = organizations.enroll(world["db"], world["tenant"], "insurance-desk", "Insurance Desk",
                                "insurance_peer", 8, counterparty_org="insurance-desk")
    loan_id = make_loan(world, "SYN-PRIV-ORG")
    issued = read(world["client"].post(f"/v1/loans/{loan_id}/tasks",
                                       headers=browser({**bearer(world["closer"]), "Idempotency-Key": "org-1"}),
                                       json={"kind": "INSURANCE_BINDER", "assignee_principal_id": desk["principal_id"],
                                             "expires_in_seconds": 3600, "instructions": LENDER_TEXT}), 201)
    peer = TestClient(world["app"], base_url=ORIGIN)
    listed = next(item for item in read(peer.get("/v1/assigned-tasks", headers=bearer(desk)))["items"]
                  if item["task_id"] == issued["task_id"])
    detail = read(peer.get(f"/v1/tasks/{issued['task_id']}", headers=bearer(desk)))

    assert "expected_version" not in listed and "expected_version" not in detail
    assert listed["instructions"] == detail["instructions"] != LENDER_TEXT
    assert "binder status" in listed["instructions"] and "Private" not in listed["instructions"]
    # The lender's own list of the same loan still carries the revision and the note.
    lender_row = next(item for item in read(world["client"].get(f"/v1/loans/{loan_id}/tasks",
                                                                headers=bearer(world["closer"])))["items"]
                      if item["task_id"] == issued["task_id"])
    assert lender_row["instructions"] == LENDER_TEXT and "expected_version" in lender_row


def test_a_fee_key_can_only_reach_a_task_scoped_peer(world):
    """The requested fee key and the peer scope are set by one call site, so they cannot diverge.

    `format_task` withholds `requested_fee_key` from an organization-level peer. That is only safe because
    the single route that pins a fee key also scopes the peer to that task; if a future route pinned a fee
    without scoping the peer, it would read a fee scope while the expected key stayed hidden. Guard both.
    """
    loan_id = make_loan(world, "SYN-PRIV-FEE")
    desk = organizations.enroll(world["db"], world["tenant"], "title-desk", "Title Desk", "title_peer", 8,
                                counterparty_org="title-desk")
    # The direct-assignee route accepts no fee key, so it cannot create the divergent state.
    rejected = world["client"].post(f"/v1/loans/{loan_id}/tasks",
                                    headers={**bearer(world["closer"]), "Idempotency-Key": "fee-direct"},
                                    json={"kind": "TITLE_FEE_REVISION", "assignee_principal_id": desk["principal_id"],
                                          "expires_in_seconds": 3600, "fee_key": "title_settlement_fee"})
    assert rejected.status_code == 422, rejected.text
    # Without a pinned fee the organization-level peer reads a scope and no key, and picks its own on submit.
    issued = read(world["client"].post(f"/v1/loans/{loan_id}/tasks",
                                       headers={**bearer(world["closer"]), "Idempotency-Key": "fee-unpinned"},
                                       json={"kind": "TITLE_FEE_REVISION",
                                             "assignee_principal_id": desk["principal_id"],
                                             "expires_in_seconds": 3600}), 201)
    view = read(world["client"].get(f"/v1/tasks/{issued['task_id']}", headers=bearer(desk)))
    assert "fee_key" in view["permitted_fields"]
    assert view.get("requested_fee_key") is None


def test_a_hand_edited_non_list_scope_still_serves_a_list_shaped_payload(world):
    """The inbox calls `.includes`/`.join` on this value, so a decoded dict or string must arrive as []."""
    loan_id = make_loan(world, "SYN-PRIV-SHAPE")
    issued = invite(world, loan_id, "INSURANCE_BINDER", "k-shape")
    peer = accept(world, issued["invitation_code"])
    for bad in ('{"binder_status": true}', '"binder_status"', "null", "42"):
        with world["db"].tx() as conn:
            execute(conn, "UPDATE task SET permitted_fields_json = :v, instructions = :i WHERE tenant_id = :t AND task_id = :k",
                    v=bad, i=LENDER_TEXT, t=world["tenant"], k=issued["task_id"])
        for view in peer_views(world, peer, issued["task_id"]):
            assert view["permitted_fields"] == [], (bad, view)
            assert view["instructions"] == "Confirm the details requested for this case.", (bad, view)
