// Browser-only Closing Disclosure timing. Run: node --test tests/js/closing_date.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { closingDate, SOURCE } from "../../frontend/agent/closing-date.js";

const QUIET = new Date("2026-08-12T15:00:00Z"); // no holiday near
const TODAY = new Date("2026-12-31T15:00:00Z");

const WEEKDAY_EARLIEST = {
  Monday: "Thursday",
  Tuesday: "Friday",
  Wednesday: "Saturday",
  Thursday: "Monday",
  Friday: "Tuesday",
  Saturday: "Wednesday",
  Sunday: "Wednesday",
};

test("every arrival weekday uses the three-business-day table", () => {
  for (const [arrived, earliest] of Object.entries(WEEKDAY_EARLIEST)) {
    const open = closingDate({ arrived }, QUIET);
    assert.equal(open.earliest_closing, earliest, arrived);
    assert.equal(open.source, SOURCE);
    assert.equal("in_time" in open, false);
    assert.equal(open.answer,
      `A Closing Disclosure that came on ${arrived} allows closing on ${earliest} at the earliest, or a day later if a federal holiday falls in between.`);

    const late = closingDate({ arrived, closing: arrived === "Thursday" ? "Saturday" : "Monday" }, QUIET);
    if (arrived === "Thursday") {
      assert.equal(late.in_time, false);
      assert.equal(late.answer,
        "No. A Closing Disclosure that came on Thursday allows closing on Monday at the earliest, or a day later if a federal holiday falls in between.");
    }

    const onTime = closingDate({ arrived, closing: earliest }, QUIET);
    assert.equal(onTime.in_time, true, arrived);
    assert.equal(onTime.answer,
      `Yes. A Closing Disclosure that came on ${arrived} allows closing on ${earliest} at the earliest, or a day later if a federal holiday falls in between.`);
  }

  assert.equal(closingDate({ arrived: "thu" }, QUIET).earliest_closing, "Monday");
  assert.equal(closingDate({ arrived: "Tuesday", closing: "Friday" }, QUIET).answer,
    "Yes. A Closing Disclosure that came on Tuesday allows closing on Friday at the earliest, or a day later if a federal holiday falls in between.");
});

test("a Thursday 31 December 2026 disclosure cannot close before Tuesday 5 January because New Year's Day does not count", () => {
  const result = closingDate({ arrived: "December 31, 2026", closing: "January 2, 2027" }, TODAY);
  assert.equal(result.in_time, false);
  assert.equal(result.earliest_closing, "Tuesday, January 5, 2027");
  assert.equal(result.source, SOURCE);
  assert.equal(result.answer,
    "No, closing on Saturday, January 2, 2027 is too soon. A Closing Disclosure that came on Thursday, December 31, 2026 allows closing on Tuesday, January 5, 2027 at the earliest. New Year's Day does not count.");
  assert.equal(closingDate({ arrived: "2026-12-31" }, TODAY).answer,
    "A Closing Disclosure that came on Thursday, December 31, 2026 allows closing on Tuesday, January 5, 2027 at the earliest. New Year's Day does not count.");
  assert.equal(closingDate({ arrived: "31 Dec 2026", closing: "2027-01-05" }, TODAY).in_time, true);
});

test("Independence Day 2026 is a Saturday and is not moved to Friday", () => {
  const result = closingDate({ arrived: "July 2, 2026", closing: "July 6, 2026" }, TODAY);
  assert.equal(result.in_time, false);
  assert.equal(result.earliest_closing, "Tuesday, July 7, 2026");
  assert.match(result.answer, /Independence Day does not count/);
  assert.doesNotMatch(result.answer, /July 3/);
  assert.equal(closingDate({ arrived: "2026-07-02", closing: "2026-07-07" }, TODAY).in_time, true);
});

test("Thanksgiving week skips the fourth Thursday in November", () => {
  const result = closingDate({ arrived: "November 25, 2026", closing: "November 28, 2026" }, TODAY);
  assert.equal(result.in_time, false);
  assert.equal(result.earliest_closing, "Monday, November 30, 2026");
  assert.match(result.answer, /Thanksgiving does not count/);
  assert.equal(closingDate({ arrived: "11/25/2026", closing: "11/30/2026" }, TODAY).in_time, true);
});

test("a date with no year uses the year nearest today, including a year rollover", () => {
  const result = closingDate({ arrived: "December 31", closing: "January 5" }, TODAY);
  assert.equal(result.earliest_closing, "Tuesday, January 5, 2027");
  assert.equal(result.in_time, true);
  assert.match(result.answer, /Thursday, December 31, 2026/);
  assert.match(result.answer, /Tuesday, January 5, 2027/);
  assert.equal(closingDate({ arrived: "12/31" }, TODAY).earliest_closing, "Tuesday, January 5, 2027");
});

test("the same weekday means a week later, so closing is in time", () => {
  const result = closingDate({ arrived: "Thursday", closing: "Thursday" }, TODAY);
  assert.equal(result.in_time, true);
  assert.equal(result.earliest_closing, "Monday");
  assert.match(result.answer, /^Yes\./);
});

test("a closing date before arrival is refused", () => {
  assert.throws(
    () => closingDate({ arrived: "January 5, 2027", closing: "December 31, 2026" }, TODAY),
    /before the Closing Disclosure arrived.*Ask the visitor/i,
  );
});

test("February 30 is not a real date", () => {
  assert.throws(() => closingDate({ arrived: "February 30" }, TODAY), /not a real day.*Ask the visitor/i);
  assert.throws(() => closingDate({ arrived: "2026-02-30" }, TODAY), /not a real day/);
  assert.throws(() => closingDate({ arrived: "2/30/2026" }, TODAY), /not a real day/);
});

test("one weekday with one date is worked out, and both dates are stated", () => {
  const before = closingDate({ arrived: "Thursday", closing: "January 2, 2027" }, TODAY);
  assert.equal(before.in_time, false);
  assert.match(before.answer, /came on Thursday, December 31, 2026 allows closing on Tuesday, January 5, 2027/);
  const after = closingDate({ arrived: "December 31, 2026", closing: "Saturday" }, TODAY);
  assert.match(after.answer, /^No, closing on Saturday, January 2, 2027 is too soon/);
});

test("weekdays name a holiday that is near, because it can change the answer", () => {
  const { answer } = closingDate({ arrived: "Thursday", closing: "Monday" }, TODAY);
  assert.match(answer, /New Year's Day is Friday, January 1, 2027: if it falls in between/);
  assert.doesNotMatch(answer, /Christmas/);
  assert.match(closingDate({ arrived: "Friday" }, new Date("2027-01-13T12:00:00Z")).answer, /Martin Luther King Jr\. Day is Monday, January 18, 2027/);
});

test("today, a weekday beside a date and a two-digit year are read", () => {
  for (const arrived of ["today", "Thursday, December 31", "Thurs. 12/31/26", "Dec. 31st"]) {
    assert.equal(closingDate({ arrived }, TODAY).earliest_closing, "Tuesday, January 5, 2027", arrived);
  }
  assert.equal(closingDate({ arrived: "yesterday", closing: "tomorrow" }, TODAY).in_time, false);
});

test("unreadable input asks the visitor for a weekday or a date", () => {
  assert.throws(() => closingDate({ arrived: "next week" }, TODAY), /could not read.*Ask the visitor/i);
  assert.throws(() => closingDate({ arrived: "Thursday", closing: "soon" }, TODAY), /could not read the closing day/i);
  assert.throws(() => closingDate({ arrived: "" }, TODAY), /missing.*Ask the visitor/i);
});
