// Rules for money typed and shown in the browser, tried on thousands of random amounts (same ones every run).
import assert from "node:assert/strict";
import test from "node:test";

import { fromMinor, money, toMinor } from "../../frontend/lib/format.js";

let seed = 20261225;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const amounts = [0, 1, 9, 10, 99, 100, 101, Number.MAX_SAFE_INTEGER, ...Array.from({ length: 5000 }, () => Math.floor(random() * 10 ** (1 + Math.floor(random() * 15))))];

test("an amount survives being shown and typed back, to the cent, in every accepted spelling", () => {
  for (const value of amounts.flatMap((n) => [n, -n])) {
    assert.equal(toMinor(fromMinor(value)), value === 0 ? 0 : value);
    assert.equal(toMinor(money(value)), value === 0 ? 0 : value, money(value));
  }
});

test("typed text is read exactly or refused, never guessed", () => {
  const signs = "0123456789.,$- e+x";
  for (let i = 0; i < 20000; i += 1) {
    const text = Array.from({ length: 1 + Math.floor(random() * 9) }, () => signs[Math.floor(random() * signs.length)]).join("");
    const minor = toMinor(text);
    if (Number.isNaN(minor) || !text.trim()) continue;
    const digits = text.trim().replace(/[$,]/g, "");
    assert.match(digits, /^-?\d+(\.\d{1,2})?$/, text);
    assert.equal(fromMinor(minor).replace(/^-(?=0\.00$)/, ""), Number(digits).toFixed(2).replace(/^-(?=0\.00$)/, ""), text);
  }
});
