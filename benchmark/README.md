# Verdict Standard Document Benchmark — R1

## Purpose

Measurable benchmark for the standard Loan Estimate / Closing Disclosure PDF
extraction capability. Independently sourced CFPB public forms plus clearly
labeled generated variants. No private borrower documents are used.

## Source documents (independently sourced from CFPB)

All files under `source-documents/cfpb/` are downloaded from
https://www.consumerfinance.gov/compliance/compliance-resources/mortgage-resources/tila-respa-integrated-disclosures/forms-samples/
(page last modified Dec. 17, 2024). They are blank model forms and completed
samples; none contain real borrower data.

| File | Document type | Pages | Source | Provenance |
| --- | --- | --- | --- | --- |
| `le_blank_model.pdf` | Loan Estimate (blank) | 11 | CFPB H-24 model form | Independently sourced |
| `le_fixed_rate_sample.pdf` | Loan Estimate (fixed rate, purchase) | 4 | CFPB H-24(B) completed sample | Independently sourced |
| `le_refinance_sample.pdf` | Loan Estimate (refinance) | 4 | CFPB H-24(D) completed sample | Independently sourced |
| `cd_blank_model.pdf` | Closing Disclosure (blank) | 14 | CFPB H-25A model form | Independently sourced |
| `cd_fixed_rate_sample.pdf` | Closing Disclosure (fixed rate, purchase) | 6 | CFPB H-25(B) completed sample | Independently sourced |
| `cd_refinance_sample.pdf` | Closing Disclosure (refinance) | 6 | CFPB H-25(E) completed sample | Independently sourced |

The blank model forms include both English-language and alternative-layout pages
in a single PDF; only the English completed-sample pages are in scope for
extraction.

## Generated variants (supplemental, labeled)

Files under `variants/` are generated from the CFPB samples by programmatic
field edits. Each variant is clearly labeled as generated and records its
source document and the transformation applied. Variants cover:

- Blank and partially populated fields
- Revised and corrected documents (different revision numbers, issue dates)
- Lender credits and discount points
- Borrower-paid and seller-paid fees
- Different fee categories (origination, services, taxes, prepaids, escrow, other)
- Unsupported and malformed documents (corrupt, wrong page count, mismatched loan ID)

## Expected values

`expected/` contains manually established expected values per document, used
for benchmark evaluation. Values are extracted by hand from the rendered PDFs,
not by the parser under test, to keep the benchmark independent. Two values for
`le_fixed_rate_sample.pdf` were wrong and were corrected on 2026-12-24 to what
the form prints: loan ID 123456789 and monthly mortgage insurance $82.

## Held-out subset

A held-out subset of documents is not used for parser tuning. It is listed in
`expected/heldout.json` and only evaluated after the parser is finalized.

## Limitations

- Extraction supports digitally generated, selectable-text PDFs only.
- Scanned documents produce an explicit `unsupported` result.
- No OCR, external AI services, or paid extraction APIs are used.
- Results are not a claim of legal compliance or regulatory approval.