// The New loan screen shows the server's payment refusal beside the payment field.
//
// Run: node --test tests/js/

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../../frontend/shared/ws/screens/newloan.js", import.meta.url), "utf8");

test("the payment refusal is put beside the payment field", () => {
  assert.match(source, /"PAYMENT_DOES_NOT_REPAY"\) \{ setError\("payment", error\.message\)/);
});
