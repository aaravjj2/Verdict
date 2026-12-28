// Unit tests for packages/figure-check.
// Run: node --test tests/js/figure_check.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  checkFigures,
  figuresIn,
  figureText,
  rememberFigures,
} from "../../packages/figure-check/index.js";

const INVOICE = {
  case_ref: "INV-2026-0001",
  data: {
    totals: { subtotal_minor: 61500, service_fee_minor: 49500, small_rounding_minor: 40 },
    rates: { discount_pct: "7.1288", tax_pct: "7.1163", delta_pp: 0.25 },
    computed: { annual_total_minor: 56318128 },
    checks: [
      {
        rule_id: "CAP_LIMIT",
        amount_minor: 12000,
        summary: "10% cap: actual 298000 vs limit 286000 minor units",
      },
      {
        rule_id: "FEE_MATCH",
        amount_minor: 61500,
        message: "Expected fee 61500; recorded credit 0; gap 61500",
      },
      {
        rule_id: "RATE_CHECK",
        amount_minor: null,
        summary: "Quoted 7.1163% vs actual 7.1288% (delta 0.0124643 pp; limit 0.125 pp)",
      },
    ],
  },
};

const ledger = new Map();
rememberFigures(ledger, INVOICE);
const where = (answer, activeLedger = ledger) => Object.fromEntries(checkFigures(answer, activeLedger).found);

test("amounts and rates in a record are found with field labels, rule_id sources, and source labels", () => {
  const result = checkFigures(
    "Subtotal $615.00, tax 7.1163%, discount 7.1288%, delta 0.25 pp, cap value $2,980.00, and check amount $120.00.",
    ledger,
  );
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.asked, []);
  const found = Object.fromEntries(result.found);

  assert.equal(found["usd:61500"], "subtotal in INV-2026-0001");
  assert.equal(found["pct:7.1163"], "tax in INV-2026-0001");
  assert.equal(found["pct:7.1288"], "discount in INV-2026-0001");
  assert.equal(found["pct:0.25"], "delta in INV-2026-0001");
  assert.equal(found["usd:298000"], "part of a check in INV-2026-0001 (CAP_LIMIT)");
  assert.equal(found["usd:12000"], "part of a check in INV-2026-0001 (CAP_LIMIT)");

  const multi = new Map(ledger);
  rememberFigures(multi, { source: "ORD-2026-0042", data: { totals: { subtotal_minor: 61500, balance_minor: 2500 } } });
  rememberFigures(multi, { data: { totals: { handling_minor: 3500 } } });

  assert.equal(where("$615.00", multi)["usd:61500"], "subtotal in INV-2026-0001; subtotal in ORD-2026-0042");
  assert.equal(where("$25.00", multi)["usd:2500"], "balance in ORD-2026-0042");
  assert.equal(where("$35.00", multi)["usd:3500"], "handling in record");
});

test("made-up amounts, made-up rates, sums of real amounts, and foreign currencies are missing", () => {
  const result = checkFigures(
    "Total $1,110.00 ($615.00 + $495.00), fee $999.00, rate 9.5%, and €500.",
    ledger,
  );
  assert.deepEqual(result.found.map(([figure]) => figure), ["usd:61500", "usd:49500"]);
  assert.deepEqual(result.asked, []);
  assert.deepEqual(result.missing, ["eur:50000", "usd:111000", "usd:99900", "pct:9.5"]);

  // Foreign currencies remain missing even when present in the ledger.
  const withForeign = new Map(ledger);
  withForeign.set("eur:50000", new Map());
  assert.deepEqual(checkFigures("€500", withForeign).missing, ["eur:50000"]);
});

test("honest rounding passes with rounded from label; wrong and sub-dollar rounding are missing", () => {
  const ok = checkFigures("$0, 7.13%, 7.1%, 7%, and $563,181", ledger);
  assert.deepEqual(ok.missing, []);
  const found = Object.fromEntries(ok.found);
  assert.equal(found["usd:0"], "part of a check in INV-2026-0001 (FEE_MATCH)");
  assert.match(found["pct:7.13"], /^rounded from 7\.1288%, discount in INV-2026-0001$/);
  assert.match(found["pct:7.1"], /^rounded from 7\.1288%, discount in INV-2026-0001$/);
  assert.match(found["pct:7"], /^rounded from 7\.1288%, discount in INV-2026-0001$/);
  assert.match(found["usd:56318100"], /^rounded from \$563,181\.28, annual total in INV-2026-0001$/);

  assert.deepEqual(
    checkFigures("7.14% and $563,182", ledger).missing,
    ["usd:56318200", "pct:7.14"],
  );

  // Sub-dollar rounding (< 100 minor units) must not match via roundedFrom.
  const subDollar = new Map();
  rememberFigures(subDollar, { source: "ACC-1", data: { tiny_fee_minor: 40, unit_fee_minor: 99 } });
  assert.deepEqual(checkFigures("$0 and $0.50 and $0.90", subDollar).missing, ["usd:0", "usd:50", "usd:90"]);
  assert.equal(checkFigures("$1", subDollar).found[0][1], "rounded from $0.99, unit fee in ACC-1");
});

test("figuresIn and figureText handle supported formats, scales, negatives, foreign currencies, and non-figures", () => {
  for (const text of [
    "$1,110.00",
    "$1110",
    "US$1,110",
    "USD 1110",
    "1,110 USD",
    "1,110 dollars",
    "1,110 bucks",
    "111000 cents",
    "111,000 minor units",
    "111000¢",
    "1,110.00",
    "$1.11k",
    "subtotal_minor: 111000",
  ]) {
    assert.deepEqual(figuresIn(text), ["usd:111000"], text);
  }

  assert.deepEqual(figuresIn("$2.5k"), ["usd:250000"]);
  assert.deepEqual(figuresIn("$2.5 thousand"), ["usd:250000"]);
  assert.deepEqual(figuresIn("$1.2m"), ["usd:120000000"]);
  assert.deepEqual(figuresIn("$1.2 million"), ["usd:120000000"]);
  assert.deepEqual(figuresIn("1.5m USD"), ["usd:150000000"]);
  assert.deepEqual(figuresIn("€2.5k"), ["eur:250000"]);
  assert.deepEqual(figuresIn("2 million EUR"), ["eur:200000000"]);

  for (const text of ["$-615", "-$615", "−$615", "adjustment (-$615)", "USD -615", "-615 USD"]) {
    assert.deepEqual(figuresIn(text), ["usd:61500"], text);
  }
  assert.deepEqual(figuresIn("$1,000-$615"), ["usd:100000", "usd:61500"]);
  assert.deepEqual(figuresIn("$1,000 - $615"), ["usd:100000", "usd:61500"]);

  assert.deepEqual(figuresIn("€9,999"), ["eur:999900"]);
  assert.deepEqual(figuresIn("€9,999.50"), ["eur:999950"]);
  assert.deepEqual(figuresIn("£500"), ["gbp:50000"]);
  assert.deepEqual(figuresIn("9,999 EUR"), ["eur:999900"]);
  assert.deepEqual(figuresIn("GBP 500"), ["gbp:50000"]);
  assert.deepEqual(figuresIn("€9,999 EUR"), ["eur:999900"]);
  assert.deepEqual(figuresIn("$9,999 USD"), ["usd:999900"]);
  assert.deepEqual(figuresIn("CHF 999.00"), ["chf:99900"]);
  assert.deepEqual(figuresIn("999 CHF"), ["chf:99900"]);
  assert.deepEqual(figuresIn("CAD 500"), ["cad:50000"]);
  assert.deepEqual(figuresIn("250.25 JPY"), ["jpy:25025"]);

  assert.deepEqual(figuresIn("7.1288 percent, or 7.1288%"), ["pct:7.1288"]);
  assert.deepEqual(figuresIn("12 per cent"), ["pct:12"]);
  assert.deepEqual(figuresIn("0.5 percentage points"), ["pct:0.5"]);
  assert.deepEqual(figuresIn("1.25 pp"), ["pct:1.25"]);
  assert.deepEqual(figuresIn("10.0%"), ["pct:10"]);

  // Plain two-decimal numbers >= 100 are parsed; values below 100 and bare rates are not.
  assert.deepEqual(figuresIn("Balance due 999.00."), ["usd:99900"]);
  assert.deepEqual(figuresIn("12,345.67"), ["usd:1234567"]);
  assert.deepEqual(figuresIn("The rate moved from 6.50 to 6.87%"), ["pct:6.87"]);

  for (const ignored of [
    "10%",
    "10 percent",
    "10 per cent",
    "100%",
    "100 percent",
    "100 per cent",
    "100% sure",
    "INV-2026-0001 on 2026-08-15 14:30 in 30 days v1.0.2",
    "v1.23",
    "2026.08.15",
    "1.234",
    "0.125",
  ]) {
    assert.deepEqual(figuresIn(ignored), [], ignored);
  }

  assert.equal(figureText("usd:0"), "$0.00");
  assert.equal(figureText("usd:5"), "$0.05");
  assert.equal(figureText("usd:111000"), "$1,110.00");
  assert.equal(figureText("usd:-61500"), "-$615.00");
  assert.equal(figureText("pct:7.1288"), "7.1288%");
  assert.equal(figureText("eur:999900"), "€9,999");
  assert.equal(figureText("eur:999950"), "€9,999.50");
  assert.equal(figureText("gbp:50000"), "£500");
  assert.equal(figureText("chf:99900"), "CHF 999");
  assert.equal(figureText("chf:99950"), "CHF 999.50");
});

test("question amounts not in records go to asked, except foreign currencies which go to missing", () => {
  const result = checkFigures(
    "No, it is not $900.00, not 8.5%, and not £500.",
    ledger,
    "Is the fee $900, the rate 8.5%, or £500?",
  );
  assert.deepEqual(result.found, []);
  assert.deepEqual(result.asked, ["usd:90000", "pct:8.5"]);
  assert.deepEqual(result.missing, ["gbp:50000"]);

  const foreignInLedger = new Map(ledger);
  foreignInLedger.set("chf:99900", new Map());
  const foreignCheck = checkFigures("CHF 999.00", foreignInLedger, "Is it CHF 999.00?");
  assert.deepEqual(foreignCheck.asked, []);
  assert.deepEqual(foreignCheck.missing, ["chf:99900"]);
});

test("rememberFigures handles wrapped data, data: null, flat objects, and odd inputs safely", () => {
  // Wrapper with data: null records nothing, even if *_minor keys sit on the wrapper.
  const nullDataLedger = new Map();
  rememberFigures(nullDataLedger, { data: null, balance_minor: 5000, tax_pct: 5 });
  assert.equal(nullDataLedger.size, 0);

  // Flat object without data records *_minor, *_pct, *_pp, and rule_id sentences.
  const flatLedger = new Map();
  rememberFigures(flatLedger, {
    source: "ORD-99",
    total_minor: 15000,
    discount_pct: "4.5",
    spread_pp: 0.75,
    note_check: { rule_id: "MIN_ORDER", summary: "Minimum 10000 minor units" },
    ignored_text_amount: "$777.00",
  });
  const flatCheck = checkFigures(
    "Total $150.00, discount 4.5%, spread 0.75 pp, minimum $100.00, other $777.00",
    flatLedger,
  );
  assert.deepEqual(flatCheck.missing, ["usd:77700"]);
  const flatFound = Object.fromEntries(flatCheck.found);
  assert.equal(flatFound["usd:15000"], "total in ORD-99");
  assert.equal(flatFound["pct:4.5"], "discount in ORD-99");
  assert.equal(flatFound["pct:0.75"], "spread in ORD-99");
  assert.equal(flatFound["usd:10000"], "part of a check in ORD-99 (MIN_ORDER)");

  // Odd inputs do not throw and ignore invalid numeric values.
  const oddLedger = new Map();
  for (const input of [
    null,
    undefined,
    "plain text",
    42,
    true,
    { data: null },
    { data: [null, 3, "x", { amount_minor: "123", summary: null, rule_id: "R1" }] },
    {
      data: {
        bad_float_minor: 12.5,
        bad_nan_minor: NaN,
        bad_inf_minor: Infinity,
        bad_pct: "nope",
        null_pct: null,
        bad_pp: Infinity,
        rule_id: "R2",
        summary: null,
        message: null,
      },
    },
  ]) {
    assert.doesNotThrow(() => rememberFigures(oddLedger, input));
  }
  assert.equal(oddLedger.size, 0);
});
