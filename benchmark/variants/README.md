# Generated Benchmark Variants

These files are **generated** variants derived from CFPB public samples. Each is clearly
labeled and records its source document and transformation. They supplement the
independently sourced CFPB forms under `source-documents/cfpb/`.

None contain real borrower data.

## Naming convention

`{source}_{variant_type}_{sequence}.pdf`

- `le_fixed_rate` / `cd_fixed_rate` — source CFPB sample
- `revised` — different revision number / issue date
- `corrected` — corrected fee amount
- `lender_credits` — non-zero lender credits
- `seller_credits` — non-zero seller credits
- `partial` — partially populated fields (some blank)
- `blank` — blank form
- `unsupported` — corrupt, wrong page count, or mismatched loan ID

## Expected values

See `../expected/expected_values.json` for manually established expected values per
document variant. Held-out variants are listed in `../expected/heldout.json`.
