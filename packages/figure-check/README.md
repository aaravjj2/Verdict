# figure-check

Zero-dependency ES module (`"type": "module"`) for extracting currency amounts and rates from text and checking figures in an answer against figures recorded from structured results. No DOM usage. MIT licensed.

## Usage

Run from `packages/figure-check/` (for example, `node --input-type=module` with the snippet piped in, or saved as a `.mjs` file):

```js
import { figuresIn, figureText, rememberFigures, checkFigures } from "./index.js";

const ledger = new Map();
rememberFigures(ledger, {
  source: "inv-104",
  data: {
    subtotal_minor: 125050,
    tax_pct: 8.255,
    checks: [
      { rule_id: "cap_check", summary: "Fee of $15.00 within limit of 2500" },
    ],
  },
});
rememberFigures(ledger, { shipping_minor: 900 });

const answer =
  "Subtotal is $1,251, tax is 8.26%, fee is $15.00, shipping is $9.00, discount is $20.00, total is €1,255, and extra is $500.";
const result = checkFigures(answer, ledger, "What if I apply a $20.00 discount?");

console.log({
  found: result.found.map(([fig, where]) => [figureText(fig), where]),
  asked: result.asked.map(figureText),
  missing: result.missing.map(figureText),
  extracted: figuresIn("10% of 100% is 10.0%, and 49.99 is ignored vs 125.00"),
});
```

Output:

```text
{
  found: [
    [ '$1,251.00', 'rounded from $1,250.50, subtotal in inv-104' ],
    [ '$15.00', 'part of a check in inv-104 (cap_check)' ],
    [ '$9.00', 'shipping in record' ],
    [ '8.26%', 'rounded from 8.255%, tax in inv-104' ]
  ],
  asked: [ '$20.00' ],
  missing: [ '€1,255', '$500.00' ],
  extracted: [ 'pct:10', 'usd:12500' ]
}
```

## API

### `figuresIn(text)`

Returns distinct figure keys found in `text` as `"usd:<cents>"`, `"pct:<rate>"`, or `"<currency>:<cents>"` (lowercase ISO code, with `€` mapped to `eur` and `£` mapped to `gbp`). Supported foreign ISO codes: `EUR`, `GBP`, `CHF`, `CAD`, `AUD`, `JPY`, `NZD`, `SEK`, `NOK`, `DKK`, `MXN`, `BRL`, `INR`, `CNY`, `HKD`, `SGD`, `KRW`, `PLN`, `ZAR`.

Recognizes currency prefixes/suffixes (with optional `k`, `thousand`, `m`, `million` scales), `minor unit(s)`/`cent(s)`/`¢`, `_minor` key patterns, `dollar(s)`/`buck(s)`, `%`/`per cent`/`percentage point(s)`/`pp`, and bare two-decimal numbers `>= 100.00`. Each match is blanked before later patterns run so values are not read twice.

- Whole `10%` and `100%` are ignored; decimal forms like `10.0%` and `100.0%` are kept.
- Bare two-decimal numbers below `100.00` (without a unit) are ignored.

### `figureText(figure)`

Formats a figure key for display:

- `usd:<cents>` -> `$1,234.56` (rounded to the nearest minor unit, leading `-` if negative).
- `pct:<rate>` -> `<value>%`.
- Foreign currencies -> `€`/`£` or `<CODE> ` followed by the `en-US` formatted value (two decimals when minor units are non-zero).

### `rememberFigures(ledger, result)`

Walks `result` and records amounts and rates into `ledger` (a `Map` of figure key -> `Map` of source label -> `{ names: Set, checks: Set }`). Non-objects, `null`, `undefined`, and primitives are ignored without throwing.

- Source label: `result.case_ref || result.source || "record"`.
- Wrapper vs flat: if `"data" in result`, walks `result.data` (so `{ data: null }` records nothing); otherwise walks `result` itself.
- Reads `*_minor` fields whose value is a safe integer (`Number.isSafeInteger`), recorded under `checks` if the object has a truthy `rule_id` or under `names` otherwise.
- Reads `*_pct` and `*_pp` fields whose value is non-nullish and finite (`Number.isFinite(Number(item))`), recorded under `names`.
- On objects carrying a truthy `rule_id`, reads `summary` and `message` strings via `figuresIn` plus bare whole integers (not followed by `%` or `pp`) as `usd` minor units, recorded under `checks`.
- Plain formatted dollar strings (like `"$100.00"`) outside a `rule_id` object's `summary` or `message` are not read.
- Field labels strip a trailing `_minor`, `_pct`, or `_pp` and replace `_` with spaces.

### `checkFigures(answer, ledger, question = "")`

Extracts figures from `answer` and returns `{ found, asked, missing }`:

- `found`: array of `[figure, where]` pairs.
  - Exact match in `ledger`: `where` lists each source as `<names> in <source>` (when field names exist) or `part of a check in <source> (<checks>)`, joined by `"; "`.
  - Rounding match when no exact key matches:
    - `pct`: matches when `Number(exact).toFixed(decimals) === value` (where `decimals` is the decimal precision written in `answer`).
    - `usd`: matches whole-dollar rounding for values `>= 100` minor units (`Math.round(Number(exact) / 100) * 100 === Number(value)`).
    - Prefixes `where` with `rounded from <figureText(exact)>, `.
- `asked`: unmatched `usd`/`pct` figures that appear in `figuresIn(question)`.
- `missing`: all other unmatched `usd`/`pct` figures, plus every foreign currency figure (foreign currencies are extracted and formatted, but always placed in `missing` rather than matched against records or `question`).

## Tests

From the repository root:

```sh
node --test tests/js/figure_check.test.mjs
```

## License

MIT — see [LICENSE](./LICENSE).
