"""Standard Loan Estimate / Closing Disclosure text-PDF extraction.

Digitally generated, selectable-text CFPB TRID forms only. No OCR, no model,
no external service. The parser abstains (returns ``unsupported``) on anything
it cannot read with selectable text rather than guessing financial values.

Preserves exact decimal precision: money is integer minor units (cents), rates
are decimal strings. Nothing here is a financial snapshot until the arbiter
validates it.
"""

from __future__ import annotations

import io
import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from enum import StrEnum
from typing import Any

PARSER_VERSION = "verdict-standard-disclosure-v3"
EXTRACTION_METHOD = "pdf_text_extract"

MAX_BYTES = 1_000_000
MAX_READ_ONLY_BYTES = 4_000_000  # a signed form with logos is larger; it is read and thrown away
MAX_PAGES = 15
MAX_TEXT = 64_000
MAX_STREAM = 512_000
# Embedded fonts and images are larger than page text, so decoded streams get more room than MAX_STREAM.
MAX_DECODED = 8_000_000

# Root-level active content that makes a PDF unsafe to parse.
ROOT_BLOCKED = {"/OpenAction", "/AA", "/Names", "/AcroForm", "/Collection", "/AF"}
# Page-level active content. /Annots (links, signature widgets) and /XObject
# (images, fonts) are passive and allowed; /AA, /AF, /JS, /JavaScript are
# active and rejected.
PAGE_ACTIVE = {"/AA", "/AF", "/JS", "/JavaScript"}

UNSUPPORTED = (
    "This PDF is not a readable Loan Estimate or Closing Disclosure. "
    "Scanned documents, encrypted files, active content, and unfamiliar layouts "
    "require manual review or a structured JSON export."
)
NOT_A_DISCLOSURE = "No Loan Estimate or Closing Disclosure form detected in this PDF."


class ExtractionStatus(StrEnum):
    EXTRACTED = "extracted"
    CONFIRMED = "confirmed"
    AMBIGUOUS = "ambiguous"
    CONFLICTING = "conflicting"
    MISSING = "missing"
    UNSUPPORTED = "unsupported"


# --------------------------------------------------------------------------- safe reading


def _safe_contents(page) -> bytes:
    """Return page content-stream bytes, or empty bytes if unavailable."""
    try:
        contents = page.get_contents()
        if contents is None:
            return b""
        data = contents.get_data()
        return data if data else b""
    except Exception:
        return b""


class Unreadable(ValueError):
    """A problem the person can do something about: ``password`` or ``scan``."""


def _open(data: bytes, *, read_only: bool):
    from pypdf import PdfReader

    reader = PdfReader(
        io.BytesIO(data),
        strict=True,
        xref_stream_maximum_entries=10_000,
        xref_rebuild_maximum_entries=10_000,
    )
    # Lenders often lock a form against editing with no password needed to open it.
    if reader.is_encrypted and read_only:
        if not reader.decrypt(""):
            raise Unreadable("password")
    elif reader.is_encrypted:
        raise ValueError(UNSUPPORTED)
    return reader


def _listed(node, key: str) -> list:
    """The entries of an array that may be held by reference; ``get`` alone would hand back the reference."""
    return list(node[key]) if key in node else []


def _inert_form(reader) -> bool:
    """Form and signature fields that run nothing when opened, clicked or changed."""
    form = reader.root_object["/AcroForm"]
    if "/XFA" in form:
        return False
    waiting = _listed(form, "/Fields")
    for page in reader.pages:
        for annotation in _listed(page, "/Annots"):
            item = annotation.get_object()
            if "/Subtype" in item and item["/Subtype"] == "/Widget":
                waiting.append(item)
    for _ in range(5_000):
        if not waiting:
            return True
        field = waiting.pop().get_object()
        if "/A" in field or "/AA" in field:
            return False
        waiting += _listed(field, "/Kids")
    return False


def _only_shows_a_page(action) -> bool:
    """An open action that names a page to show first, written as a destination or as a lone go-to."""
    from pypdf.generic import ArrayObject, DictionaryObject

    if isinstance(action, ArrayObject):
        return True
    return (isinstance(action, DictionaryObject) and "/S" in action and action["/S"] == "/GoTo"
            and "/D" in action and "/Next" not in action)


def _read_pages(data: bytes, *, read_only: bool = False):
    reader = _open(data, read_only=read_only)
    blocked = ROOT_BLOCKED.intersection(reader.root_object)
    # Many programs write an empty name table, or one that only names places in the document to jump to.
    if "/Names" in blocked and set(reader.root_object["/Names"]) <= {"/Dests"}:
        blocked.discard("/Names")
    if read_only:
        if "/OpenAction" in blocked and _only_shows_a_page(reader.root_object["/OpenAction"]):
            blocked.discard("/OpenAction")
        if "/AcroForm" in blocked and _inert_form(reader):
            blocked.discard("/AcroForm")
    if blocked:
        raise ValueError(UNSUPPORTED)
    if not 1 <= len(reader.pages) <= MAX_PAGES:
        raise ValueError(UNSUPPORTED)
    total = 0
    for page in reader.pages:
        if PAGE_ACTIVE.intersection(page):
            raise ValueError(UNSUPPORTED)
        stream_data = _safe_contents(page)
        if len(stream_data) > MAX_STREAM:
            raise ValueError(UNSUPPORTED)
        text = page.extract_text() or ""
        # Normalize non-breaking spaces so regex \s matches them
        text = text.replace("\xa0", " ")
        total += len(text)
        if total > MAX_TEXT:
            raise ValueError(UNSUPPORTED)
        yield [line.strip() for line in text.splitlines() if line.strip()]


# Closing Disclosure page 2 has five amount columns, which a text stream runs together. The printed form is fixed
# (Regulation Z, form H-25), so where an amount starts says who paid: points across a page 612 points wide.
# Each layout: where the first fee column starts, where the seller's does, and where "Paid by Others" does.
_WITH_SELLER = (305, 428, 535)
_NO_SELLER = (380, 535, 535)  # the form for a loan with no seller, such as a refinance
_MONEY_ONLY = re.compile(r"\$[0-9][0-9,]*(?:\.[0-9]{2})?")
# Comment 38(f)-1: "(L)" may be printed left of a Paid by Others amount to mark what the lender paid.
# A marked amount without a dollar sign must show cents, so that it is not taken for a row number.
_CENTS = re.compile(r"[0-9][0-9,]*\.[0-9]{2}")
_LENDER_MARK = re.compile(r"\(L\)\s*(?:\$\s*(?=[0-9][0-9,]*(?:\.[0-9]{2})?(?![0-9.]))|(?=[0-9][0-9,]*\.[0-9]{2}(?![0-9])))")


def _payer_rows(data: bytes, *, by_operator: bool, read_only: bool) -> dict[int, list[list[tuple[str, str]]]]:
    """For each page with payer columns, its rows of (payer, amount) from left to right. Keys are page numbers.

    PDF programs differ: some draw each amount with one instruction, readable only there; others encode the letters,
    so an amount and its place are known only from the assembled text. The caller tries both.

    Only when ``read_only``, an amount marked "(L)" is returned as paid by "LENDER" instead of "OTHER".
    """
    found: dict[int, list[list[tuple[str, str]]]] = {}
    for number, page in enumerate(_open(data, read_only=read_only).pages, 1):
        shown = page.extract_text() or ""
        if "Borrower-Paid" not in shown or not ("Seller-Paid" in shown or "Paid by" in shown):
            continue
        first, seller_from, others_from = _WITH_SELLER if "Seller-Paid" in shown else _NO_SELLER
        scale = float(page.mediabox.width) / 612
        rows: dict[int, list[tuple[float, str]]] = {}

        def place(text, cm, tm):
            text = str(text).strip()
            if read_only:
                text = _LENDER_MARK.sub("(L)$", text)
            amount = text.removeprefix("(L)") if read_only else text
            if _MONEY_ONLY.fullmatch(amount) or (read_only and (text == "(L)" or _CENTS.fullmatch(amount))):
                x = (tm[4] * cm[0] + tm[5] * cm[2] + cm[4]) / scale
                if x >= first:
                    rows.setdefault(round(tm[4] * cm[1] + tm[5] * cm[3] + cm[5]), []).append((x, text))

        if by_operator:
            def see(operator, operands, cm, tm):
                if operator in (b"Tj", b"TJ"):
                    text = operands[0] if operator == b"Tj" else "".join(x for x in operands[0] if isinstance(x, str))
                    place(text, cm, tm)

            page.extract_text(visitor_operand_before=see)
        else:
            page.extract_text(visitor_text=lambda text, cm, tm, font, size: place(text, cm, tm))
        found[number] = []
        for y in sorted(rows, reverse=True):
            row, marked = [], False
            for x, text in sorted(rows[y]):
                if text == "(L)":  # drawn apart from its amount
                    marked = True
                    continue
                marked, amount = marked or text.startswith("(L)"), text.removeprefix("(L)")
                if marked:
                    amount = "$" + amount.removeprefix("$")
                elif not amount.startswith("$"):
                    continue
                # The mark takes room, so a marked amount can start a little left of its column.
                who = ("LENDER" if marked and x >= others_from - 40 else
                       "OTHER" if x >= others_from else "SELLER" if x >= seller_from else "BORROWER")
                row.append((who, amount))
                marked = False
            if row:
                found[number].append(row)
    return found


def _paid(line: str, payer: str, amount: int, text: str, fee: dict[str, Any], columns: int = 1) -> dict[str, Any]:
    """``columns``: how many of the amounts at the end of the line are in the payer columns. The rest name the fee."""
    first = list(re.finditer(r"\$[0-9]", line))[-columns]
    label = re.sub(r"^\d{1,2}\s+|\s+Deed:$", "", line[:first.start()].strip()).strip()
    label = re.sub(r"\s+Deed:.*", "", label)
    if re.match(r"Recording Fees?\b", label, re.IGNORECASE):
        label = re.sub(r"\s+Mortgage:.*", "", label)
    if "lender_paid_minor" in fee:
        label = label.replace("(L)", "").strip()
    return {"payer": payer, "amount_minor": amount, "amount_text": text, "label": label or fee["label"],
            "extraction_status": ExtractionStatus.EXTRACTED.value}


def _assign_payers(fees: list[dict[str, Any]], lines_by_page: list[list[str]],
                   payer_rows: dict[int, list[list[tuple[str, str]]]]) -> bool:
    """Say who paid each fee, but only if the borrower's column then adds up to the form's own two totals.

    A form laid out differently fails that sum and is left as it was: amounts unclear, payer unknown.
    """
    totals = []
    for label in ("TOTAL LOAN COSTS", "TOTAL OTHER COSTS"):
        match = next((m for page in lines_by_page for line in page
                      if (m := re.search(rf"{label}\s*\(Borrower-Paid\)\s*(\$[0-9][0-9,.]*)", line))), None)
        totals.append(_money(match[1]) if match else None)
    if None in totals:
        return False
    left = {page: list(enumerate(rows)) for page, rows in payer_rows.items()}
    reached: dict[int, int] = {}  # page -> the lowest row matched so far
    changes, loose = [], []  # loose: a fee with one printed amount that has no position
    # The escrow adjustment has no column of its own and lowers the borrower's total, so it is counted apart.
    adjustments = [f for f in fees if re.match(r"Aggregate\s+Adjustment", f["label"], re.IGNORECASE)]
    for fee in fees:
        if fee in adjustments:
            continue
        line, rows = fee.get("line", ""), left.get(fee["page"], [])
        printed = [m[0] for m in re.finditer(r"\$[0-9][0-9,.]*", line)]
        for i, (height, row) in enumerate(rows):
            amounts = [text for _, text in row]
            if "lender_paid_minor" in fee and not any(who == "LENDER" for who, _ in row):
                continue  # its line was marked, so a row without the lender is another fee's
            if printed[-len(amounts):] != amounts:
                continue
            rows.pop(i)
            # Rows are matched by their amounts, so two equal ones are only told apart by order. A file whose text
            # does not run down the page could swap who paid them, so nothing is assigned from it.
            if height < reached.get(fee["page"], 0):
                return False
            reached[fee["page"]] = height
            # The lender's part is in the Paid by Others column; payer stays one of the three stored values.
            columns = [("OTHER" if who == "LENDER" else who, text) for who, text in row]
            payer = next(p for p in ("BORROWER", "SELLER", "OTHER") if any(p == who for who, _ in columns))
            values = [_money(text) for who, text in columns if who == payer]
            lender = [_money(text) for who, text in row if who == "LENDER"]
            if None not in values + lender:
                new = _paid(line, payer, sum(values),
                            " + ".join(text for who, text in columns if who == payer), fee, len(row))
                if lender:
                    new["lender_paid_minor"] = sum(lender)
                if any(who == "OTHER" for who, _ in row):
                    new["others_paid"] = True
                changes.append((fee, new))
            break
        else:
            if printed and fee["page"] in left and (value := _money(printed[-1])) is not None:
                if "lender_paid_minor" in fee:  # never the borrower's: this way of reading did not place it
                    return False
                loose.append((fee, _paid(line, "BORROWER", value, printed[-1], fee)))
    changed = {id(fee): new for fee, new in changes}
    paid = [changed.get(id(f), f) for f in fees]
    borrower = sum(new["amount_minor"] for new in paid if new.get("payer") == "BORROWER")
    borrower += sum(f["amount_minor"] or 0 for f in adjustments)
    if borrower + sum(new["amount_minor"] for _, new in loose) == sum(totals) and borrower != sum(totals):
        changes, borrower = changes + loose, sum(totals)
    if borrower == sum(totals):
        for fee, new in changes:
            fee.update(new)
        for fee in adjustments:
            fee["payer"] = "BORROWER"
        return True
    return False


# --------------------------------------------------------------------------- value helpers


def _money(value: str | None) -> int | None:
    """Convert a currency string like '$1,234.56' or '+ 82.35' to integer cents."""
    if value is None:
        return None
    match = re.fullmatch(r"\s*([+-]?)\s*\$?(\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(\.\d{1,2})?\s*", value)
    if not match:
        return None
    sign, whole, fraction = match.groups()
    return int(Decimal(sign + whole.replace(",", "") + (fraction or "")) * 100)


_MONEY_VALUE = r"(?<![\d.,$])((?:[+\-]\s*)?\$[0-9][0-9,]*(?:\.[0-9]{1,2})?)(?![0-9.,])"
_RATE_VALUE = r"([0-9]+(?:\.[0-9]+)?%)(?![0-9])"
_DASH = "-–—−"
# "From / To Borrower" beside cash to close: the marked box says who is paid.
_MARK = "xX☒☑✓✔"
_BOX = rf"((?:[☐{_MARK}]|\[\s*[{_MARK}]?\s*\])\s*)?"
_CASH_DIRECTION = re.compile(rf"{_BOX}\bFrom\b(?:\s+Borrower)?\s*{_BOX}\bTo\b\s*{_BOX}\bBorrower\b", re.IGNORECASE)
# A different row label means the first number after it is not this row's value.
_CALC_ROW_BREAK = re.compile(
    r"(?:Loan\s+Amount|Sale\s+Price|Closing\s+Costs|Cash\s+to\s+Close|"
    r"Annual\s+Percentage\s+Rate|Total\s+Interest\s+Percentage|"
    r"Finance\s+Charge\.|Amount\s+Financed\.|Total\s+of\s+Payments\.)"
)


def _calculation_value(label: str, value_pattern: str, lines_by_page: list[list[str]],
                       *, flags: int = re.IGNORECASE) -> tuple[int, str] | None:
    """Return a calculation row's own value, never an adjacent row's number."""
    label_re = re.compile(label, flags)
    value_re = re.compile(value_pattern)
    for page, lines in enumerate(lines_by_page, 1):
        for index, line in enumerate(lines):
            match = label_re.search(line)
            if not match:
                continue
            tail = line[match.end():]
            found = value_re.search(tail)
            if found and not _CALC_ROW_BREAK.search(tail[:found.start()]):
                return page, found.group(1)
            if found or re.search(r"[0-9$%]", tail):
                return None
            # Descriptive text wraps in the PDF, but a new uppercase row is a boundary.
            for continuation in lines[index + 1:index + 4]:
                stripped = continuation.strip()
                if not stripped:
                    continue
                if stripped[0].isupper():
                    return None
                found = value_re.search(stripped)
                if found and not _CALC_ROW_BREAK.search(stripped[:found.start()]):
                    return page, found.group(1)
                if found or re.search(r"[0-9$%]", stripped):
                    return None
            return None
    return None


def _months(value: str) -> int:
    """'30 years' or '29 years 6 months' as months."""
    years, months = (re.findall(r"[0-9]+", value) + ["0"])[:2]
    return int(years) * 12 + int(months)


def _paid_to_borrower(lines_by_page: list[list[str]]) -> bool | None:
    """Which way cash to close goes. None when the form has the two boxes and they do not say."""
    # The form prints each box before its word. A box anywhere else makes the line unclear.
    # Words split over lines count only when no line has them all: a later table repeats them without its boxes.
    found = ([m for lines in lines_by_page for line in lines for m in _CASH_DIRECTION.finditer(line)]
             or [m for lines in lines_by_page for m in _CASH_DIRECTION.finditer("\n".join(lines))])
    marks = {None if m[3] else tuple(bool(re.search(rf"[{_MARK}]", box or "")) for box in m.groups()[:2]) for m in found}
    if not marks or marks == {(True, False)}:
        return False
    return True if marks == {(False, True)} else None


def _financial_fields(lines_by_page: list[list[str]], *, estimate: bool) -> dict[str, Any]:
    """Keep the displayed token and physical page from the same match used to normalize it."""
    pages = ["\n".join(lines) for lines in lines_by_page]
    sources = {}
    fields = {"sources": sources}

    def capture(key, pattern, convert=_money, *, last=False, flags=re.IGNORECASE):
        value, status = None, ExtractionStatus.MISSING
        regex = re.compile(pattern, flags)
        for page, text in enumerate(pages, 1):
            for match in regex.finditer(text):
                raw = match.group(1)
                value = convert(raw)
                status = ExtractionStatus.EXTRACTED if value is not None else ExtractionStatus.AMBIGUOUS
                sources[key] = (page, raw)
                if not last:
                    break
            if not last and key in sources:
                break
        fields[key] = (value, status)

    def calculation(key, label, pattern, convert=_money, *, flags=re.IGNORECASE):
        found = _calculation_value(label, pattern, lines_by_page, flags=flags)
        if found is None:
            fields[key] = (None, ExtractionStatus.MISSING)
            return
        page, raw = found
        value = convert(raw)
        sources[key] = (page, raw)
        fields[key] = (value, ExtractionStatus.EXTRACTED if value is not None else ExtractionStatus.AMBIGUOUS)

    money = r"(?<![\d.,$])(\$[0-9][0-9,]*(?:\.[0-9]{1,2})?)(?![0-9.,])"
    rate = r"([0-9]+(?:\.[0-9]+)?%)"
    capture("loan_amount_minor", r"Loan\s+Amount\s*" + money)
    capture("note_rate_pct", r"Interest\s+Rate\s+" + rate, _rate)
    capture("loan_term_months", r"Loan\s+Term\s+([0-9]{1,3}\s*(?:years?|yrs?\.?)(?:,?\s*[0-9]{1,2}\s*(?:months?|mos?\b\.?))?)", _months)
    capture("sale_price_minor", r"Sale\s+Price\s*" + money)
    calculation("apr_pct", r"Annual\s+Percentage\s+Rate\s*\(APR\)", _RATE_VALUE, _rate)
    calculation("total_interest_percentage_pct", r"Total\s+Interest\s+Percentage\s*\(TIP\)", _RATE_VALUE, _rate)
    capture("estimated_total_monthly_payment_minor", r"Estimated\s+Total\s+Monthly\s+Payment\s+" + money, last=True)
    capture("lender_credits_minor", money + r"\s+in\s+Lender\s+Credits")
    if estimate:
        capture("estimated_closing_costs_minor", r"Estimated\s+Closing\s+Costs\s+" + money)
        capture("estimated_cash_to_close_minor", r"Estimated\s+Cash\s+to\s+Close\s+" + money)
        capture("down_payment_minor", r"Down\s+Payment/Funds\s+from\s+Borrower\s+" + money)
        capture("deposit_minor", r"\bDeposit\s+[-–]?\s*" + money)
    else:
        capture("closing_costs_minor", r"Closing\s+Costs\s+" + money)
        capture("cash_to_close_minor", r"Cash\s+to\s+Close\s+" + money)
        calculation("finance_charge_minor", r"Finance\s+Charge\.", _MONEY_VALUE, flags=0)
        calculation("amount_financed_minor", r"Amount\s+Financed\.", _MONEY_VALUE, flags=0)
        calculation("total_of_payments_minor", r"Total\s+of\s+Payments\.", _MONEY_VALUE)
        capture("seller_credits_minor", r"Seller\s+Credit\s+" + money)
        # Comment 38(h)(3): the part of the lender credit that already repays a broken limit. A statement
        # worded or laid out another way is captured without an amount, so a person reads it.
        capture("cure_in_credit_minor",
                r"(Includes\s+\S+\s+credit\s+for\s+increase\s+in\s+Closing\s+Costs\s+above\s+legal\s+limit"
                r"|credit\s+for\s+increase|above\s+(?:the\s+)?legal\s+limit)",
                lambda said: _money(said.split()[1]) if said.lower().startswith("includes") else None)
    cash = "estimated_cash_to_close_minor" if estimate else "cash_to_close_minor"
    if fields[cash][0]:
        to_borrower = _paid_to_borrower(lines_by_page)
        if to_borrower is None:
            fields[cash] = (None, ExtractionStatus.AMBIGUOUS)
        elif to_borrower:
            fields[cash] = (-fields[cash][0], ExtractionStatus.EXTRACTED)
    pp = _extract_projected_payments(lines_by_page)
    for index, name in enumerate(("principal_interest_payment_minor", "mortgage_insurance_minor", "estimated_escrow_minor")):
        if pp:
            sources[name] = (pp["page"], pp["raw"][index])
            fields[name] = (pp[name], ExtractionStatus.EXTRACTED if pp[name] is not None else ExtractionStatus.AMBIGUOUS)
        else:
            fields[name] = (None, ExtractionStatus.MISSING)
    return fields


def _extract_projected_payments(lines_by_page: list[list[str]]) -> dict[str, Any] | None:
    """Extract P&I, mortgage insurance, and escrow from the Projected Payments table.

    The three labels appear together on one page, followed by the amounts for
    the first years: one payment, then two lines that start with "+". A dash
    there means none, so it must not be skipped for the next line's figure.
    """
    amount = r"[0-9][0-9,.]*"
    for page_index, lines in enumerate(lines_by_page, 1):
        page_text = "\n".join(lines)
        m = re.search(
            r"Principal\s*&\s*Interest.*?Mortgage\s+Insurance.*?Estimated\s+Escrow.*?"
            rf"Amount can increase over time.*?\$({amount})(.*)",
            page_text, re.IGNORECASE | re.DOTALL,
        )
        if not m:
            continue
        # The first years come first: on the payment's own line, or first on each of the next two lines.
        same_line, *below = [re.findall(rf"\+\s*\$?({amount}|[{_DASH}])", line) for line in m[2].split("\n")]
        pair = same_line[:2] or [found[0] for found in below if found][:2]
        if len(pair) < 2:
            continue
        insurance, escrow = (0 if raw in _DASH else _money(raw) for raw in pair)
        return {
            "raw": (m[1], *pair),
            "principal_interest_payment_minor": _money(m[1]),
            "mortgage_insurance_minor": insurance,
            "estimated_escrow_minor": escrow,
            "page": page_index,
        }
    return None


def _rate(value: str | None) -> str | None:
    """Normalize a rate string like '3.875%' to a decimal string '3.875'."""
    if value is None:
        return None
    if re.match(r"\s*[-–—−]", value):
        return None  # a negative rate is not a rate we know how to read; dropping the sign would invent one
    cleaned = re.sub(r"[^0-9.]", "", value)
    if not cleaned:
        return None
    try:
        d = Decimal(cleaned)
        if not d.is_finite():
            return None
        return format(d, "f")
    except InvalidOperation:
        return None


def _iso_date(value: str | None) -> str | None:
    """Normalize '4/15/2013' or '2013-04-15' to ISO '2013-04-15'."""
    if value is None:
        return None
    for fmt in ("%m/%d/%Y", "%Y-%m-%d", "%m-%d-%Y"):
        try:
            return datetime.strptime(value.strip(), fmt).date().isoformat()
        except ValueError:
            continue
    return None


def _first_match(pattern: str, text: str, flags: int = re.IGNORECASE) -> str | None:
    m = re.search(pattern, text, flags)
    if not m:
        return None
    return m.group(1).strip() if m.lastindex else m.group(0).strip()


# Lines on a fee page that carry an amount and are not fees. Whole phrases: "Lender" alone would drop a lender's fee.
_NON_FEE = re.compile(
    r"^(PAGE\s+\d+\s+OF\s+\d+|CLOSING\s+DISCLOSURE|LOAN\s+ESTIMATE|LOAN\s+ID|"
    r"Lender\s+Credits?\b|Seller\s+Credits?\b|Total\s+of\s+Payments|Finance\s+Charge\.|"
    r"Amount\s+Financed\.|Annual\s+Percentage|Total\s+Interest|Loan\s+Calculations|"
    r"TOTAL\s+(?:LOAN|OTHER|CLOSING)\s+COSTS|(?:Loan|Other|Closing)\s+Costs\s+Subtotals)",
    re.IGNORECASE,
)


def _loan_id(text: str) -> str | None:
    """The loan number most pages carry. The form's own footer can run straight into the next words."""
    found = [re.sub(r"(?:LOAN|CLOSING)$", "", value.rstrip("-_./")) for value in
             re.findall(r"LOAN\s+ID\s*#\s*(?!MIC\b)([A-Za-z0-9][A-Za-z0-9\-_./]*)", text, re.IGNORECASE)]
    found = [value for value in found if value]
    return max(found, key=found.count) if found else None


def _detect_document_type(lines_by_page: list[list[str]]) -> str | None:
    """Return 'loan_estimate' or 'closing_disclosure' if a TRID form is found."""
    all_text = "\n".join(" ".join(page) for page in lines_by_page)
    has_le = bool(re.search(r"\bloan\s+estimate\b", all_text, re.IGNORECASE))
    has_cd = bool(re.search(r"\bclosing\s+disclosure\b", all_text, re.IGNORECASE))
    if has_cd and not has_le:
        return "closing_disclosure"
    if has_le and not has_cd:
        return "loan_estimate"
    if has_cd and has_le:
        first = " ".join(lines_by_page[0]) if lines_by_page else ""
        if re.search(r"\bclosing\s+disclosure\b", first, re.IGNORECASE):
            return "closing_disclosure"
        if re.search(r"\bloan\s+estimate\b", first, re.IGNORECASE):
            return "loan_estimate"
    return None


# --------------------------------------------------------------------------- Loan Estimate extraction


def _extract_loan_estimate(lines_by_page: list[list[str]]) -> dict[str, Any]:
    """Extract every supported field from a Loan Estimate form."""
    text = "\n".join(" ".join(page) for page in lines_by_page)

    fields: dict[str, Any] = {}
    fields["document_type"] = ("loan_estimate", ExtractionStatus.EXTRACTED)

    # Issue date: "DATE ISSUED 2/15/2013"
    issued = _first_match(r"DATE\s+ISSUED\s+(\d{1,2}/\d{1,2}/\d{4})", text)
    fields["issue_date"] = (_iso_date(issued) if issued else None,
                            ExtractionStatus.EXTRACTED if issued else ExtractionStatus.MISSING)

    # Closing date is not a standard LE field
    fields["closing_date"] = (None, ExtractionStatus.MISSING)

    # Loan ID
    loan_id = _loan_id(text)
    fields["loan_id"] = (loan_id, ExtractionStatus.EXTRACTED if loan_id else ExtractionStatus.MISSING)

    fields.update(_financial_fields(lines_by_page, estimate=True))

    # Purpose
    purpose = _first_match(r"PURPOSE\s+(Purchase|Refinance)", text)
    fields["loan_purpose"] = (purpose.lower() if purpose else None,
                              ExtractionStatus.EXTRACTED if purpose else ExtractionStatus.MISSING)

    # Product: capture up to the next known field label.
    product_raw = _first_match(r"PRODUCT\s+(.+)", text)
    if product_raw:
        product_raw = re.split(r"\s+(?:RATE LOCK|LOAN TYPE|SALE|PURPOSE|PROPERTY|BORROWER|LENDER)\b",
                               product_raw, maxsplit=1, flags=re.IGNORECASE)[0]
        product = product_raw.strip()
    else:
        product = None
    fields["product"] = (product, ExtractionStatus.EXTRACTED if product else ExtractionStatus.MISSING)

    # Rate lock: look for "x YES" or "NO" after RATE LOCK
    rl_match = re.search(r"RATE\s+LOCK\s+(NO|YES)[\s\S]{0,100}?", text, re.IGNORECASE)
    x_yes = bool(re.search(r"RATE\s+LOCK\s+[NOYES]*\s*x\s+YES", text, re.IGNORECASE))
    if rl_match:
        val = rl_match.group(1).upper()
        locked = x_yes or val == "YES"
        fields["rate_lock"] = ("yes" if locked else "no", ExtractionStatus.EXTRACTED)
    else:
        fields["rate_lock"] = (None, ExtractionStatus.MISSING)

    # Loan type
    loan_type = _first_match(r"LOAN\s+TYPE\s+x\s+(\w+)", text)
    fields["loan_type"] = (loan_type.lower() if loan_type else None,
                           ExtractionStatus.EXTRACTED if loan_type else ExtractionStatus.MISSING)

    # Fees
    fields["fees"] = _extract_fees_generic(lines_by_page, doc_type="loan_estimate")

    return fields


# --------------------------------------------------------------------------- Closing Disclosure extraction


def _extract_closing_disclosure(lines_by_page: list[list[str]]) -> dict[str, Any]:
    """Extract every supported field from a Closing Disclosure form."""
    text = "\n".join(" ".join(page) for page in lines_by_page)

    fields: dict[str, Any] = {}
    fields["document_type"] = ("closing_disclosure", ExtractionStatus.EXTRACTED)

    # Issue date
    issued = _first_match(r"Date\s+Issued\s+(\d{1,2}/\d{1,2}/\d{4})", text)
    fields["issue_date"] = (_iso_date(issued) if issued else None,
                            ExtractionStatus.EXTRACTED if issued else ExtractionStatus.MISSING)

    # Closing date
    closing = _first_match(r"Closing\s+Date\s+(\d{1,2}/\d{1,2}/\d{4})", text)
    fields["closing_date"] = (_iso_date(closing) if closing else None,
                              ExtractionStatus.EXTRACTED if closing else ExtractionStatus.MISSING)

    # Disbursement date
    disb = _first_match(r"Disbursement\s+Date\s+(\d{1,2}/\d{1,2}/\d{4})", text)
    fields["disbursement_date"] = (_iso_date(disb) if disb else None,
                                   ExtractionStatus.EXTRACTED if disb else ExtractionStatus.MISSING)

    # Loan ID
    loan_id = _loan_id(text)
    fields["loan_id"] = (loan_id, ExtractionStatus.EXTRACTED if loan_id else ExtractionStatus.MISSING)

    # MIC number
    mic = _first_match(r"MIC\s*#\s*([0-9]+)", text)
    fields["mic_number"] = (mic, ExtractionStatus.EXTRACTED if mic else ExtractionStatus.MISSING)

    fields.update(_financial_fields(lines_by_page, estimate=False))

    # Purpose
    purpose = _first_match(r"Purpose\s+(Purchase|Refinance)", text)
    fields["loan_purpose"] = (purpose.lower() if purpose else None,
                              ExtractionStatus.EXTRACTED if purpose else ExtractionStatus.MISSING)

    # Product: capture up to the next known field label.
    product_raw = _first_match(r"Product\s+(.+)", text)
    if product_raw:
        upper = product_raw.upper()
        for delimiter in (" LOAN TYPE", " SALE", " PURPOSE", " PROPERTY", " BORROWER", " LENDER"):
            idx = upper.find(delimiter)
            if idx >= 0:
                product_raw = product_raw[:idx]
                break
        product = product_raw.strip()
    else:
        product = None
    fields["product"] = (product, ExtractionStatus.EXTRACTED if product else ExtractionStatus.MISSING)

    # Loan type
    loan_type = _first_match(r"Loan\s+Type\s+x\s+(\w+)", text)
    fields["loan_type"] = (loan_type.lower() if loan_type else None,
                           ExtractionStatus.EXTRACTED if loan_type else ExtractionStatus.MISSING)

    # Property (capture up to next known field)
    prop = _first_match(r"Property\s+(.{1,120}?)(?=\s+Sale\s+Price|\s*$)", text)
    fields["property"] = (prop.strip() if prop else None,
                          ExtractionStatus.EXTRACTED if prop else ExtractionStatus.MISSING)

    # Borrower / Seller / Lender (bounded capture)
    borrower = _first_match(r"Borrower\s+(.{1,120}?)(?=\s+Seller\s+|\s+Lender\s+|\s*$)", text)
    fields["borrower"] = (borrower.strip() if borrower else None,
                          ExtractionStatus.EXTRACTED if borrower else ExtractionStatus.MISSING)

    seller = _first_match(r"Seller\s+(.{1,120}?)(?=\s+Lender\s+|\s*$)", text)
    fields["seller"] = (seller.strip() if seller else None,
                        ExtractionStatus.EXTRACTED if seller else ExtractionStatus.MISSING)

    lender = _first_match(r"Lender\s+(?!Credits)(.{1,80}?)(?=\s+Loan\s+Information|\s*$)", text)
    fields["lender"] = (lender.strip() if lender else None,
                        ExtractionStatus.EXTRACTED if lender else ExtractionStatus.MISSING)

    # Settlement agent
    sa = _first_match(r"Settlement\s+Agent\s+(.{1,80}?)(?=\s+File\s*#|\s*$)", text)
    fields["settlement_agent"] = (sa.strip() if sa else None,
                                  ExtractionStatus.EXTRACTED if sa else ExtractionStatus.MISSING)

    # File number
    fn = _first_match(r"File\s*#\s*([A-Za-z0-9\-]+)", text)
    fields["file_number"] = (fn, ExtractionStatus.EXTRACTED if fn else ExtractionStatus.MISSING)

    # Fees
    fields["fees"] = _extract_fees_generic(lines_by_page, doc_type="closing_disclosure")

    return fields


# --------------------------------------------------------------------------- fee extraction (shared)


_SECTION_HEADER = re.compile(r"^([A-I])\.\s+(.+)")
# How the form's own section titles begin, without spaces and in lower case.
_SECTION_TITLE = {"A": "origination", "B": "services", "C": "services", "D": "total", "E": "taxes",
                  "F": "prepaid", "G": "initialescrow", "H": "other", "I": "total"}
_NUMBERED_ROW = re.compile(r"^\d{1,2}\s+\S")

# Cash-to-close summary rows (LE page 2 / CD page 3) appear on fee-table pages
# but are totals/rollups, not individual fees.
_CASH_TO_CLOSE = re.compile(
    r"^([J-Z]\.\s|[A-Z]\s*\+|Total\s+Closing\s+Costs|Closing\s+Costs\s+Financed|"
    r"Down\s*Payment|Deposit\s*$|Funds\s+for\s+Borrower|Adjustments\s+and\s+Other\s+Credits|"
    r"Estimated\s+Cash\s+to\s+Close)",
    re.IGNORECASE,
)

# The one row that lowers the total. Some forms print it without a dollar sign, or in parentheses.
_AGGREGATE = re.compile(rf"^(?:\d{{1,2}}\s+)?(Aggregate\s+Adjustment)\s*(([{_DASH}\s$(]*)([0-9][0-9,]*(?:\.[0-9]{{1,2}})?)\s*\)?)$", re.IGNORECASE)

# "$17.44 per day" / "$100.83 per month" are unit prices, not the row total.
_UNIT_PRICE_SUFFIX = re.compile(
    r"\s*(?:per\s+(?:day|week|month|year|mo|yr)\b|/\s*(?:day|week|month|year|mo|yr)\b)",
    re.IGNORECASE,
)


_PRINTED = r"\$[0-9][0-9,]*\.[0-9]{2}"
_AMOUNTS_FIRST = re.compile(rf"^((?:{_PRINTED}\s*)+)([0-9]{{2}}(?![0-9,.])\s*\S.*)$")


def _extract_fees_generic(lines_by_page: list[list[str]], doc_type: str) -> list[dict[str, Any]]:
    """Extract fee rows from Loan Costs / Other Costs / Closing Cost Details tables.

    Only pages that contain section headers (A-I) are treated as fee-table pages;
    this prevents extracting rows from Calculating Cash to Close or Loan
    Calculations pages that happen to contain dollar amounts.
    """
    fees: list[dict[str, Any]] = []
    for page_index, lines in enumerate(lines_by_page, 1):
        current_section = None
        # Only process pages that contain section headers (fee tables).
        # Pages like "Calculating Cash to Close" or "Loan Calculations" contain
        # dollar amounts but are not fee tables.
        if not any(_SECTION_HEADER.match(line) for line in lines):
            continue

        for index, line in enumerate(lines):
            # Some programs write a row's amounts before its item number: "$25.0001 Title search".
            if early := _AMOUNTS_FIRST.match(line):
                line = f"{early[2]} {' '.join(re.findall(_PRINTED, early[1]))}"
            # Section header: "A. Origination Charges"
            sec_m = _SECTION_HEADER.match(line)
            if sec_m:
                # A wrapped company name can start with an initial: "A. Smith Title Co. $500.00".
                title = re.sub(r"\s+", "", sec_m.group(2)).lower()
                prev = lines[index - 1] if index else ""
                if (index and not title.startswith(_SECTION_TITLE[sec_m.group(1)])
                        and _NUMBERED_ROW.match(prev) and "$" not in prev):
                    line = f"{prev} {line}"
                else:
                    current_section = sec_m.group(1).strip()
                    continue
            # Payer column headers on CD page 2
            if "Borrower-Paid" in line or "Seller-Paid" in line:
                continue
            # Fee line. D and I are totals; what follows them is cash to close, not fees.
            if current_section in (None, "D", "I") or _NON_FEE.match(line):
                continue
            adjustment = _AGGREGATE.match(line)
            if adjustment:
                label, amount_text = adjustment[1], adjustment[2]
                amount = _money(adjustment[4])
                amount = -amount if adjustment[3].strip(" $") and amount is not None else amount
            else:
                # A text stream loses payer columns. Never choose one of several amounts.
                amounts = [match for match in re.finditer(r"\$[0-9][0-9,.]*", line)
                           if not _UNIT_PRICE_SUFFIX.match(line[match.end():])]
                if not amounts:
                    continue
                amount_text = amounts[0].group(0)
                amount = _money(amount_text) if len(amounts) == 1 else None
                before, after = line[:amounts[0].start()], line[amounts[0].end():]
                label = before.strip()
                # A sign beside the amount may be a minus or only punctuation, so the amount is left for a person.
                # A parenthesis counts only when it closes round the amount, a dash after it only when it touches it.
                lead = re.search(rf"[{_DASH}(]\s*$", before)
                if lead and lead[0][0] == "(" and not re.match(r"\s*\)", after):
                    lead = None
                trail = re.match(rf"\s*\)|[{_DASH}](?!\S)" if lead else rf"[{_DASH}](?!\S)", after)
                if lead or trail:
                    amount = None
                    amount_text = (lead[0] if lead else "") + amount_text + (trail[0] if trail else "")
                    label = before[:lead.start()].strip() if lead else label
                # Remove leading item numbers like "01 " and trailing section letter remnants
                label = re.sub(r"^\d{1,2}\s+", "", label)
                label = re.sub(r"\s+[A-I]\s*$", "", label).strip()
                # Totals and cash-to-close rows share the fee-table page
                if not label or _SECTION_HEADER.match(label) or _CASH_TO_CLOSE.match(label) or _NON_FEE.match(label):
                    continue
            fees.append({
                "section": current_section,
                "label": label,
                "amount_minor": amount,
                "amount_text": amount_text,
                "page": page_index,
                "line": line,
                "payer": None,
                "provider_choice": None,
                "finance_charge": None,
                "tolerance_category": None,
                "extraction_status": ExtractionStatus.EXTRACTED.value if amount is not None else ExtractionStatus.AMBIGUOUS.value,
            })
    return fees


# --------------------------------------------------------------------------- public API


def parse(data: bytes, *, read_only: bool = False) -> dict[str, Any]:
    """Parse a standard LE or CD PDF.

    Returns ``{"document": {...}, "regions": {...}, "fields": [...]}`` on
    success or ``{"reason": str, "rejected": bool}`` on failure.

    The ``document`` dict mirrors the synthetic parser's shape so the existing
    artifact pipeline can consume it, with an added ``fields`` list carrying
    full provenance for every extracted value.
    """
    try:
        pages = list(_read_pages(data, read_only=read_only))
    except Unreadable as exc:
        return {"reason": UNSUPPORTED, "rejected": False, "problem": str(exc)}
    except Exception:
        return {"reason": UNSUPPORTED, "rejected": False}

    if not pages:
        return {"reason": UNSUPPORTED, "rejected": False}

    if read_only and sum(len(line) for page in pages for line in page) < 50:  # pictures of pages carry no text to read
        return {"reason": UNSUPPORTED, "rejected": False, "problem": "scan"}

    doc_type = _detect_document_type(pages)
    if doc_type is None:
        return {"reason": NOT_A_DISCLOSURE, "rejected": False}

    lines_by_page = pages
    # Only the fee importer reads the "(L)" mark; case intake stores what it always did.
    marks = read_only and doc_type == "closing_disclosure"
    if marks:
        lines_by_page = [[_LENDER_MARK.sub("(L) $", line) for line in page] for page in pages]

    if doc_type == "loan_estimate":
        extracted = _extract_loan_estimate(lines_by_page)
    else:
        extracted = _extract_closing_disclosure(lines_by_page)

    # A standard disclosure must at least identify itself and its loan.
    loan_id_val = extracted.get("loan_id")
    loan_id_val = loan_id_val[0] if isinstance(loan_id_val, tuple) else loan_id_val
    if not loan_id_val:
        return {"reason": UNSUPPORTED, "rejected": False}

    if marks:
        for fee in extracted.get("fees", []):
            if "(L)" in fee["line"]:  # unknown until its column is found, and never taken as the buyer's
                fee.update(lender_paid_minor=None, amount_minor=None, label=fee["label"].replace("(L)", "").strip(),
                           extraction_status=ExtractionStatus.AMBIGUOUS.value)

    if doc_type == "closing_disclosure":
        try:
            fees = extracted.get("fees", [])
            any(_assign_payers(fees, lines_by_page, _payer_rows(data, by_operator=way, read_only=read_only)) for way in (True, False))
        except Exception:  # positions are a bonus; without them the amounts stay as cautious as before
            pass
    for fee in extracted.get("fees", []):
        fee.pop("line", None)
        if not read_only:
            fee.pop("others_paid", None)

    # Build provenance records and flat value map
    fields: list[dict[str, Any]] = []
    flat: dict[str, Any] = {}
    regions: dict[str, list] = {}

    def add(pointer: str, value: Any, status: str, page: int | None = None, raw: str | None = None) -> None:
        flat[pointer] = value
        fields.append({
            "json_pointer": pointer,
            "page": page,
            "raw_text": raw if raw is not None else (str(value) if value is not None else ""),
            "normalized_value": value,
            "extraction_method": EXTRACTION_METHOD,
            "parser_version": PARSER_VERSION,
            "extraction_status": status,
            "bbox": None,
        })
        if page is not None:
            regions[pointer] = [page, raw if raw is not None else str(value)]

    scalar_fields = [
        ("/document_type", extracted.get("document_type")),
        ("/issue_date", extracted.get("issue_date")),
        ("/closing_date", extracted.get("closing_date")),
        ("/loan_id", extracted.get("loan_id")),
        ("/loan_amount_minor", extracted.get("loan_amount_minor")),
        ("/note_rate_pct", extracted.get("note_rate_pct")),
        ("/loan_term_months", extracted.get("loan_term_months")),
        ("/loan_purpose", extracted.get("loan_purpose")),
        ("/product", extracted.get("product")),
        ("/sale_price_minor", extracted.get("sale_price_minor")),
    ]

    cd_scalar = [
        ("/disbursement_date", extracted.get("disbursement_date")),
        ("/mic_number", extracted.get("mic_number")),
        ("/loan_type", extracted.get("loan_type")),
        ("/property", extracted.get("property")),
        ("/borrower", extracted.get("borrower")),
        ("/seller", extracted.get("seller")),
        ("/lender", extracted.get("lender")),
        ("/settlement_agent", extracted.get("settlement_agent")),
        ("/file_number", extracted.get("file_number")),
        ("/principal_interest_payment_minor", extracted.get("principal_interest_payment_minor")),
        ("/mortgage_insurance_minor", extracted.get("mortgage_insurance_minor")),
        ("/estimated_escrow_minor", extracted.get("estimated_escrow_minor")),
        ("/estimated_total_monthly_payment_minor", extracted.get("estimated_total_monthly_payment_minor")),
        ("/closing_costs_minor", extracted.get("closing_costs_minor")),
        ("/cash_to_close_minor", extracted.get("cash_to_close_minor")),
        ("/apr_pct", extracted.get("apr_pct")),
        ("/finance_charge_minor", extracted.get("finance_charge_minor")),
        ("/amount_financed_minor", extracted.get("amount_financed_minor")),
        ("/total_interest_percentage_pct", extracted.get("total_interest_percentage_pct")),
        ("/total_of_payments_minor", extracted.get("total_of_payments_minor")),
        ("/lender_credits_minor", extracted.get("lender_credits_minor")),
        ("/seller_credits_minor", extracted.get("seller_credits_minor")),
    ]
    # Most forms make no such statement, and then there is no field to review.
    if extracted.get("cure_in_credit_minor", (None, ExtractionStatus.MISSING))[1] != ExtractionStatus.MISSING:
        cd_scalar.append(("/cure_in_credit_minor", extracted["cure_in_credit_minor"]))

    le_scalar = [
        ("/rate_lock", extracted.get("rate_lock")),
        ("/principal_interest_payment_minor", extracted.get("principal_interest_payment_minor")),
        ("/estimated_escrow_minor", extracted.get("estimated_escrow_minor")),
        ("/estimated_total_monthly_payment_minor", extracted.get("estimated_total_monthly_payment_minor")),
        ("/mortgage_insurance_minor", extracted.get("mortgage_insurance_minor")),
        ("/estimated_closing_costs_minor", extracted.get("estimated_closing_costs_minor")),
        ("/estimated_cash_to_close_minor", extracted.get("estimated_cash_to_close_minor")),
        ("/apr_pct", extracted.get("apr_pct")),
        ("/total_interest_percentage_pct", extracted.get("total_interest_percentage_pct")),
        ("/lender_credits_minor", extracted.get("lender_credits_minor")),
        ("/down_payment_minor", extracted.get("down_payment_minor")),
        ("/deposit_minor", extracted.get("deposit_minor")),
    ]

    scalar_groups = [scalar_fields, cd_scalar if doc_type == "closing_disclosure" else le_scalar]
    for group in scalar_groups:
        for pointer, value in group:
            if isinstance(value, tuple):
                val, status = value
            else:
                val, status = value, ExtractionStatus.EXTRACTED.value if value is not None else ExtractionStatus.MISSING.value
            status_str = status.value if isinstance(status, ExtractionStatus) else status
            page, raw = extracted["sources"].get(pointer[1:], (None, None))
            add(pointer, val, status_str, page, raw)

    # Fees
    prefix = f"/{doc_type}"
    fee_list = extracted.get("fees", [])
    for i, fee in enumerate(fee_list):
        fpointer = f"{prefix}/fees/{i}"
        add(f"{fpointer}/section", fee.get("section"), ExtractionStatus.EXTRACTED.value, fee.get("page"), fee.get("section"))
        add(f"{fpointer}/label", fee.get("label"), ExtractionStatus.EXTRACTED.value, fee.get("page"), fee.get("label"))
        add(f"{fpointer}/amount_minor", fee.get("amount_minor"), fee.get("extraction_status", ExtractionStatus.EXTRACTED.value), fee.get("page"), fee.get("amount_text"))
        add(f"{fpointer}/payer", fee.get("payer"), ExtractionStatus.MISSING.value if fee.get("payer") is None else ExtractionStatus.EXTRACTED.value, fee.get("page"), str(fee.get("payer")))
        add(f"{fpointer}/provider_choice", None, ExtractionStatus.MISSING.value, fee.get("page"), "")
        add(f"{fpointer}/finance_charge", None, ExtractionStatus.MISSING.value, fee.get("page"), "")
        add(f"{fpointer}/tolerance_category", None, ExtractionStatus.MISSING.value, fee.get("page"), "")

    document = {
        "artifact_kind": doc_type,
        "synthetic": False,
        "parser_version": PARSER_VERSION,
        "loan_external_ref": flat.get("/loan_id"),
        "disclosed": {},
        "fees": fee_list,
    }

    if doc_type == "closing_disclosure":
        for key in ("apr_pct", "finance_charge_minor", "amount_financed_minor"):
            if flat.get("/" + key) is not None:
                document["disclosed"][key] = flat["/" + key]

    return {
        "document": document,
        "regions": regions,
        "fields": fields,
        "flat": flat,
        "doc_type": doc_type,
    }


def main() -> None:
    import sys
    import json
    from pypdf import apply_configuration

    if sys.platform.startswith("linux"):
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024,) * 2)
        resource.setrlimit(resource.RLIMIT_CPU, (5, 6))
    try:
        read_only = "--read-only" in sys.argv[1:]
        limit = MAX_READ_ONLY_BYTES if read_only else MAX_BYTES
        data = sys.stdin.buffer.read(limit + 1)
        if not 0 < len(data) <= limit:
            result = {"reason": UNSUPPORTED, "rejected": False}
        else:
            with apply_configuration(maximum_declared_stream_length=limit, array_based_stream_maximum_output_length=MAX_DECODED,
                                     zlib_maximum_output_length=MAX_DECODED, lzw_maximum_output_length=MAX_DECODED,
                                     run_length_maximum_output_length=MAX_DECODED, brotli_maximum_output_length=MAX_DECODED):
                result = parse(data, read_only=read_only)
    except Exception:
        result = {"reason": UNSUPPORTED, "rejected": False}
    sys.stdout.write(json.dumps(result))


if __name__ == "__main__":
    main()
