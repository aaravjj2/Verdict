"""Bounded text extraction for Verdict's explicit synthetic disclosure format."""

import io
import json
import re
import sys
from datetime import date
from itertools import chain

HEADER = "VERDICT SYNTHETIC CLOSING DISCLOSURE 1"
LOAN_ESTIMATE_HEADER = "VERDICT SYNTHETIC LOAN ESTIMATE 1"
HEADERS = {"closing_disclosure": HEADER, "loan_estimate": LOAN_ESTIMATE_HEADER}
KINDS = {header: kind for kind, header in HEADERS.items()}
MAX_BYTES = 1_000_000
MAX_PAGES = 8
MAX_TEXT = 32_000
MAX_STREAM = 512_000
TERMS = ("apr_pct", "finance_charge_minor", "amount_financed_minor")
FEE_FIELDS = ("fee_key", "label", "section", "amount_minor", "tolerance_category", "payer", "provider_choice", "finance_charge")
ROOT_BLOCKED = {"/OpenAction", "/AA", "/Names", "/AcroForm", "/Collection", "/AF"}
UNSUPPORTED = "Use a supported text PDF or the structured JSON export. Scanned and unfamiliar PDFs require manual review."
INVALID = "The Verdict PDF has missing or invalid fields. Compare it with the PDF tutorial or use the structured JSON export."


def read_pages(data):
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data), strict=True, xref_stream_maximum_entries=4_000,
                       xref_rebuild_maximum_entries=4_000)
    if reader.is_encrypted or ROOT_BLOCKED.intersection(reader.root_object) or not 1 <= len(reader.pages) <= MAX_PAGES:
        raise ValueError
    total = 0
    for page in reader.pages:
        resources = page["/Resources"] if "/Resources" in page else {}
        if {"/Annots", "/AA", "/AF"}.intersection(page) or "/XObject" in resources:
            raise ValueError
        contents = page.get_contents()
        if contents is None or len(contents.get_data()) > MAX_STREAM:
            raise ValueError
        text = page.extract_text()
        total += len(text)
        if total > MAX_TEXT:
            raise ValueError
        yield [line.strip() for line in text.splitlines() if line.strip()]


def minor(value):
    if not re.fullmatch(r"[0-9]{1,12}", value):
        raise ValueError
    return int(value)


def parse(data):
    from pypdf import apply_configuration

    with apply_configuration(maximum_declared_stream_length=MAX_STREAM, array_based_stream_maximum_output_length=MAX_STREAM,
                             zlib_maximum_output_length=MAX_STREAM, lzw_maximum_output_length=MAX_STREAM,
                             run_length_maximum_output_length=MAX_STREAM, brotli_maximum_output_length=MAX_STREAM,
                             stream_decoding_work_maximum_length=MAX_STREAM, stream_parsing_work_maximum_count=20_000,
                             page_tree_maximum_entries=64, page_tree_maximum_page_entries=MAX_PAGES):
        return parse_pages(read_pages(data))


def parse_pages(pages):
    document = {"fees": [], "disclosed": {}}
    regions = {}
    values = {}
    names = dict(zip(("Loan reference", "Revision", "Issued on", "APR (%)",
                      "Finance charge (cents)", "Amount financed (cents)"),
                     ("loan_external_ref", "revision", "issued_on", *TERMS)))
    pages = iter(pages)
    first = next(pages, [])
    if not first or first[0] not in KINDS:
        return {"reason": UNSUPPORTED}
    kind = KINDS[first[0]]
    try:
        for page_number, lines in enumerate(chain([first[1:]], pages), 1):
            for line in lines:
                label, sep, value = line.partition(": ")
                key = names.get(label)
                if not sep:
                    raise ValueError
                if label == "Fee":
                    parts = [part.strip() for part in value.split("|")]
                    if len(parts) != len(FEE_FIELDS) or not all(parts) or len(document["fees"]) >= 80:
                        raise ValueError
                    if not re.fullmatch(r"[a-z0-9_]{1,70}", parts[0]) or len(parts[1]) > 100 or parts[-1] not in {"true", "false"}:
                        raise ValueError
                    fee = dict(zip(FEE_FIELDS, parts))
                    fee["amount_minor"] = minor(parts[3])
                    fee["finance_charge"] = parts[-1] == "true"
                    index = len(document["fees"])
                    for name, raw in zip(FEE_FIELDS, parts):
                        regions[f"/{kind}/fees/{index}/{name}"] = [page_number, raw]
                    document["fees"].append(fee)
                    continue
                if key is None or key in values:
                    raise ValueError
                values[key] = value
                pointer = "/loan_external_ref" if key == "loan_external_ref" else (
                    f"/{kind}/disclosed/{key}" if key in TERMS else f"/{kind}/{key}")
                regions[pointer] = [page_number, value]
        if set(values) != set(names.values()) or not document["fees"]:
            raise ValueError
        if not re.fullmatch(r"SYN-[A-Z0-9-]{1,54}", values["loan_external_ref"]):
            raise ValueError
        if not re.fullmatch(r"[0-9]{1,3}(?:\.[0-9]{1,8})?", values["apr_pct"]):
            raise ValueError
        document["revision"] = minor(values["revision"])
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", values["issued_on"]):
            raise ValueError
        document["issued_on"] = date.fromisoformat(values["issued_on"]).isoformat()
        document["disclosed"] = {key: values[key] if key == "apr_pct" else minor(values[key]) for key in TERMS}
    except ValueError:
        return {"reason": INVALID, "rejected": True}
    return {"document": {"artifact_kind": kind, "synthetic": True,
                         "loan_external_ref": values["loan_external_ref"], kind: document},
            "regions": regions}


def main():
    if sys.platform.startswith("linux"):
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024,) * 2)
        resource.setrlimit(resource.RLIMIT_CPU, (4, 5))
    try:
        data = sys.stdin.buffer.read(MAX_BYTES + 1)
        result = parse(data) if 0 < len(data) <= MAX_BYTES else {"reason": UNSUPPORTED}
    except Exception:
        # Parser errors can contain document bytes. Return a fixed diagnostic.
        result = {"reason": UNSUPPORTED}
    sys.stdout.write(json.dumps(result))


if __name__ == "__main__":
    main()
