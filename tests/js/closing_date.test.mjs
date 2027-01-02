// Browser-only Closing Disclosure timing. Run: node --test tests/js/closing_date.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { cancelDeadline, cancelPaidFrom, closingDate, SOURCE } from "../../frontend/agent/closing-date.js";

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
      `A Closing Disclosure that came on ${arrived} allows closing on ${earliest} at the earliest, or later if a federal holiday falls in between.`);

    const late = closingDate({ arrived, closing: arrived === "Thursday" ? "Saturday" : "Monday" }, QUIET);
    if (arrived === "Thursday") {
      assert.equal(late.in_time, false);
      assert.equal(late.answer,
        "No. A Closing Disclosure that came on Thursday allows closing on Monday at the earliest, or later if a federal holiday falls in between. You must have it at least three business days before closing.");
    }

    const onTime = closingDate({ arrived, closing: earliest }, QUIET);
    assert.equal(onTime.in_time, true, arrived);
    assert.equal(onTime.answer,
      `Yes. A Closing Disclosure that came on ${arrived} allows closing on ${earliest} at the earliest, or later if a federal holiday falls in between.`);
  }

  assert.equal(closingDate({ arrived: "thu" }, QUIET).earliest_closing, "Monday");
  assert.equal(closingDate({ arrived: "Tuesday", closing: "Friday" }, QUIET).answer,
    "Yes. A Closing Disclosure that came on Tuesday allows closing on Friday at the earliest, or later if a federal holiday falls in between.");
});

test("a Thursday 31 December 2026 disclosure cannot close before Tuesday 5 January because New Year's Day does not count", () => {
  const result = closingDate({ arrived: "December 31, 2026", closing: "January 2, 2027" }, TODAY);
  assert.equal(result.in_time, false);
  assert.equal(result.earliest_closing, "Tuesday, January 5, 2027");
  assert.equal(result.source, SOURCE);
  assert.equal(result.answer,
    "No, closing on Saturday, January 2, 2027 is too soon. A Closing Disclosure that came on Thursday, December 31, 2026 allows closing on Tuesday, January 5, 2027 at the earliest. New Year's Day does not count. Saturdays count. You must have it at least three business days before closing.");
  assert.equal(closingDate({ arrived: "2026-12-31" }, TODAY).answer,
    "A Closing Disclosure that came on Thursday, December 31, 2026 allows closing on Tuesday, January 5, 2027 at the earliest. New Year's Day does not count. Saturdays count.");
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
  assert.match(result.answer, /^Yes, if you mean the Thursday a week later\./);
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

test("weekdays near a holiday name the date that changes the answer, and never say a plain yes", () => {
  for (const [arrived, closing, exact] of [["Wednesday", "Saturday", "Wednesday, December 30, 2026, the earliest is Monday, January 4, 2027"],
    ["Thursday", "Monday", "Thursday, December 31, 2026, the earliest is Tuesday, January 5, 2027"]]) {
    for (const now of [TODAY, new Date("2026-12-28T15:00:00Z")]) {
      const result = closingDate({ arrived, closing }, now);
      assert.match(result.answer, /^That depends on the dates\./);
      assert.ok(result.answer.includes(exact), result.answer);
      assert.equal("in_time" in result, false);
    }
  }
  assert.match(closingDate({ arrived: "Thursday", closing: "Saturday" }, TODAY).answer, /^No\./);
  assert.match(closingDate({ arrived: "Thursday", closing: "Wednesday" }, TODAY).answer, /^Yes\./, "late enough even with the holiday");
  assert.match(closingDate({ arrived: "Friday" }, new Date("2027-01-13T12:00:00Z")).answer, /the earliest is Wednesday, January 20, 2027, because Martin Luther King Jr\. Day does not count/);
});

test("a closing date with no year follows the arrival date", () => {
  assert.equal(closingDate({ arrived: "June 30", closing: "July 6" }, TODAY).in_time, true);
  assert.equal(closingDate({ arrived: "December 31", closing: "January 2" }, new Date("2026-07-02T12:00:00Z")).in_time, false);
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

const SOONER = "If you got it sooner and can show that, count from that day.";
const MAIL = "12 CFR 1026.19(f)(1)(iii)";

test("a form mailed on Monday in a quiet week counts as received Thursday and can close the next Monday", () => {
  const result = closingDate({ sent: "Monday" }, QUIET);
  assert.equal(result.earliest_closing, "Monday");
  assert.equal(result.source, MAIL);
  assert.equal("in_time" in result, false);
  assert.match(result.answer, /received on Thursday/);
  assert.match(result.answer, /allows closing on the following Monday/);
  assert.ok(result.answer.endsWith(SOONER), result.answer);

  const onTime = closingDate({ sent: "Monday", closing: "Monday" }, QUIET);
  assert.equal(onTime.in_time, true);
  assert.match(onTime.answer, /^Yes, if you mean the Monday a week later\./);
  assert.match(onTime.answer, /received on Thursday/);
  assert.ok(onTime.answer.endsWith(SOONER), onTime.answer);
});

test("a form mailed December 28, 2026 counts as received December 31 and can close January 5", () => {
  const result = closingDate({ sent: "December 28, 2026" }, TODAY);
  assert.equal(result.earliest_closing, "Tuesday, January 5, 2027");
  assert.equal(result.source, MAIL);
  assert.match(result.answer, /received on Thursday, December 31, 2026/);
  assert.match(result.answer, /received on Thursday, December 31, 2026 and allows closing on Tuesday, January 5, 2027/);
  assert.match(result.answer, /New Year's Day does not count/);
  assert.ok(result.answer.endsWith(SOONER), result.answer);
  assert.equal(closingDate({ sent: "2026-12-28", closing: "2027-01-05" }, TODAY).in_time, true);
  assert.equal(closingDate({ sent: "2026-12-28", closing: "2027-01-04" }, TODAY).in_time, false);
});

test("a form mailed December 30, 2026 counts as received January 4 and can close January 7", () => {
  const result = closingDate({ sent: "December 30, 2026" }, TODAY);
  assert.equal(result.earliest_closing, "Thursday, January 7, 2027");
  assert.match(result.answer, /received on Monday, January 4, 2027/);
  assert.match(result.answer, /New Year's Day does not count/);
  assert.match(result.answer, /received on Monday, January 4, 2027 and allows closing on Thursday, January 7, 2027/);
  assert.ok(result.answer.endsWith(SOONER), result.answer);
  assert.equal(closingDate({ sent: "December 30, 2026", closing: "January 7, 2027" }, TODAY).in_time, true);
});

test("arrived wins over sent", () => {
  const arrivedOnly = closingDate({ arrived: "Thursday" }, QUIET);
  const both = closingDate({ arrived: "Thursday", sent: "Monday" }, QUIET);
  assert.deepEqual(both, arrivedOnly);
  assert.equal(both.source, SOURCE);
  assert.doesNotMatch(both.answer, /sooner/);
});

test("neither arrived nor sent asks for the day", () => {
  assert.throws(() => closingDate({}, TODAY), /missing.*Ask the visitor/i);
});

test("a closing day with no arrival or sent day names the last day to have or send the form", () => {
  const result = closingDate({ closing: "January 19, 2027" }, TODAY);
  assert.equal(result.latest_arrival, "Thursday, January 14, 2027");
  assert.equal(result.source, SOURCE);
  assert.equal(result.answer,
    "To close on Tuesday, January 19, 2027, you must have the Closing Disclosure by Thursday, January 14, 2027. If it is mailed or emailed and you cannot show when it came, it must be sent by Monday, January 11, 2027. Martin Luther King Jr. Day does not count.");
  const weekday = closingDate({ closing: "Tuesday" }, TODAY);
  assert.equal(weekday.latest_arrival, "Friday, January 1, 2027");
  assert.match(weekday.answer, /^To close on Tuesday, January 5, 2027, you must have the Closing Disclosure by Friday, January 1, 2027\./);
  const late = closingDate({ closing: "January 19, 2027" }, new Date("2027-01-16T15:00:00Z"));
  assert.equal(late.latest_arrival, "Thursday, January 14, 2027");
  assert.match(late.answer, /^No, closing on Tuesday, January 19, 2027 is too soon if you do not have the Closing Disclosure yet\./);
  assert.match(late.answer, /came on Saturday, January 16, 2027 allows closing on/);
  const wait = closingDate({ closing: "January 19, 2027", changed: "product" }, TODAY);
  assert.equal(wait.source, "12 CFR 1026.19(f)(2)(ii)");
  assert.equal(wait.answer, `A changed loan product starts a new three-day wait. ${result.answer}`);
  assert.throws(() => closingDate({ closing: "soon" }, TODAY), /could not read the closing day/i);
});

test("a Saturday in the wait is named once, and a wait with no Saturday is not", () => {
  assert.match(closingDate({ arrived: "July 2, 2026", closing: "July 6, 2026" }, TODAY).answer, /Saturdays count\./);
  assert.equal(closingDate({ arrived: "July 2, 2026", closing: "July 6, 2026" }, TODAY).answer.match(/Saturdays count\./g).length, 1);
  assert.doesNotMatch(closingDate({ arrived: "January 4, 2027", closing: "January 8, 2027" }, TODAY).answer, /Saturdays count/);
});

const OFF = "the APR became inaccurate (usually by more than 1/8 of a percentage point)";
const FIRST = "The wait from the first Closing Disclosure still applies.";
const OTHER = `No new three-day wait is needed, unless the change also means that ${OFF}. The corrected form must reach you by closing, and you can ask to see it the business day before. ${FIRST}`;
const UNKNOWN = `That depends on what changed. A new three-day wait is needed only if ${OFF}, the loan product changed, or a prepayment penalty was added. ${FIRST} What changed?`;
const WAITS = {
  apr: `If ${OFF}, a new three-day wait starts.`,
  product: "A changed loan product starts a new three-day wait.",
  prepayment_penalty: "An added prepayment penalty starts a new three-day wait. Removing one does not.",
};

test("each changed value answers with and without a day", () => {
  for (const changed of ["other", "unknown"]) {
    for (const extra of [{}, { arrived: "Thursday" }, { arrived: "Thursday", closing: "Monday" }]) {
      const result = closingDate({ changed, ...extra }, QUIET);
      assert.equal(result.answer, changed === "other" ? OTHER : UNKNOWN, changed);
      assert.equal("in_time" in result, false, changed);
      assert.equal("earliest_closing" in result, false, changed);
    }
  }
  assert.equal(closingDate({ changed: "other" }, QUIET).source, "12 CFR 1026.19(f)(2)(i)");
  assert.equal(closingDate({ changed: "unknown" }, QUIET).source, "12 CFR 1026.19(f)(2)(i) and (f)(2)(ii)");

  for (const [changed, WAIT] of Object.entries(WAITS)) {
    const noDay = closingDate({ changed }, QUIET);
    assert.equal(noDay.answer, `${changed === "apr" ? `That depends on whether the APR became inaccurate, not on whether the change was allowed. ${WAIT} If it is still accurate, there is no new wait.` : WAIT} Which day did the corrected form come?`);
    assert.equal(noDay.source, "12 CFR 1026.19(f)(2)(ii)");
    assert.equal("in_time" in noDay, false);

    const open = closingDate({ changed, arrived: "Thursday" }, QUIET);
    assert.equal(open.earliest_closing, "Monday");
    assert.equal(open.source, "12 CFR 1026.19(f)(2)(ii)");
    assert.equal(open.answer, `${WAIT} A Closing Disclosure that came on Thursday allows closing on Monday at the earliest, or later if a federal holiday falls in between.`);

    const yes = closingDate({ changed, arrived: "Thursday", closing: "Monday" }, QUIET);
    assert.equal(yes.in_time, true);
    assert.equal(yes.answer, `Yes. ${WAIT} A Closing Disclosure that came on Thursday allows closing on Monday at the earliest, or later if a federal holiday falls in between.`);

    const no = closingDate({ changed, arrived: "Thursday", closing: "Saturday" }, QUIET);
    assert.equal(no.in_time, false);
    assert.ok(no.answer.startsWith(`No. ${WAIT}`), no.answer);
  }
});

test("a mailed form and a closing day inside the week after it is a plain no", () => {
  for (const closing of ["Tuesday", "Wednesday", "Friday", "Saturday"]) {
    const result = closingDate({ sent: "Monday", closing }, QUIET);
    assert.equal(result.in_time, false, closing);
    assert.ok(result.answer.startsWith(`No, the first ${closing} after it was sent is too soon.`), result.answer);
  }
  assert.match(closingDate({ sent: "January 11, 2027", closing: "January 13, 2027" }, TODAY).answer, /^No, closing on Wednesday, January 13, 2027 is too soon/);
  assert.match(closingDate({ sent: "Monday", closing: "January 13, 2027" }, TODAY).answer, /^No, .* emailed on Monday, January 11, 2027/);
  assert.match(closingDate({ sent: "Monday", closing: "Monday" }, TODAY).answer, /^That depends on the dates\. .*December 28, 2026, the earliest is Tuesday, January 5, 2027/);
  assert.throws(() => closingDate({ sent: "January 13, 2027", closing: "January 11, 2027" }, TODAY), /before the Closing Disclosure was sent/);
  assert.equal(closingDate({ sent: "Monday", changed: "apr" }, QUIET).source, "12 CFR 1026.19(f)(1)(iii) and 12 CFR 1026.19(f)(2)(ii)");
});

test("a closing day that has passed is asked about, not called too soon", () => {
  assert.throws(() => closingDate({ closing: "December 20, 2026" }, new Date(Date.UTC(2027, 0, 2))), /has passed/);
});

test("the last day to send counts days as the rule does, and says when it has passed", () => {
  const today = new Date(Date.UTC(2027, 0, 2));
  assert.match(closingDate({ closing: "January 25, 2027" }, today).answer, /by Thursday, January 21, 2027\..*sent by Monday, January 18, 2027/);
  assert.match(closingDate({ closing: "January 8, 2027" }, today).answer, /by Tuesday, January 5, 2027\. It is too late to count on mail or email alone/);
});

test("a signed or closed refinance uses the latest such day, and a planned signing keeps the future sentence", () => {
  const today = new Date(Date.UTC(2027, 0, 2)); // Saturday
  const signedToday = "Your last day to cancel is Wednesday, January 6, 2027, until midnight, because you signed on Saturday, January 2, 2027. That is for a refinance of the home you live in, if you had the notice and the loan disclosures by then. ";
  for (const said of ["we signed our refinance today", "we signed our refinance on Saturday, January 2, 2027"]) {
    assert.equal(cancelDeadline(said, today), signedToday, said);
  }
  for (const [said, signing, last] of [
    ["I signed Friday", "Friday, January 1, 2027", "Tuesday, January 5, 2027"],
    ["we closed yesterday", "Friday, January 1, 2027", "Tuesday, January 5, 2027"],
    ["we signed our refinance on Saturday", "Saturday, January 2, 2027", "Wednesday, January 6, 2027"],
  ]) {
    assert.equal(cancelDeadline(said, today),
      `Your last day to cancel is ${last}, until midnight, because you signed on ${signing}. That is for a refinance of the home you live in, if you had the notice and the loan disclosures by then. `,
      said);
  }
  assert.equal(cancelDeadline("we signed our refinance on December 28, 2026", today),
    "Your last day to cancel was Thursday, December 31, 2026, until midnight, because you signed on Monday, December 28, 2026. That is for a refinance of the home you live in, if you had the notice and the loan disclosures by then. ");
  assert.equal(cancelDeadline("My refinance closes Friday January 15, 2027", today),
    "Your last day to cancel is Wednesday, January 20, 2027, until midnight, if you sign a refinance of the home you live in on Friday, January 15, 2027 and have the notice and the loan disclosures by then. The lender can pay the money to you after that. Martin Luther King Jr. Day does not count. ");
  assert.match(cancelDeadline("we will sign our refinance Friday", today),
    /^Your last day to cancel is Tuesday, January 12, 2027, until midnight, if you sign a refinance of the home you live in on Friday, January 8, 2027 /);
  assert.equal(cancelDeadline("When do I get the money after a refinance?", today), "");
  assert.equal(cancelPaidFrom("My refinance closes Friday January 15, 2027", today),
    "If you have not cancelled, the lender can pay you from Thursday, January 21, 2027, the day after your right to cancel ends.");
  assert.equal(cancelPaidFrom("we signed our refinance on Wednesday, January 6, 2027", today),
    "If you have not cancelled, the lender can pay you from Sunday, January 10, 2027, the day after your right to cancel ends. Banks are closed that day, so it may come on the next open day.");
  assert.equal(cancelPaidFrom("we will sign our refinance on Tuesday, June 30, 2026", new Date(Date.UTC(2026, 5, 29))),
    "If you have not cancelled, the lender can pay you from Saturday, July 4, 2026, the day after your right to cancel ends. Banks are closed that day, so it may come on the next open day.");
});

test("only a signing that has happened is called one", () => {
  const today = new Date(Date.UTC(2027, 0, 2));
  for (const said of ["We have not signed our refinance. We sign January 15.", "We haven't signed yet, signing is January 15.", "The refinance will be signed January 15.",
    "Can I cancel once we have signed the refinance on January 15?", "We signed the refinance application. Closing is January 15."]) {
    assert.match(cancelDeadline(said, today), /if you sign a refinance .* on Friday, January 15, 2027/, said);
  }
  assert.match(cancelDeadline("We signed our refinance on Thursday.", today), /^Your last day to cancel is Tuesday, January 5, 2027, until midnight, because you signed on Thursday, December 31, 2026/);
});

test("Antigravity's round 56 signing sentences read the day the visitor means", () => {
  const today = new Date(Date.UTC(2027, 0, 2));
  for (const [said, want] of [
    ["After I closed on Monday, can I still cancel my refinance?", /^Your last day to cancel was Thursday, December 31, 2026/],
    ["When we signed on Friday, when did our right to cancel our refinance end?", /^Your last day to cancel is Tuesday, January 5, 2027/],
    ["We haven't signed or closed our refinance yet; if we sign Monday, when can we cancel?", /is Thursday, January 7, 2027, until midnight, if you sign/],
    ["Once it's signed on Monday, when is the last day to cancel my refinance?", /is Thursday, January 7, 2027, until midnight, if you sign/],
    ["When we've signed on Monday, when can we cancel the refinance?", /is Thursday, January 7, 2027, until midnight, if you sign/],
  ]) assert.match(cancelDeadline(said, today), want, said);
  assert.match(cancelPaidFrom("If I sign my refinance on January 13, when can the lender pay me?", today), /from Sunday, January 17, 2027, .* ends\. Banks are closed that day/);
  assert.match(cancelPaidFrom("I signed my refinance on Monday, when can the lender pay me?", today), /^If you have not cancelled, .*January 1, 2027, .* ended\./);
});
