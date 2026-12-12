"""Export an approved synthetic JSON fixture as a Verdict text PDF."""

import argparse
import io
import json
from pathlib import Path

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from mortgage.services.disclosure_pdf import FEE_FIELDS, HEADERS, MAX_PAGES, parse


def literal(text):
    raw = text.encode("cp1252")
    return b"".join(
        b"\\%03o" % c if c >= 128 or c in b"()\\" or c < 32 else bytes([c])
        for c in raw
    )


def build(document, output):
    if document.get("synthetic") is not True or document.get("artifact_kind") not in HEADERS:
        raise ValueError("A synthetic closing disclosure or loan estimate JSON is required.")
    kind = document["artifact_kind"]
    cd = document[kind]
    terms = cd["disclosed"]
    lines = [
        HEADERS[kind],
        f"Loan reference: {document['loan_external_ref']}",
        f"Revision: {cd['revision']}",
        f"Issued on: {cd['issued_on']}",
        f"APR (%): {terms['apr_pct']}",
        f"Finance charge (cents): {terms['finance_charge_minor']}",
        f"Amount financed (cents): {terms['amount_financed_minor']}",
    ]
    for fee in cd["fees"]:
        values = [fee[key] for key in FEE_FIELDS]
        lines.append("Fee: " + " | ".join(str(value).lower() if type(value) is bool else str(value) for value in values))
    if any(len(line) > 180 or not line.isprintable() for line in lines) or len(lines) > 24 * MAX_PAGES:
        raise ValueError("A field is too long for the PDF interchange format.")
    pdf = PdfWriter()

    def names(values):
        return DictionaryObject({NameObject(key): NameObject(value) for key, value in values.items()})

    for offset in range(0, len(lines), 24):
        page = pdf.add_blank_page(width=792, height=612)
        font = names({"/Type": "/Font", "/Subtype": "/Type1", "/BaseFont": "/Helvetica", "/Encoding": "/WinAnsiEncoding"})
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        rows = [b"BT /F1 8 Tf 15 TL 32 564 Td"]
        for index, line in enumerate(lines[offset:offset + 24]):
            if offset == 0 and index == 0:
                rows.append(b"/F1 15 Tf")
            rows.append(b"(" + literal(line) + b") Tj T*")
            if offset == 0 and index == 0:
                rows.append(b"/F1 8 Tf 20 TL T* 15 TL")
        rows.append(b"ET")
        stream = DecodedStreamObject()
        stream.set_data(b"\n".join(rows))
        page.replace_contents(stream)
    pdf.write(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("json_file", type=Path)
    parser.add_argument("pdf_file", type=Path)
    args = parser.parse_args()
    document = json.loads(args.json_file.read_text(encoding="utf-8"))
    # Verify the same contract the worker consumes before emitting a file.
    buffer = io.BytesIO()
    build(document, buffer)
    data = buffer.getvalue()
    if not parse(data).get("document"):
        raise ValueError("The generated text does not meet the Verdict PDF format.")
    with args.pdf_file.open("xb") as output:
        output.write(data)


if __name__ == "__main__":
    main()
