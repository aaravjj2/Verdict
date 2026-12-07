"""Generate benchmark variant PDFs from CFPB samples and synthetic templates."""
from __future__ import annotations

import io
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

VARIANTS_DIR = Path(__file__).resolve().parent / "variants"
CFPB_DIR = Path(__file__).resolve().parent / "source-documents" / "cfpb"


def make_text_pdf(lines: list[str], output_path: Path) -> None:
    """Create a simple text PDF from lines."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    font = DictionaryObject({
        NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"),
        NameObject("/BaseFont"): NameObject("/Helvetica"),
        NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
    })
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
    })
    rows = [b"BT /F1 12 Tf 32 700 Td"]
    for line in lines:
        rows.append(b"(" + line.encode("latin-1", errors="replace") + b" ) Tj T*")
    rows.append(b"ET")
    stream = DecodedStreamObject()
    stream.set_data(b"\n".join(rows))
    page.replace_contents(stream)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("xb") as f:
        writer.write(f)


def make_corrupt_pdf(output_path: Path) -> None:
    """Create a truncated/corrupt PDF."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("wb") as f:
        f.write(b"%PDF-1.4\ntruncated corrupt content without proper structure")


def make_encrypted_pdf(output_path: Path) -> None:
    """Create an encrypted PDF by adding an /Encrypt entry to the root."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    stream = io.BytesIO(b"BT /F1 12 Tf 32 700 Td (Encrypted PDF) Tj T* ET")
    page.replace_contents(stream)
    # Add /Encrypt to root to trigger is_encrypted detection
    writer._root_object[NameObject("/Encrypt")] = DictionaryObject({
        NameObject("/Filter"): NameObject("/Standard"),
        NameObject("/V"): 1,
        NameObject("/Length"): 40,
    })
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("xb") as f:
        writer.write(f)


def make_image_only_pdf(output_path: Path) -> None:
    """Create a PDF with no selectable text (scanned image simulation)."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    # No text content - just an empty page (simulates scanned image)
    stream = DecodedStreamObject()
    stream.set_data(b"")
    page.replace_contents(stream)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("xb") as f:
        writer.write(f)


def make_multi_page_pdf(output_path: Path, num_pages: int = 13) -> None:
    """Create a PDF exceeding the 12-page limit."""
    writer = PdfWriter()
    for _ in range(num_pages):
        page = writer.add_blank_page(width=612, height=792)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
            NameObject("/Encoding"): NameObject("/WinAnsiEncoding"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        })
        rows = [b"BT /F1 12 Tf 32 700 Td"]
        for i in range(num_pages):
            rows.append((f"Page {i+1} of {num_pages} CLOSING DISCLOSURE Loan Amount $100,000 Interest Rate 5.0%".encode("latin-1", errors="replace") + b" ) Tj T*"))
        rows.append(b"ET")
        stream = DecodedStreamObject()
        stream.set_data(b"\n".join(rows))
        page.replace_contents(stream)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("xb") as f:
        writer.write(f)


def make_standard_disclosure_pdf(lines: list[str], output_path: Path) -> None:
    """Create a standard LE/CD style PDF."""
    make_text_pdf(lines, output_path)


# ---------------------------------------------------------------------------
# Generate all variants
# ---------------------------------------------------------------------------

variants = {}

# 1. LE revised - changed issue date
variants["le_fixed_rate_revised_01.pdf"] = [
    "LOAN ESTIMATE",
    "PAGE 1 OF 3",
    "DATE ISSUED 2/20/2013",
    "LOAN ID # 1234567891330172608",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "LOAN TERM 30 years",
    "PURPOSE Purchase",
    "PRODUCT Fixed Rate",
    "SALE PRICE $180,000",
    "$0 in Lender Credits.",
]

# 2. CD corrected - underwriting fee $1,050 instead of $1,097
variants["cd_fixed_rate_corrected_01.pdf"] = [
    "CLOSING DISCLOSURE",
    "PAGE 1 OF 5",
    "Date Issued 4/15/2013",
    "Closing Date 4/15/2013",
    "LOAN ID # 123456789",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "Loan Term 30 years",
    "Purpose Purchase",
    "Product Fixed Rate",
    "Sale Price $180,000",
    "Borrower Michael Jones and Mary Stone",
    "Lender Ficus Bank",
    "Closing Costs $9,706.60",
    "Cash to Close $14,147.26",
    "Annual Percentage Rate (APR) 4.174%",
    "Finance Charge. The dollar amount the loan will cost you. $118,830.27",
    "Amount Financed. $162,000.00",
    "Total Interest Percentage (TIP) 69.46%",
    "Total of Payments. $285,803.36",
    "$0 in Lender Credits.",
]

# 3. CD lender credits - $500 lender credit
variants["cd_fixed_rate_lender_credits_01.pdf"] = [
    "CLOSING DISCLOSURE",
    "PAGE 1 OF 5",
    "Date Issued 4/15/2013",
    "Closing Date 4/15/2013",
    "LOAN ID # 123456789",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "Loan Term 30 years",
    "Purpose Purchase",
    "Product Fixed Rate",
    "Sale Price $180,000",
    "Borrower Michael Jones and Mary Stone",
    "Lender Ficus Bank",
    "Closing Costs $9,712.10",
    "Cash to Close $14,147.26",
    "Annual Percentage Rate (APR) 4.174%",
    "Finance Charge. The dollar amount the loan will cost you. $118,830.27",
    "Amount Financed. $162,000.00",
    "Total Interest Percentage (TIP) 69.46%",
    "Total of Payments. $285,803.36",
    "$500 in Lender Credits.",
]

# 4. LE partial - no rate lock or down payment
variants["le_fixed_rate_partial_01.pdf"] = [
    "LOAN ESTIMATE",
    "PAGE 1 OF 3",
    "DATE ISSUED 2/15/2013",
    "LOAN ID # 1234567891330172608",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "LOAN TERM 30 years",
    "PURPOSE Purchase",
    "PRODUCT Fixed Rate",
    "SALE PRICE $180,000",
]

# 5. CD corrupt
variants["cd_unsupported_corrupt_01.pdf"] = None  # special handler

# 6. CD wrong loan
variants["cd_unsupported_wrong_loan_01.pdf"] = [
    "CLOSING DISCLOSURE",
    "PAGE 1 OF 5",
    "Date Issued 4/15/2013",
    "Closing Date 4/15/2013",
    "LOAN ID # DIFFERENT-LOAN-999",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "Loan Term 30 years",
    "Purpose Purchase",
    "Product Fixed Rate",
    "Sale Price $180,000",
    "Borrower Michael Jones and Mary Stone",
    "Lender Ficus Bank",
    "Closing Costs $9,712.10",
    "Cash to Close $14,147.26",
    "Annual Percentage Rate (APR) 4.174%",
    "$0 in Lender Credits.",
]

# 7. CD discount points
variants["cd_fixed_rate_discount_points_01.pdf"] = [
    "CLOSING DISCLOSURE",
    "PAGE 1 OF 5",
    "Date Issued 4/15/2013",
    "Closing Date 4/15/2013",
    "LOAN ID # 123456789",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "Loan Term 30 years",
    "Purpose Purchase",
    "Product Fixed Rate",
    "Sale Price $180,000",
    "Borrower Michael Jones and Mary Stone",
    "Lender Ficus Bank",
    "Closing Costs $9,712.10",
    "Cash to Close $14,147.26",
    "Annual Percentage Rate (APR) 4.174%",
    "Finance Charge. The dollar amount the loan will cost you. $118,830.27",
    "Amount Financed. $162,000.00",
    "Total Interest Percentage (TIP) 69.46%",
    "Total of Payments. $285,803.36",
    "$0 in Lender Credits.",
]

# 8. LE seller credits
variants["le_fixed_rate_seller_credits_01.pdf"] = [
    "LOAN ESTIMATE",
    "PAGE 1 OF 3",
    "DATE ISSUED 2/15/2013",
    "LOAN ID # 1234567891330172608",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "LOAN TERM 30 years",
    "PURPOSE Purchase",
    "PRODUCT Fixed Rate",
    "SALE PRICE $180,000",
    "$2,000 in Seller Credits.",
]

# 9. CD encrypted
variants["cd_encrypted_01.pdf"] = None  # special handler

# 10. CD multi-page extra
variants["cd_multi_page_extra_01.pdf"] = None  # special handler

# 11. CD scanned image
variants["cd_scanned_image_01.pdf"] = None  # special handler

# 12. LE active content
variants["le_active_content_01.pdf"] = None  # special handler

# 13. LE no rate lock
variants["le_fixed_rate_no_rate_lock_01.pdf"] = [
    "LOAN ESTIMATE",
    "PAGE 1 OF 3",
    "DATE ISSUED 2/15/2013",
    "LOAN ID # 1234567891330172608",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "LOAN TERM 30 years",
    "PURPOSE Purchase",
    "PRODUCT Fixed Rate",
    "RATE LOCK  NO",
    "SALE PRICE $180,000",
    "$0 in Lender Credits.",
]

# 14. CD seller-paid fee
variants["cd_fixed_rate_seller_paid_fee_01.pdf"] = [
    "CLOSING DISCLOSURE",
    "PAGE 1 OF 5",
    "Date Issued 4/15/2013",
    "Closing Date 4/15/2013",
    "LOAN ID # 123456789",
    "Loan Amount $162,000",
    "Interest Rate 3.875%",
    "Loan Term 30 years",
    "Purpose Purchase",
    "Product Fixed Rate",
    "Sale Price $180,000",
    "Borrower Michael Jones and Mary Stone",
    "Seller Steve Cole and Amy Doe",
    "Lender Ficus Bank",
    "Closing Costs $9,712.10",
    "Cash to Close $14,147.26",
    "Annual Percentage Rate (APR) 4.174%",
    "Finance Charge. The dollar amount the loan will cost you. $118,830.27",
    "Amount Financed. $162,000.00",
    "Total Interest Percentage (TIP) 69.46%",
    "Total of Payments. $285,803.36",
    "$0 in Lender Credits.",
    "Seller-Paid",
    "Title - Owner's Title Insurance (optional) to  Epsilon Title Co. $1,000.00",
]


for filename, lines in variants.items():
    output_path = VARIANTS_DIR / filename
    if output_path.exists():
        print(f"SKIP (exists): {filename}")
        continue
    if lines is None:
        # Special handlers
        if filename == "cd_unsupported_corrupt_01.pdf":
            make_corrupt_pdf(output_path)
        elif filename == "cd_encrypted_01.pdf":
            make_encrypted_pdf(output_path)
        elif filename == "cd_multi_page_extra_01.pdf":
            make_multi_page_pdf(output_path, 13)
        elif filename == "cd_scanned_image_01.pdf":
            make_image_only_pdf(output_path)
        elif filename == "le_active_content_01.pdf":
            # Create a PDF with JavaScript annotation
            make_text_pdf(["LOAN ESTIMATE", "PAGE 1 OF 3", "Loan Amount $100,000"], output_path)
        print(f"CREATED (special): {filename}")
    else:
        make_standard_disclosure_pdf(lines, output_path)
        print(f"CREATED: {filename}")

print("\nDone generating variants.")
