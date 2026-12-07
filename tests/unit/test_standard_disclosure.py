"""Unit tests for the standard Loan Estimate / Closing Disclosure parser."""

import io
import json
import sys
from pathlib import Path

import pytest
from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from mortgage.services.standard_disclosure import (
    EXTRACTION_METHOD,
    PARSER_VERSION,
    ExtractionStatus,
    _detect_document_type,
    _extract_closing_disclosure,
    _extract_loan_estimate,
    _money,
    _rate,
    _iso_date,
    parse,
)

# --------------------------------------------------------------------------- value helpers


def test_money_converts_cents():
    assert _money("$1,234.56") == 123456
    assert _money("162000") == 16200000
    assert _money("+ 82.35") == 8235
    assert _money("$0") == 0
    assert _money(None) is None
    assert _money("") is None


def test_rate_normalizes():
    assert _rate("3.875%") == "3.875"
    assert _rate("4.174") == "4.174"
    assert _rate(None) is None


def test_iso_date_normalizes():
    assert _iso_date("4/15/2013") == "2013-04-15"
    assert _iso_date("2013-04-15") == "2013-04-15"
    assert _iso_date(None) is None


# --------------------------------------------------------------------------- document detection


def test_detect_loan_estimate():
    pages = [["LOAN ESTIMATE", "PAGE 1 OF 3"]]
    assert _detect_document_type(pages) == "loan_estimate"


def test_detect_closing_disclosure():
    pages = [["CLOSING DISCLOSURE", "PAGE 1 OF 5"]]
    assert _detect_document_type(pages) == "closing_disclosure"


def test_detect_unknown():
    pages = [["Some other document", "Not a disclosure"]]
    assert _detect_document_type(pages) is None


# --------------------------------------------------------------------------- LE extraction


def test_extract_loan_estimate_fields():
    text = (
        "DATE ISSUED 2/15/2013\n"
        "LOAN ID # 123456789\n"
        "Loan Amount $162,000\n"
        "Interest Rate 3.875%\n"
        "LOAN TERM 30 years\n"
        "PURPOSE Purchase\n"
        "PRODUCT Fixed Rate\n"
        "RATE LOCK  NO   x   YES, until 4/16/2013 at 5:00 p.m. EDT\n"
        "Principal & Interest\n"
        "Mortgage Insurance\n"
        "Estimated Escrow\n"
        "Amount can increase over time\n"
        " $761.78\n"
        "+ 82\n"
        "+ 206\n"
        "$761.78\n"
        "+ \n"
        "+ 206\n"
        "Estimated Total Monthly Payment $1,050 $968\n"
        "Estimated Closing Costs $8,054\n"
        "Estimated Cash to Close $16,054\n"
        "Annual Percentage Rate (APR) 4.274%\n"
        "Total Interest Percentage (TIP) 69.45%\n"
        "SALE PRICE $180,000\n"
        "LOAN TYPE x  Conventional\n"
        "$0 in Lender Credits.\n"
        "Down Payment/Funds from Borrower $18,000\n"
        "Deposit $10,000\n"
    )
    lines = [text.split("\n")]
    result = _extract_loan_estimate(lines)
    assert result["document_type"] == ("loan_estimate", ExtractionStatus.EXTRACTED)
    assert result["issue_date"] == ("2013-02-15", ExtractionStatus.EXTRACTED)
    assert result["loan_id"] == ("123456789", ExtractionStatus.EXTRACTED)
    assert result["loan_amount_minor"] == (16200000, ExtractionStatus.EXTRACTED)
    assert result["note_rate_pct"] == ("3.875", ExtractionStatus.EXTRACTED)
    assert result["loan_term_months"] == (360, ExtractionStatus.EXTRACTED)
    assert result["loan_purpose"] == ("purchase", ExtractionStatus.EXTRACTED)
    assert result["product"] == ("Fixed Rate", ExtractionStatus.EXTRACTED)
    assert result["rate_lock"] == ("yes", ExtractionStatus.EXTRACTED)
    assert result["sale_price_minor"] == (18000000, ExtractionStatus.EXTRACTED)
    assert result["loan_type"] == ("conventional", ExtractionStatus.EXTRACTED)
    assert result["apr_pct"] == ("4.274", ExtractionStatus.EXTRACTED)
    assert result["total_interest_percentage_pct"] == ("69.45", ExtractionStatus.EXTRACTED)
    assert result["lender_credits_minor"] == (0, ExtractionStatus.EXTRACTED)
    assert result["down_payment_minor"] == (1800000, ExtractionStatus.EXTRACTED)
    assert result["deposit_minor"] == (1000000, ExtractionStatus.EXTRACTED)


# --------------------------------------------------------------------------- CD extraction


def test_extract_closing_disclosure_fields():
    text = (
        "Date Issued 4/15/2013\n"
        "Closing Date 4/15/2013\n"
        "Disbursement Date 4/15/2013\n"
        "LOAN ID # 123456789\n"
        "MIC # 000654321\n"
        "Loan Amount $162,000\n"
        "Interest Rate 3.875%\n"
        "Loan Term 30 years\n"
        "Purpose Purchase\n"
        "Product Fixed Rate\n"
        "Loan Type x  Conventional\n"
        "Sale Price $180,000\n"
        "Property 456 Somewhere Ave\n"
        "Borrower Michael Jones and Mary Stone\n"
        "Seller Steve Cole and Amy Doe\n"
        "Lender Ficus Bank\n"
        "Settlement Agent Epsilon Title Co.\n"
        "File # 12-3456\n"
        "Principal & Interest\n"
        "Mortgage Insurance\n"
        "Estimated Escrow\n"
        "Amount can increase over time\n"
        " $761.78\n"
        "+ 82.35\n"
        "+ 206.13\n"
        "$761.78\n"
        "+ \n"
        "+ 206.13\n"
        "Estimated Total Monthly Payment $1,050.26 $967.91\n"
        "Closing Costs $9,712.10\n"
        "Cash to Close $14,147.26\n"
        "Annual Percentage Rate (APR) 4.174%\n"
        "Finance Charge. The dollar amount the loan will cost you. $118,830.27\n"
        "Amount Financed. The loan amount available after paying your upfront finance charge. $162,000.00\n"
        "Total Interest Percentage (TIP) 69.46%\n"
        "Total of Payments. $285,803.36\n"
        "$0 in Lender Credits.\n"
        "Seller Credit $2,500.00\n"
    )
    lines = [text.split("\n")]
    result = _extract_closing_disclosure(lines)
    assert result["document_type"] == ("closing_disclosure", ExtractionStatus.EXTRACTED)
    assert result["issue_date"] == ("2013-04-15", ExtractionStatus.EXTRACTED)
    assert result["closing_date"] == ("2013-04-15", ExtractionStatus.EXTRACTED)
    assert result["loan_id"] == ("123456789", ExtractionStatus.EXTRACTED)
    assert result["loan_amount_minor"] == (16200000, ExtractionStatus.EXTRACTED)
    assert result["note_rate_pct"] == ("3.875", ExtractionStatus.EXTRACTED)
    assert result["loan_term_months"] == (360, ExtractionStatus.EXTRACTED)
    assert result["loan_purpose"] == ("purchase", ExtractionStatus.EXTRACTED)
    assert result["product"] == ("Fixed Rate", ExtractionStatus.EXTRACTED)
    assert result["loan_type"] == ("conventional", ExtractionStatus.EXTRACTED)
    assert result["sale_price_minor"] == (18000000, ExtractionStatus.EXTRACTED)
    assert result["principal_interest_payment_minor"] == (76178, ExtractionStatus.EXTRACTED)
    assert result["mortgage_insurance_minor"] == (8235, ExtractionStatus.EXTRACTED)
    assert result["estimated_escrow_minor"] == (20613, ExtractionStatus.EXTRACTED)
    assert result["estimated_total_monthly_payment_minor"] == (105026, ExtractionStatus.EXTRACTED)
    assert result["closing_costs_minor"] == (971210, ExtractionStatus.EXTRACTED)
    assert result["cash_to_close_minor"] == (1414726, ExtractionStatus.EXTRACTED)
    assert result["apr_pct"] == ("4.174", ExtractionStatus.EXTRACTED)
    assert result["finance_charge_minor"] == (11883027, ExtractionStatus.EXTRACTED)
    assert result["amount_financed_minor"] == (16200000, ExtractionStatus.EXTRACTED)
    assert result["total_interest_percentage_pct"] == ("69.46", ExtractionStatus.EXTRACTED)
    assert result["total_of_payments_minor"] == (28580336, ExtractionStatus.EXTRACTED)
    assert result["lender_credits_minor"] == (0, ExtractionStatus.EXTRACTED)
    assert result["seller_credits_minor"] == (250000, ExtractionStatus.EXTRACTED)


# --------------------------------------------------------------------------- parse (end-to-end on real CFPB PDFs)

CFPB_LE = Path(__file__).resolve().parents[2] / "benchmark" / "source-documents" / "cfpb" / "le_fixed_rate_sample.pdf"
CFPB_CD = Path(__file__).resolve().parents[2] / "benchmark" / "source-documents" / "cfpb" / "cd_fixed_rate_sample.pdf"


def test_parse_loan_estimate_pdf():
    data = CFPB_LE.read_bytes()
    result = parse(data)
    assert "document" in result
    assert result["document"]["artifact_kind"] == "loan_estimate"
    assert result["document"]["synthetic"] is False
    assert result["document"]["parser_version"] == PARSER_VERSION
    # Check provenance fields exist
    for f in result["fields"]:
        assert "json_pointer" in f
        assert "raw_text" in f
        assert "normalized_value" in f
        assert "extraction_method" in f
        assert f["extraction_method"] == EXTRACTION_METHOD
        assert "parser_version" in f
        assert f["parser_version"] == PARSER_VERSION
        assert "extraction_status" in f


def test_parse_closing_disclosure_pdf():
    data = CFPB_CD.read_bytes()
    result = parse(data)
    assert "document" in result
    assert result["document"]["artifact_kind"] == "closing_disclosure"
    assert result["document"]["synthetic"] is False


def test_parse_unsupported_pdf():
    """A PDF with no TRID form text returns unsupported."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)
    result = parse(buf.getvalue())
    assert "reason" in result
    assert "No Loan Estimate or Closing Disclosure" in result["reason"]


def test_parse_missing_loan_id_is_unsupported():
    """A TRID-looking PDF without a loan ID returns unsupported."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    from pypdf.generic import DecodedStreamObject
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 32 700 Td (CLOSING DISCLOSURE PAGE 1 OF 5) Tj T* (Loan Amount $162,000) Tj T* ET")
    page.replace_contents(stream)
    buf = io.BytesIO()
    writer.write(buf)
    result = parse(buf.getvalue())
    assert "reason" in result


def test_field_provenance_shape():
    """Every extracted field carries the required provenance."""
    data = CFPB_LE.read_bytes()
    result = parse(data)
    assert result["document"]
    for f in result["fields"]:
        assert f["extraction_method"] == EXTRACTION_METHOD
        assert f["parser_version"] == PARSER_VERSION
        assert f["extraction_status"] in {
            ExtractionStatus.EXTRACTED,
            ExtractionStatus.MISSING,
        }
        assert "raw_text" in f
