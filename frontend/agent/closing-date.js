// Whether a Closing Disclosure came in time to close, in this browser only.
// 12 CFR 1026.19(f)(1)(ii)(A): closing may be no earlier than the third business day
// after the day the form is received. The day of receipt is not counted.
// 12 CFR 1026.19(f)(1)(iii): a form not handed over in person counts as received
// three business days after it is delivered or placed in the mail.
// 12 CFR 1026.19(f)(2)(i) and (ii): a corrected form starts a new wait only if the
// APR became inaccurate, the loan product changed, or a prepayment penalty was added.
// Business day here is 12 CFR 1026.2(a)(6), second meaning: every day except Sundays
// and the federal holidays in 5 U.S.C. 6103(a). Saturdays count. For a holiday with a
// fixed date, only that date is skipped, never an observed weekday.

export const SOURCE = "12 CFR 1026.19(f)(1)(ii)(A)";
const MAIL_SOURCE = "12 CFR 1026.19(f)(1)(iii)";
const CORRECTED_RECEIPT = "12 CFR 1026.19(f)(2)(i)";
const CORRECTED_WAIT = "12 CFR 1026.19(f)(2)(ii)";
const CORRECTED_EITHER = "12 CFR 1026.19(f)(2)(i) and (f)(2)(ii)";
const APR_OFF = "the APR became inaccurate (usually by more than 1/8 of a percentage point)";
const NEW_WAIT = new Map([
  ["apr", `If ${APR_OFF}, a new three-day wait starts.`],
  ["product", "A changed loan product starts a new three-day wait."],
  ["prepayment_penalty", "An added prepayment penalty starts a new three-day wait. Removing one does not."],
]);
const FIRST_WAIT = "The wait from the first Closing Disclosure still applies.";
const CHANGED = new Set([...NEW_WAIT.keys(), "other", "unknown"]);
const SOONER = " If you got it sooner and can show that, count from that day.";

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

function given(value) {
  return value != null && String(value).trim() !== "";
}

function parseWhen(text, today, role, near = today) {
  const said = String(text ?? "").trim().replace(/(?<=\S)\s+(?:in the )?(?:morning|afternoon|evening|night)$/i, "");
  if (!said) {
    ask(role === "arrived"
      ? "The day the Closing Disclosure came is missing. Ask the visitor which weekday or date it arrived."
      : role === "sent"
        ? "The day the Closing Disclosure was sent is missing. Ask the visitor which weekday or date it was mailed or emailed."
        : "The closing day is missing. Ask the visitor which weekday or date they plan to close.");
  }
  const weekday = parseWeekday(said);
  const date = weekday == null ? parseDate(said, today, near) : null;
  if (weekday != null) return { kind: "weekday", weekday };
  if (date != null) return { kind: "date", ms: date };
  ask(role === "arrived"
    ? "I could not read the day the Closing Disclosure came. Ask the visitor for the weekday or the date it arrived, for example Thursday or December 31."
    : role === "sent"
      ? "I could not read the day the Closing Disclosure was sent. Ask the visitor for the weekday or the date it was mailed or emailed, for example Monday or December 28."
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

/** The count from one real day: received that day, or for a mailed form three business days later. */
function count(startMs, mailed) {
  const receipt = mailed ? thirdBusinessDayAfter(startMs) : { ms: startMs, holidays: [] };
  const close = thirdBusinessDayAfter(receipt.ms);
  return { received: receipt.ms, earliest: close.ms, holidays: [...new Set([...receipt.holidays, ...close.holidays])] };
}

const daysUntil = (weekday, from) => (weekday - from + 7) % 7 || 7;

/** A model once gave the reason as one full business day. */
const THREE_DAYS = " You must have it at least three business days before closing.";

/** Weekdays hide holidays, so every such day within a week of today is counted by date, and one that differs is named. */
function weekdayAnswer(start, closing, today, mailed, lead) {
  const received = mailed ? WEEKDAY_EARLIEST[start] : start;
  const earliest = WEEKDAY_EARLIEST[received];
  const needed = daysUntil(earliest, received) + (mailed ? daysUntil(received, start) : 0);
  const gap = closing == null ? null : daysUntil(closing, start);
  const result = { earliest_closing: WEEKDAYS[earliest] };
  const how = mailed ? `mailed or emailed on ${WEEKDAYS[start]} counts as received on ${WEEKDAYS[received]} and allows closing on the following ${WEEKDAYS[earliest]}`
    : `that came on ${WEEKDAYS[start]} allows closing on ${WEEKDAYS[earliest]}`;
  const usual = `${lead}A Closing Disclosure ${how} at the earliest, or later if a federal holiday falls in between.`;
  const in_time = gap == null ? undefined : gap >= needed;
  let special = "";
  let changes = false;
  for (let ms = utcMidnight(today) - 7 * DAY_MS, end = ms + 14 * DAY_MS; ms <= end; ms += DAY_MS) {
    if (parts(ms).weekday !== start) continue;
    const exact = count(ms, mailed);
    if (exact.earliest === ms + needed * DAY_MS) continue;
    special += ` If it ${mailed ? "was sent" : "came"} on ${formatDate(ms)}, the earliest is ${formatDate(exact.earliest)}, because ${doNotCount(exact.holidays)}.`;
    changes ||= in_time && ms + gap * DAY_MS < exact.earliest;
  }
  const body = usual + special + (mailed ? SOONER : "");
  if (gap == null) return { ...result, answer: body };
  if (changes) return { ...result, answer: `That depends on the dates. ${body}` };
  // A mailed form needs about a week, so say which day was meant.
  const no = mailed ? `No, the first ${WEEKDAYS[closing]} after it was sent is too soon` : "No";
  const yes = gap === 7 ? `Yes, if you mean the ${WEEKDAYS[closing]} a week later` : "Yes";
  return { ...result, answer: `${in_time ? yes : no}. ${body}${in_time ? "" : THREE_DAYS}`, in_time };
}

function saturdayInWait(receivedMs, earliestMs) {
  for (let ms = receivedMs + DAY_MS; ms <= earliestMs; ms += DAY_MS) {
    if (parts(ms).weekday === 6) return true;
  }
  return false;
}

function dateAnswer(startMs, closingMs, mailed, lead) {
  const { received, earliest: earliestMs, holidays } = count(startMs, mailed);
  const earliest = formatDate(earliestMs);
  const how = mailed ? `mailed or emailed on ${formatDate(startMs)} counts as received on ${formatDate(received)} and` : `that came on ${formatDate(startMs)}`;
  let sentence = `${lead}A Closing Disclosure ${how} allows closing on ${earliest} at the earliest.`;
  if (holidays.length) sentence += ` ${doNotCount(holidays)}.`;
  if (saturdayInWait(received, earliestMs)) sentence += " Saturdays count.";
  if (mailed) sentence += SOONER;
  const result = { earliest_closing: earliest };
  if (closingMs == null) return { ...result, answer: sentence };
  if (closingMs < startMs) {
    ask(`The closing day is before the Closing Disclosure ${mailed ? "was sent" : "arrived"}. Ask the visitor to check both days.`);
  }
  const in_time = closingMs >= earliestMs;
  return { ...result, answer: `${in_time ? "Yes" : "No"}, closing on ${formatDate(closingMs)} is ${in_time ? "allowed" : "too soon"}. ${sentence}${in_time ? "" : THREE_DAYS}`, in_time };
}

/** Latest day that still lets count() close on or before the closing day. */
function lastDay(closingMs, mailed) {
  let cursor = closingMs;
  for (let step = 0; step < 21; step += 1) {
    cursor -= DAY_MS;
    const result = count(cursor, mailed);
    if (result.earliest <= closingMs) return { ms: cursor, holidays: result.holidays };
  }
  ask("I could not work out the last day for that closing. Ask the visitor for a real closing date.");
}

function closingDayMs(close, today) {
  if (close.kind === "date") return close.ms;
  return utcMidnight(today) + daysUntil(close.weekday, parts(utcMidnight(today)).weekday) * DAY_MS;
}

function lastDayAnswer(closingMs, today, lead) {
  const arrived = lastDay(closingMs, false);
  const sent = lastDay(closingMs, true);
  const holidays = [...new Set([...arrived.holidays, ...sent.holidays])];
  const latest_arrival = formatDate(arrived.ms);
  let answer = `${lead}To close on ${formatDate(closingMs)}, you must have the Closing Disclosure by ${latest_arrival}. ${sent.ms < utcMidnight(today)
    ? "It is too late to count on mail or email alone: you would need to show that you got it by then."
    : `If it is mailed or emailed and you cannot show when it came, it must be sent by ${formatDate(sent.ms)}.`}`;
  if (holidays.length) answer += ` ${doNotCount(holidays)}.`;
  const result = { latest_arrival };
  if (arrived.ms >= utcMidnight(today)) return { ...result, answer };
  const todayMs = utcMidnight(today);
  const soon = dateAnswer(todayMs, null, false, "");
  return {
    ...result,
    earliest_closing: soon.earliest_closing,
    answer: `No, closing on ${formatDate(closingMs)} is too soon if you do not have the Closing Disclosure yet. ${lead}${soon.answer}`,
  };
}

const ANY_DAY = new RegExp(`\\b(?:(?:${MONTH_WORD})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|\\d{4}-\\d{1,2}-\\d{1,2}|today|tomorrow|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\\b`, "gi");
// "We signed Friday", not "we haven't signed", "once we have signed" or "it will be signed".
const ALREADY_SIGNED = /(?<!\b(?:once|until|if|before) )\b(?:i|we)\s+(?:(?:just|already|both)\s+)?(?:signed|closed)\b|(?<!\b(?:once|until|if|before|when|after) )\b(?:i|we)(?:\s+have|['’]ve)\s+(?:(?:just|already|both)\s+)?(?:signed|closed)\b|\brefi(?:nance)?\s+(?:just\s+)?closed\b/i;
const PAY_AFTER = " The lender can pay the money to you after that.";

/** Latest such weekday on or before today. A planned closing still uses the next one. */
function signedDayMs(close, today) {
  if (close.kind === "date") return close.ms;
  const todayMs = utcMidnight(today);
  return todayMs - ((parts(todayMs).weekday - close.weekday + 7) % 7) * DAY_MS;
}

/** The one signing day in the visitor's words, or null when it is not clear. */
function cancelWhen(said, today) {
  let days = String(said || "").match(ANY_DAY) || [];
  const dates = days.filter((day) => /\d/.test(day));
  if (dates.length) days = dates; // "Friday January 15" is one day
  if (days.length !== 1) return null;
  const parsed = parseWhen(days[0], today, "closing");
  const before = ALREADY_SIGNED.test(said);
  const signing = before ? signedDayMs(parsed, today) : closingDayMs(parsed, today);
  const signed = before && signing <= utcMidnight(today);
  const { earliest: last, holidays } = count(signing, false);
  return { signing, last, holidays, signed };
}

/** When the right to cancel a refinance ends, from the one signing day the visitor named. Empty when it is not clear. */
export function cancelDeadline(said, today = localToday()) {
  const when = cancelWhen(said, today);
  if (!when) return "";
  const { signing, last, holidays, signed } = when;
  const holiday = holidays.length ? ` ${doNotCount(holidays)}.` : "";
  if (signed) {
    const verb = last < utcMidnight(today) ? "was" : "is";
    return `Your last day to cancel ${verb} ${formatDate(last)}, until midnight, because you signed on ${formatDate(signing)}. That is for a refinance of the home you live in, if you had the notice and the loan disclosures by then.${holiday} `;
  }
  return `Your last day to cancel is ${formatDate(last)}, until midnight, if you sign a refinance of the home you live in on ${formatDate(signing)} and have the notice and the loan disclosures by then.${PAY_AFTER}${holiday} `;
}

/** The calendar day after the last day to cancel, named even on a Sunday or federal holiday. Empty when there is no deadline. */
export function cancelPaidFrom(said, today = localToday()) {
  const when = cancelWhen(said, today);
  if (!when) return "";
  const from = when.last + DAY_MS;
  const shut = parts(from).weekday === 0 || holidayName(from) ? " Banks are closed that day, so it may come on the next open day." : "";
  return `If you have not cancelled, the lender can pay you from ${formatDate(from)}, the day after your right to cancel ${when.last < utcMidnight(today) ? "ended" : "ends"}.${shut}`;
}

/** Today where the visitor is, as a UTC date. */
function localToday() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

function parseChanged(changed) {
  if (!given(changed)) return null;
  const key = String(changed).trim().toLowerCase();
  if (!CHANGED.has(key)) ask("I could not read what changed. Ask the visitor whether the APR, the loan product, a prepayment penalty, or something else changed.");
  return key;
}

/**
 * Work out the earliest allowed closing day from the visitor's words.
 *
 * :param arrived: Weekday or date the Closing Disclosure came.
 * :param sent: Optional weekday or date it was mailed or emailed, used only when arrival is unknown.
 * :param closing: Optional weekday or date they plan to close.
 * :param changed: Optional correction: apr, product, prepayment_penalty, other, or unknown.
 * :param today: Clock used to fill in a missing year. Read as a UTC date.
 */
export function closingDate({ arrived, closing, sent, changed } = {}, today = localToday()) {
  const change = parseChanged(changed);
  if (change === "other") {
    return {
      answer: `No new three-day wait is needed, unless the change also means that ${APR_OFF}. The corrected form must reach you by closing, and you can ask to see it the business day before. ${FIRST_WAIT}`,
      source: CORRECTED_RECEIPT,
    };
  }
  if (change === "unknown") {
    return {
      answer: `That depends on what changed. A new three-day wait is needed only if ${APR_OFF}, the loan product changed, or a prepayment penalty was added. ${FIRST_WAIT} What changed?`,
      source: CORRECTED_EITHER,
    };
  }
  const hasArrived = given(arrived);
  const hasSent = given(sent);
  if (!hasArrived && !hasSent) {
    if (given(closing)) {
      const close = parseWhen(closing, today, "closing");
      const closingMs = closingDayMs(close, today);
      if (closingMs < utcMidnight(today)) ask("That closing day has passed. Ask the visitor whether they have closed, and which day the Closing Disclosure came.");
      const newWait = NEW_WAIT.has(change);
      const lead = newWait ? `${NEW_WAIT.get(change)} ` : "";
      const source = newWait ? CORRECTED_WAIT : SOURCE;
      return { ...lastDayAnswer(closingMs, today, lead), source };
    }
    if (NEW_WAIT.has(change)) {
      // Read out as written, so it is addressed to the buyer. A model once said an allowed reason avoids the wait.
      const answer = change === "apr"
        ? `That depends on whether the APR became inaccurate, not on whether the change was allowed. ${NEW_WAIT.get(change)} If it is still accurate, there is no new wait.`
        : NEW_WAIT.get(change);
      return { answer: `${answer} Which day did the corrected form come?`, source: CORRECTED_WAIT };
    }
    ask("The day the Closing Disclosure came is missing. Say first: \"You can close on the third business day after the day it reaches you. Saturdays count; Sundays and federal holidays do not. If it was mailed or emailed and you cannot show when it came, it counts as received three business days after it was sent.\" Then ask the visitor which weekday or date it arrived or was sent.");
  }
  const mailed = !hasArrived;
  const start = mailed ? parseWhen(sent, today, "sent") : parseWhen(arrived, today, "arrived");
  const close = given(closing) ? parseWhen(closing, today, "closing", start.kind === "date" ? new Date(start.ms) : today) : null;
  const newWait = NEW_WAIT.has(change);
  const lead = newWait ? `${NEW_WAIT.get(change)} ` : "";
  const source = [mailed && MAIL_SOURCE, newWait && CORRECTED_WAIT].filter(Boolean).join(" and ") || SOURCE;
  if (start.kind === "weekday" && close?.kind !== "date") {
    return { ...weekdayAnswer(start.weekday, close ? close.weekday : null, today, mailed, lead), source };
  }
  // One weekday and one date: the nearest such weekday before closing, or after the start. The answer states both dates.
  if (start.kind === "weekday") start.ms = close.ms - daysUntil(parts(close.ms).weekday, start.weekday) * DAY_MS;
  if (close?.kind === "weekday") close.ms = start.ms + daysUntil(close.weekday, parts(start.ms).weekday) * DAY_MS;
  return { ...dateAnswer(start.ms, close ? close.ms : null, mailed, lead), source };
}
