"""Extract selectable text from all CFPB benchmark PDFs for reference."""
from pypdf import PdfReader
import os, json

cfpb_dir = os.path.join(os.path.dirname(__file__), "source-documents", "cfpb")
output = {}
for f in sorted(os.listdir(cfpb_dir)):
    if not f.endswith(".pdf"):
        continue
    path = os.path.join(cfpb_dir, f)
    reader = PdfReader(path)
    pages = []
    for i, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        pages.append({"page": i + 1, "text": text})
    output[f] = {
        "pages": len(reader.pages),
        "encrypted": reader.is_encrypted,
        "pages_data": pages,
    }

out_path = os.path.join(os.path.dirname(__file__), "source-documents", "extracted_text.json")
with open(out_path, "w") as out:
    json.dump(output, out, indent=2)
print("Extracted text saved to", out_path)
for k, v in output.items():
    print(f"  {k}: {v['pages']} pages, encrypted={v['encrypted']}")
