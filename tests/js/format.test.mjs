// Unit tests for how dates are written. Run: node --test tests/js/format.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { readinessLabel, shortDate } from "../../frontend/lib/format.js";

test("a calendar date is the same day in every time zone, and a moment is the reader's own day", () => {
  const before = process.env.TZ;
  try {
    for (const [zone, moment] of [["Pacific/Pago_Pago", "Dec 27, 2026"], ["UTC", "Dec 27, 2026"], ["Pacific/Kiritimati", "Dec 28, 2026"]]) {
      process.env.TZ = zone;
      assert.equal(shortDate("2027-01-03"), "Jan 3, 2027", zone);
      assert.equal(shortDate("2026-12-27T19:42:00Z"), moment, zone);
    }
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

test("REVIEW_READY reads Ready for independent confirmation", () => {
  assert.equal(readinessLabel("REVIEW_READY"), "Ready for independent confirmation");
});
