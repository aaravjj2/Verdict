from mortgage.services.tasks import _semantic_check, format_task


def test_bound_insurance_needs_positive_coverage_and_a_real_date_if_supplied():
    def reasons(status, **fields):
        return _semantic_check("INSURANCE_BINDER", {"binder_status": status, **fields}, {})

    assert reasons("PENDING") == []
    assert reasons("BOUND", annual_premium_minor=145000)
    assert reasons("BOUND", coverage_amount_minor=0)
    assert reasons("BOUND", coverage_amount_minor=1, effective_date="2026-02-29")
    assert reasons("BOUND", coverage_amount_minor=1, effective_date="2028-02-29") == []


def row(**overrides):
    base = dict(task_id="test", kind="INSURANCE_BINDER", state="REJECTED",
                permitted_fields_json='["annual_premium_minor", "binder_status", "coverage_amount_minor", '
                                      '"effective_date", "open_exception"]',
                instructions="Private finding · investigation run-x",
                expires_at="2026-12-10", origin_run_id="run-x", invited_fee_key=None,
                origin_report_hash="internal", origin_claim_group="observations",
                origin_claim_type="FINANCIAL", origin_claim_index=0, loan_id="loan",
                assignee_principal_id="peer", finding_id="finding")
    base.update(overrides)
    return base


def test_old_investigation_text_never_leaves_lender_view():
    # The scope here is a *fee* scope on a binder kind, so `coverage` can only appear if the sentence came
    # from `kind`: a kind-keyed defect fails this row, a scope-keyed implementation passes it.
    scope = '["amount_minor", "fee_key"]'
    record = row(permitted_fields_json=scope)
    for restricted in (True, False):
        public = format_task(record, loan_ref=None, peer=True, restricted=restricted)
        assert "fee key" in public["instructions"] and "revised amount" in public["instructions"]
        assert "coverage" not in public["instructions"] and "binder status" not in public["instructions"]
        assert "origin" not in public and "Private" not in str(public) and "run-x" not in str(public)
    lender = format_task(record, loan_ref=None, peer=False, restricted=False)
    assert lender["instructions"] == record["instructions"]
    assert lender["origin"]["run_id"] == "run-x"


def test_a_non_list_scope_is_never_handed_to_the_peer_screen():
    """A decoded dict or string must reach the client as an empty list: the inbox calls list methods on it."""
    for stored in ('{"binder_status": true}', '"binder_status"', "null", "42"):
        public = format_task(row(permitted_fields_json=stored), loan_ref=None, peer=True, restricted=True)
        assert public["permitted_fields"] == [], stored
        assert public["instructions"] == "Confirm the details requested for this case.", stored


def test_a_counterparty_amount_has_the_same_upper_limit_as_every_other_amount():
    snapshot = {"disclosures": {"cd": {"fees": [{"fee_key": "title"}]}}}
    check = lambda amount: _semantic_check("TITLE_FEE_REVISION", {"fee_key": "title", "amount_minor": amount}, snapshot)  # noqa: E731
    assert check(999_999_999_999) == []
    assert check(1_000_000_000_000) == ["amount_minor is above the largest supported amount"]
