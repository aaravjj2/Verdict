"""Whatever a document or a request contains, the answer is a decision about it, never a crash or a stuck case."""

from __future__ import annotations

import base64
import json

import pytest

from mortgage.db import one
from tests.conftest import CLOSER, FIX

LOAN = "loan-demo-001"
DISCLOSED, FEE = ["closing_disclosure", "disclosed"], ["closing_disclosure", "fees", 0]


def _upload(env, text: str, kind: str = "closing_disclosure") -> str | None:
    """The state the document ends in, or None when the upload itself is refused."""
    r = env.client.post(f"/v1/loans/{LOAN}/artifacts", headers=CLOSER, json={
        "kind": kind, "mime": "application/json", "filename": "document.json", "content_base64": base64.b64encode(text.encode()).decode()})
    if r.status_code in (400, 422):
        return None
    assert r.status_code == 202, r.text
    env.worker.run_until_idle()
    with env.db.read() as conn:
        return one(conn, "SELECT state FROM artifact_processing WHERE artifact_id = :a", a=r.json()["artifact_id"])["state"]


def _document(path: list, raw: str) -> str:
    """The sample closing disclosure with one value replaced by raw JSON text."""
    doc = json.loads((FIX / "scenario_a" / "closing_disclosure.json").read_text())
    node = doc
    for step in path[:-1]:
        node = node[step]
    node[path[-1]] = "@@"
    return json.dumps(doc).replace('"@@"', raw)


@pytest.mark.parametrize("path, raw", [
    (DISCLOSED + ["apr_pct"], '"1e30"'), (DISCLOSED + ["apr_pct"], '"-7.1"'), (DISCLOSED + ["finance_charge_minor"], "1" + "0" * 40),
    (FEE + ["amount_minor"], "1" + "0" * 40), (FEE + ["label"], '"\\ud800"'), (FEE + ["label"], '"a\\u0000b"'),
    (FEE + ["fee_key"], '"\\ud800"'), (FEE + ["payer"], "[]"), (["closing_disclosure", "issued_on"], '"\\u0000"'),
    (["loan_external_ref"], '"\\ud800"'), (["loan_external_ref"], "{}"), (["closing_disclosure"], "[]"),
    (["closing_disclosure", "revision"], "1" + "0" * 40)])
def test_a_hostile_disclosure_is_refused_and_the_case_still_works(env, path, raw):
    assert _upload(env, _document(path, raw)) in (None, "REJECTED")
    assert _upload(env, _document(FEE + ["label"], '"Origination"')) == "APPLIED"
    assert env.evaluate(LOAN)["status"] == "HELD"


@pytest.mark.parametrize("text", ["\\ud800", "a\\u0000b"])
def test_text_that_cannot_be_stored_is_refused_not_an_error(env, text):
    body = '{"question_text": "%s", "explanation": "%s", "reason": "%s"}' % (text, text, text)
    r = env.client.post(f"/v1/loans/{LOAN}/questions", headers={**CLOSER, "Content-Type": "application/json"}, content=body)
    assert r.status_code == 422 and "text" in r.json()["message"], r.text
    notice = '{"artifact_kind": "title_notice", "loan_external_ref": "SYN-A-0001", "from": "%s", "notes": "%s"}' % (text, text)
    assert _upload(env, notice, "title_notice") is None
