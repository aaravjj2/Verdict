"""Traits of forms from real closings, and the active content that must still be refused.

Each variant is the made-up "overcharged" closing disclosure with one thing changed.
"""

import io

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject, StreamObject, TextStringObject

from mortgage.db import ROOT
from mortgage.services import artifacts, bill_prefill, standard_disclosure

FORMS = ROOT / "tests/fixtures/generated-forms"
LE = (FORMS / "le_overcharged.pdf").read_bytes()
CD = (FORMS / "cd_overcharged.pdf").read_bytes()
URL = "/v1/public/bill-prefill"


def D(**entries):
    return DictionaryObject({NameObject("/" + key): value for key, value in entries.items()})


def N(name):
    return NameObject("/" + name)


def changed(edit=None, *, password=None, algorithm=None, owner="only-the-lender", incremental=False, padding=0):
    writer = (PdfWriter(io.BytesIO(CD), incremental=True) if incremental
              else PdfWriter(clone_from=PdfReader(io.BytesIO(CD))))
    if edit:
        edit(writer)
    if padding:  # bulk, as logos and images add
        stream = StreamObject()
        stream.set_data(bytes(range(256)) * (padding // 256))
        writer.root_object[N("Padding")] = writer._add_object(stream)
    if password is not None:
        writer.encrypt(password, owner, algorithm=algorithm)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def field(writer, *, listed=True, on_page=True, **entries):
    widget = D(Type=N("Annot"), Subtype=N("Widget"), FT=N("Sig"), T=TextStringObject("Borrower"),
               Rect=ArrayObject([NumberObject(0)] * 4), **entries)
    ref = writer._add_object(widget)
    page = writer.pages[0]
    if on_page:
        page[N("Annots")] = writer._add_object(ArrayObject([ref]))
    writer.root_object[N("AcroForm")] = writer._add_object(D(
        Fields=writer._add_object(ArrayObject([ref] if listed else [])), SigFlags=NumberObject(3)))


def opens(action):
    def edit(writer):
        writer.root_object[N("OpenAction")] = action(writer) if callable(action) else action
    return edit


def destination(writer):
    return ArrayObject([writer.pages[0].indirect_reference, N("Fit")])


BENIGN = {
    "signature field": lambda: changed(field),
    "signed afterwards": lambda: changed(field, incremental=True),
    "opens at a page": lambda: changed(opens(destination)),
    "opens with a go-to": lambda: changed(opens(lambda w: D(S=N("GoTo"), D=destination(w)))),
    "locked, RC4": lambda: changed(password="", algorithm="RC4-128"),
    "locked, AES-128": lambda: changed(password="", algorithm="AES-128"),
    "locked, AES-256": lambda: changed(password="", algorithm="AES-256"),
    "large": lambda: changed(padding=3_800_000),
}

SCRIPT = D(S=N("JavaScript"), JS=TextStringObject("app.alert(1)"))
LAUNCH = D(S=N("Launch"), F=TextStringObject("calc.exe"))


def nested_script(writer):
    field(writer)
    widget = writer.pages[0]["/Annots"][0].get_object()
    widget[N("Kids")] = ArrayObject([writer._add_object(D(AA=D(K=SCRIPT)))])


HOSTILE = {
    "script in a field": lambda w: field(w, A=SCRIPT),
    "launch from a field": lambda w: field(w, A=LAUNCH),
    "script on a nested field": nested_script,
    "script on an unlisted widget": lambda w: field(w, listed=False, A=SCRIPT),
    "script on a field with no widget": lambda w: field(w, on_page=False, A=SCRIPT),
    "XFA form": lambda w: w.root_object.__setitem__(N("AcroForm"), D(Fields=ArrayObject(), XFA=ArrayObject())),
    "opens by launching": opens(LAUNCH),
    "opens with a script": opens(SCRIPT),
    "go-to then script": opens(lambda w: D(S=N("GoTo"), D=destination(w), Next=SCRIPT)),
    "opens a web page": opens(D(S=N("URI"), URI=TextStringObject("https://example.invalid/"))),
}


def read(cd):
    return bill_prefill.prefill(LE, cd)


@pytest.mark.parametrize("trait", BENIGN)
def test_an_ordinary_trait_of_a_real_file_is_read_in_full(trait):
    data = BENIGN[trait]()
    assert len(data) <= bill_prefill.MAX_BYTES
    assert read(data) == read(CD)


@pytest.mark.parametrize("trait", [name for name in BENIGN if name != "large"])
def test_stored_uploads_stay_strict(trait):
    data = BENIGN[trait]()
    try:
        artifacts.screen(data, "application/pdf", 4_000_000)
    except Exception:
        return
    assert "document" not in artifacts._extract_pdf(data)


@pytest.mark.parametrize("trait", HOSTILE)
def test_the_parser_refuses_active_content_without_the_byte_screen(trait):
    # Compressed and encrypted files hide names from a byte search, so the structure has to refuse them by itself.
    data = changed(HOSTILE[trait])
    assert "document" not in standard_disclosure.parse(data, read_only=True)


@pytest.mark.parametrize("trait", HOSTILE)
def test_active_content_in_a_locked_file_is_refused(trait):
    with pytest.raises(Exception):
        read(changed(HOSTILE[trait], password="", algorithm="AES-256"))


def post(env, cd):
    return env.client.post(URL, content=LE + cd, headers={
        "Content-Type": "application/octet-stream", "X-Estimate-Bytes": str(len(LE))})


def test_a_file_that_needs_a_password_is_named_as_that(env):
    response = post(env, changed(password="secret", algorithm="AES-256"))
    assert response.status_code == 422 and "needs a password" in response.json()["message"]


def test_a_scan_is_named_as_that(env):
    writer = PdfWriter()
    writer.add_blank_page(612, 792)
    out = io.BytesIO()
    writer.write(out)
    response = post(env, out.getvalue())
    assert response.status_code == 422 and "scan" in response.json()["message"]
