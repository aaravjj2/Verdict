// Whether a Closing Disclosure came in time to close, in this browser only.
// 12 CFR 1026.19(f)(1)(ii)(A): closing may be no earlier than the third business day
// after the day the form is received. The day of receipt is not counted.
// Business day here is 12 CFR 1026.2(a)(6), second meaning: every day except Sundays
// and the federal holidays in 5 U.S.C. 6103(a). Saturdays count. For a holiday with a
// fixed date, only that date is skipped, never an observed weekday.

export const SOURCE = "12 CFR 1026.19(f)(1)(ii)(A)";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAY_INDEX = Object.freeze({
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
});
const MONTHS = Object.freeze({
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
});
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];
const MONTH_WORD = "january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec";

/** Arrival weekday -> earliest closing weekday, with no holiday in between. */
const WEEKDAY_EARLIEST = Object.freeze({
  1: 4, 2: 5, 3: 6, 4: 1, 5: 2, 6: 3, 0: 3,
});

const DAY_MS = 86_400_000;

function utcMidnight(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function parts(ms) {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), weekday: date.getUTCDay() };
}

function makeUtc(year, month, day) {
  const ms = Date.UTC(year, month - 1, day);
  const got = parts(ms);
  if (got.year !== year || got.month !== month || got.day !== day) return null;
  return ms;
}

function nthWeekday(year, month, weekday, n) {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}

function lastWeekday(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0));
  return last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
}

/** Federal holidays on this UTC day, or null. Fixed dates are never moved to a weekday. */
function holidayName(ms) {
  const { year, month, day, weekday } = parts(ms);
  if (month === 1 && day === 1) return "New Year's Day";
  if (month === 1 && day === nthWeekday(year, 1, 1, 3)) return "Martin Luther King Jr. Day";
  if (month === 2 && day === nthWeekday(year, 2, 1, 3)) return "Washington's Birthday";
  if (month === 5 && day === lastWeekday(year, 5, 1)) return "Memorial Day";
  if (month === 6 && day === 19) return "Juneteenth";
  if (month === 7 && day === 4) return "Independence Day";
  if (month === 9 && day === nthWeekday(year, 9, 1, 1)) return "Labor Day";
  if (month === 10 && day === nthWeekday(year, 10, 1, 2)) return "Columbus Day";
  if (month === 11 && day === 11) return "Veterans Day";
  if (month === 11 && day === nthWeekday(year, 11, 4, 4)) return "Thanksgiving";
  if (month === 12 && day === 25) return "Christmas";
  return null;
}

function formatDate(ms) {
  const { year, month, day, weekday } = parts(ms);
  return `${WEEKDAYS[weekday]}, ${MONTH_NAMES[month - 1]} ${day}, ${year}`;
}

function listNames(names) {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function ask(message) {
  throw new Error(message);
}

function parseWeekday(text) {
  const key = String(text || "").trim().toLowerCase().replace(/\.+$/, "");
  return Object.hasOwn(WEEKDAY_INDEX, key) ? WEEKDAY_INDEX[key] : null;
}

function nearestYear(month, day, today) {
  const todayMs = utcMidnight(today);
  const year = today.getUTCFullYear();
  let best = null;
  for (const candidate of [year - 1, year, year + 1]) {
    const ms = makeUtc(candidate, month, day);
    if (ms == null) continue;
    const diff = Math.abs(ms - todayMs);
    if (!best || diff < best.diff) best = { ms, diff };
  }
  if (!best) ask(`That date is not a real day. Ask the visitor for a real date, such as December 31 or 12/31.`);
  return best.ms;
}

const RELATIVE = Object.freeze({ yesterday: -1, today: 0, tonight: 0, tomorrow: 1 });

function parseDate(text, today, near) {
  const plain = String(text || "").trim().replace(/[,.]+$/, "");
  if (Object.hasOwn(RELATIVE, plain.toLowerCase())) return utcMidnight(today) + RELATIVE[plain.toLowerCase()] * DAY_MS;
  // "Thursday, December 31": the date decides.
  const said = plain.replace(/^(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?\.?,?\s+(?=\S)/i, "");
  let year = null;
  let month = null;
  let day = null;

  let match = said.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  }
  if (!match) {
    match = said.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/);
    if (match) {
      month = Number(match[1]);
      day = Number(match[2]);
      year = match[3] ? Number(match[3].padStart(4, "20")) : null;
    }
  }
  if (!match) {
    match = said.match(new RegExp(`^(${MONTH_WORD})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?$`, "i"));
    if (match) {
      month = MONTHS[match[1].toLowerCase()];
      day = Number(match[2]);
      year = match[3] ? Number(match[3]) : null;
    }
  }
  if (!match) {
    match = said.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_WORD})\\.?(?:,?\\s+(\\d{4}))?$`, "i"));
    if (match) {
      day = Number(match[1]);
      month = MONTHS[match[2].toLowerCase()];
      year = match[3] ? Number(match[3]) : null;
    }
  }
  if (!match || !month || !day) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    ask(`That date is not a real day. Ask the visitor for a real date, such as December 31 or 12/31.`);
  }
  if (year != null) {
    const ms = makeUtc(year, month, day);
    if (ms == null) ask(`That date is not a real day. Ask the visitor for a real date, such as December 31 or 12/31.`);
    return ms;
  }
  return nearestYear(month, day, near);
}

function parseWhen(text, today, role, near = today) {
  const said = String(text ?? "").trim();
  if (!said) {
    ask(role === "arrived"
      ? "The day the Closing Disclosure came is missing. Ask the visitor which weekday or date it arrived."
      : "The closing day is missing. Ask the visitor which weekday or date they plan to close.");
  }
  const weekday = parseWeekday(said);
  const date = weekday == null ? parseDate(said, today, near) : null;
  if (weekday != null) return { kind: "weekday", weekday };
  if (date != null) return { kind: "date", ms: date };
  ask(role === "arrived"
    ? "I could not read the day the Closing Disclosure came. Ask the visitor for the weekday or the date it arrived, for example Thursday or December 31."
    : "I could not read the closing day. Ask the visitor for the weekday or the date they plan to close, for example Saturday or January 2.");
}

function thirdBusinessDayAfter(receiptMs) {
  let counted = 0;
  let cursor = receiptMs;
  const holidays = [];
  while (counted < 3) {
    cursor += DAY_MS;
    const name = holidayName(cursor);
    if (parts(cursor).weekday === 0) continue;
    if (name) {
      holidays.push(name);
      continue;
    }
    counted += 1;
  }
  return { ms: cursor, holidays };
}

const doNotCount = (names) => `${listNames(names)} ${names.length === 1 ? "does" : "do"} not count`;

/** Weekdays hide holidays, so every such arrival within a week of today is counted by date, and one that differs is named. */
function weekdayAnswer(arrived, closing, today) {
  const earliest = WEEKDAY_EARLIEST[arrived];
  const gap = closing == null ? null : (closing - arrived + 7) % 7 || 7;
  const result = { earliest_closing: WEEKDAYS[earliest], source: SOURCE };
  const usual = `A Closing Disclosure that came on ${WEEKDAYS[arrived]} allows closing on ${WEEKDAYS[earliest]} at the earliest, or later if a federal holiday falls in between.`;
  const in_time = gap == null ? undefined : gap >= ((earliest - arrived + 7) % 7);
  let special = "";
  let changes = false;
  for (let ms = utcMidnight(today) - 7 * DAY_MS, end = ms + 14 * DAY_MS; ms <= end; ms += DAY_MS) {
    if (parts(ms).weekday !== arrived) continue;
    const exact = thirdBusinessDayAfter(ms);
    if (parts(exact.ms).weekday === earliest) continue;
    special += ` If it came on ${formatDate(ms)}, the earliest is ${formatDate(exact.ms)}, because ${doNotCount(exact.holidays)}.`;
    changes ||= in_time && ms + gap * DAY_MS < exact.ms;
  }
  if (gap == null) return { ...result, answer: usual + special };
  if (changes) return { ...result, answer: `That depends on the dates. ${usual}${special}` };
  return { ...result, answer: `${in_time ? "Yes" : "No"}. ${usual}${special}`, in_time };
}

function dateAnswer(arrivedMs, closingMs) {
  const { ms: earliestMs, holidays } = thirdBusinessDayAfter(arrivedMs);
  const came = formatDate(arrivedMs);
  const earliest = formatDate(earliestMs);
  let sentence = `A Closing Disclosure that came on ${came} allows closing on ${earliest} at the earliest.`;
  if (holidays.length) sentence += ` ${doNotCount(holidays)}.`;
  const result = { earliest_closing: earliest, source: SOURCE };
  if (closingMs == null) return { ...result, answer: sentence };
  if (closingMs < arrivedMs) {
    ask("The closing day is before the Closing Disclosure arrived. Ask the visitor to check both days.");
  }
  const in_time = closingMs >= earliestMs;
  return { ...result, answer: `${in_time ? "Yes" : "No"}, closing on ${formatDate(closingMs)} is ${in_time ? "allowed" : "too soon"}. ${sentence}`, in_time };
}

/** Today where the visitor is, as a UTC date. */
function localToday() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/**
 * Work out the earliest allowed closing day from the visitor's words.
 *
 * :param arrived: Weekday or date the Closing Disclosure came.
 * :param closing: Optional weekday or date they plan to close.
 * :param today: Clock used to fill in a missing year. Read as a UTC date.
 */
export function closingDate({ arrived, closing } = {}, today = localToday()) {
  const came = parseWhen(arrived, today, "arrived");
  const hasClosing = closing != null && String(closing).trim() !== "";
  const close = hasClosing ? parseWhen(closing, today, "closing", came.kind === "date" ? new Date(came.ms) : today) : null;
  if (came.kind === "weekday" && close?.kind !== "date") return weekdayAnswer(came.weekday, close ? close.weekday : null, today);
  // One weekday and one date: the nearest such weekday before closing, or after arrival. The answer states both dates.
  if (came.kind === "weekday") came.ms = close.ms - ((parts(close.ms).weekday - came.weekday + 7) % 7 || 7) * DAY_MS;
  if (close?.kind === "weekday") close.ms = came.ms + ((close.weekday - parts(came.ms).weekday + 7) % 7 || 7) * DAY_MS;
  return dateAnswer(came.ms, close ? close.ms : null);
}
