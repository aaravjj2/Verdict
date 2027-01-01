// The bill check page. The server works out every amount (POST /v1/public/bill-check); this only
// collects what was typed and shows the answer. Nothing is kept in the browser or on the server.

import { PRIVATE_BILL } from "../agent/private-bill.js";

/** Rows from pasted text: name, estimate, final and, if any, what the lender paid. Tabs or semicolons separate them
 * (commas appear in amounts). */
export function parsePasted(text) {
  return text.split(/\r?\n/).map((line) => line.split(/\t|;/).map((part) => part.trim()))
    .filter((parts) => parts[0] && parts.length >= 2)
    .map(([name, estimate = "", final = "", lender = ""]) => ({
      name: name.slice(0, 80), estimate, final, ...(lender && { lender_paid: lender }), kind: guessKind(name),
    }));
}

/** Only the two kinds a name settles; anything else is for the person to choose. */
export function guessKind(name) {
  if (/transfer tax/i.test(name)) return "transfer_tax";
  if (/\brecording (fee|charge)s?\b/i.test(name)) return "recording"; // a "recording tax" is a tax, not this
  return "";
}

/** A one-day calendar entry for the date a refund is due. ``deadline`` is YYYY-MM-DD. */
export function refundReminder(deadline) {
  const day = (date) => date.toISOString().slice(0, 10).replaceAll("-", "");
  const due = new Date(`${deadline}T00:00:00Z`);
  const next = new Date(due.getTime() + 86_400_000);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Verdict//Closing bill check//EN", "BEGIN:VEVENT",
    `UID:refund-${day(due)}@verdict`, `DTSTAMP:${day(due)}T000000Z`, `DTSTART;VALUE=DATE:${day(due)}`,
    `DTEND;VALUE=DATE:${day(next)}`, "SUMMARY:Closing-cost refund due from my lender",
    "DESCRIPTION:Check that the refund and a corrected Closing Disclosure have arrived.",
    "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
}

/** Short warning when a fee name settles the kind and the chosen kind disagrees. Never changes the choice. */
export function kindWarning(name, kind) {
  const guessed = guessKind(name);
  if (!guessed || !kind || guessed === kind) return "";
  const label = guessed === "transfer_tax" ? "transfer tax" : "recording fee";
  return `This name sounds like a ${label}, which differs from the kind chosen. Check your forms; nothing is changed for you.`;
}

/** YYYY-MM-DD as a person reads it: February 16, 2027. */
export function inWords(date) {
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
    .format(new Date(`${date}T00:00:00Z`));
}

/** The server's letter with its bracketed blanks filled. A blank left empty stays, so it is seen before sending. */
export function fillLetter(template, values) {
  return template.replace(/\[(Your name|Lender|Loan number|Property address)\]/g,
    (blankText, key) => (values[key] || "").trim() || blankText);
}

// The made-up forms used by the film and the sample case (fixtures/synthetic/demonstration).
export const EXAMPLE = Object.freeze({
  lines: [
    { name: "Origination fee", kind: "lender", estimate: "3,500", final: "3,500" },
    { name: "Underwriting fee", kind: "lender", estimate: "1,150.68", final: "1,150.68" },
    { name: "Processing fee", kind: "lender", estimate: "", final: "495" },
    { name: "Appraisal fee", kind: "no_shop", estimate: "650", final: "650" },
    { name: "Recording fees", kind: "recording", estimate: "200", final: "200" },
    { name: "Lender's title policy", kind: "listed", estimate: "1,500", final: "1,700" },
    { name: "Settlement agent fee", kind: "listed", estimate: "900", final: "1,080" },
    { name: "Homeowner's insurance, 12 months", kind: "prepaid", estimate: "1,500", final: "1,500" },
  ],
  // Two weeks ago, so the example's refund date is always still ahead.
  creditEstimate: "", creditFinal: "", closingDate: new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10),
});

/** What the forms gave for lender credits, and what is still the buyer's to type. */
export function creditNote({ lender_credit_estimate: estimate, lender_credit_final: final, cure_in_credit: cure,
  lines = [], payers_known: known, paid_by_others: others, lender_paid_left_out: leftOut }) {
  const unread = [estimate == null && "Loan Estimate", final == null && "Closing Disclosure"].filter(Boolean);
  // What the lender paid on single fees is part of its credit.
  const byFee = lines.reduce((sum, line) => sum + Number(line.lender_paid || 0), 0);
  const lower = final != null && Math.round((Number(final) + byFee - Number(cure || 0)) * 100)
    < Math.round(Number(estimate) * 100);
  return (unread.length
    ? `The lender credit on your ${unread.join(" and ")} could not be read and is blank: type it under `
      + `Credits and dates, or ${unread.length === 1 ? "0" : "leave it blank only"} if that form shows none. `
    : "Lender credits were filled from your forms: compare them too. ")
    + (cure ? "So was the part of the credit marked as a refund. " : "")
    + (cure === null ? "Your Closing Disclosure says part of the lender credit is a refund for going over a limit, "
      + "but that amount could not be read: type it under Credits and dates. " : "")
    // An amount paid by others without "(L)" may still be the lender's, so only the person can say.
    + (lower && others ? `The final credit is lower. Look at what others paid for: ${others.join(", ")}. `
      + "If your lender paid any of it, add that under “Lender paid” before you check. "
      : lower && known === false ? "The final credit is lower: if your lender paid a fee for you, "
        + "add it under “Lender paid” before you check. " : "")
    + (leftOut ? `Not added as lender credit: ${leftOut.join(", ")}. A lender also pays its own broker, which is `
      + "not money for you. If your lender paid a fee you owed, add it under “Lender paid”. " : "")
    + `${cure ? "Other refunds" : "Refunds"} and the closing date were not imported and are blank. `;
}

const AMOUNTS = ["name", "estimate", "final", "lender_paid"];
// Blank in the letter -> the box that fills it. These never leave the page: not in a request, not in storage.
const YOURS = { "Your name": "your-name", Lender: "your-lender", "Loan number": "loan-number",
  "Property address": "property-address" };
const EDITED = "You edited the letter, so these boxes no longer change it. Type the detail in the letter. "
  + "Checking the bill again writes a new letter and replaces your edits.";

function start() {
  const $ = (id) => document.getElementById(id);
  const rows = $("rows");
  const example = $("example");
  const submit = $("bill").querySelector("[type=submit]");
  let kinds = {};
  let kindDetails = {};
  let nextRow = 0;
  const extras = ["credit-estimate", "credit-final", "cure", "refunded", "closing-date"];

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const field = (label, cls, control) => {
    control.dataset.field = cls;
    return el("label", { className: cls }, label, control);
  };
  const addRow = (line = {}) => {
    const rowId = ++nextRow;
    const nameInput = el("input", { value: line.name || "", maxLength: 80 });
    const select = el("select", { required: true }, el("option", { value: "", textContent: "Choose what kind of fee this is…" }),
      ...Object.entries(kinds).map(([value, textContent]) => el("option", { value, textContent })));
    select.value = line.kind || "";
    const detail = el("p", { id: `kind-detail-${rowId}`, className: "kind-detail" });
    const warning = el("p", { id: `kind-warning-${rowId}`, className: "kind-warning" });
    // Keep description and warning outside <label> so the select's accessible name stays "Kind".
    select.setAttribute?.("aria-describedby", `${detail.id} ${warning.id}`);
    const updateKindNotes = () => {
      detail.textContent = kindDetails[select.value] || "";
      warning.textContent = kindWarning(nameInput.value, select.value);
    };
    updateKindNotes();
    select.addEventListener("change", updateKindNotes);
    nameInput.addEventListener("input", updateKindNotes);
    const remove = el("button", { type: "button", textContent: "Remove" });
    const row = el("div", { className: "fee-row" },
      field("Fee", "name", nameInput),
      field("Estimate $", "estimate", el("input", { value: line.estimate || "", inputMode: "decimal" })),
      field("You paid $", "final", el("input", { value: line.final || "", inputMode: "decimal" })),
      field("Lender paid $", "lender_paid", el("input", { value: line.lender_paid || "", inputMode: "decimal" })),
      remove, field("Kind", "kind", select), detail, warning);
    // null is an amount the PDF reader saw but could not read. A blank would mean "not charged".
    for (const key of ["estimate", "final", "lender_paid"]) {
      if (line[key] !== null) continue;
      const input = row.querySelector(`[data-field="${key}"]`);
      input.dataset.review = "";
      input.placeholder = "Type it";
    }
    remove.addEventListener("click", () => { row.remove(); recount(); $("add").focus(); });
    rows.append(row);
    return row;
  };
  const blank = (row) => AMOUNTS.every((f) => !row.querySelector(`[data-field="${f}"]`).value.trim())
    && !row.querySelector("[data-review]");
  // Rows can sit inside the fold, so they are never read as the direct children of #rows.
  const feeRows = () => [...rows.querySelectorAll(".fee-row")];
  const needsAnswer = (row) => !row.querySelector("select").value || !!row.querySelector("[data-review]");
  const fees = (n) => `${n} fee${n === 1 ? "" : "s"}`;
  // A question still waits on a fee until it is answered, removed or given a kind by hand.
  const open = (question) => question.asked.filter(({ row }) => row.isConnected && !blank(row)
    && !row.querySelector("select").value);
  const covered = () => new Set(questions.flatMap(open).map(({ row }) => row));
  // Enough of a row to know the fee by, in the question above it.
  const describe = (row) => {
    const input = (key) => row.querySelector(`[data-field="${key}"]`);
    const amount = (key, none) => {
      const value = input(key).value.trim();
      if (!value) return "review" in input(key).dataset ? "not read" : none;
      // Thousands separators are for the label only; the box and the request keep what was typed.
      const text = value.replace(/^\$/, "");
      const digits = text.replaceAll(",", "");
      const plain = (!text.includes(",") || /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) && /^\d+(\.\d+)?$/.test(digits);
      if (!plain) return `$${text}`;
      const [whole, frac] = digits.split(".");
      return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac === undefined ? "" : `.${frac}`}`;
    };
    const paid = input("lender_paid");
    const none = /[1-9]/.test(paid.value) ? "lender paid" : "review" in paid.dataset ? "not read" : "nothing paid";
    return `${input("name").value.trim() || "Fee with no name"} · ${amount("estimate", "no estimate")} → `
      + amount("final", none);
  };
  const recount = () => {
    const waiting = covered();
    for (const question of questions) {
      for (const { row, label, text } of question.asked) {
        label.hidden = !waiting.has(row);
        if (waiting.has(row)) text.textContent = describe(row);
      }
      $(question.id).hidden = !open(question).length;
    }
    const line = $("need-count");
    if (!line.hidden) {
      const own = feeRows().filter((row) => !blank(row) && needsAnswer(row)
        && (!waiting.has(row) || row.querySelector("[data-review]"))).length;
      const needs = `${fees(own)} ${own === 1 ? "needs your answer on its row" : "need your answer on their rows"}.`;
      const above = questions.filter((question) => open(question).length).length;
      const text = above ? `Answer the ${above === 1 ? "question" : "questions"} above, which `
          + `${above === 1 ? "covers" : "cover"} ${fees(waiting.size)}.${own ? ` Also, ${needs}` : ""}`
        : own ? needs : "Nothing is left to answer. Check the amounts against your forms too.";
      if (line.textContent !== text) line.textContent = text; // written again, it would be read out at every key
    }
    const fold = rows.querySelector(".folded");
    if (!fold) return;
    const inside = [...fold.querySelectorAll(".fee-row")];
    const n = inside.length;
    if (!n) { fold.remove(); return; }
    const asked = inside.filter((row) => waiting.has(row)).length;
    const unset = inside.filter((row) => !waiting.has(row) && needsAnswer(row)).length;
    fold.querySelector("summary").textContent = `${fees(n)} read from your forms. `
      + (asked ? `${asked} of them ${asked === 1 ? "waits" : "wait"} for your answer above. ` : "")
      + (unset ? `${unset} of them ${unset === 1 ? "needs" : "need"} your answer inside. ` : "")
      + `Open to compare ${n === 1 ? "it" : "them"} with your forms.`;
  };
  // Done once, after a prefill. An answered row stays where it is, never moving from under the buyer's hands.
  const foldSettled = () => {
    const all = feeRows();
    const waiting = covered();
    // A row whose name and kind disagree stays in view: folded, its warning would go unseen.
    const folded = all.filter((row) => !row.querySelector("[data-review]")
      && (waiting.has(row) || (!needsAnswer(row) && !row.querySelector(".kind-warning").textContent)));
    folded.sort((a, b) => waiting.has(b) - waiting.has(a));
    if (folded.length) {
      rows.replaceChildren(...all.filter((row) => !folded.includes(row)),
        el("details", { className: "folded" }, el("summary"), ...folded));
    }
    $("need-count").hidden = !all.some(needsAnswer);
    recount();
  };
  // A closed fold cannot take focus.
  const reveal = (control) => {
    const fold = control.closest("details");
    if (fold) fold.open = true;
    control.focus();
  };
  const dropBlankRows = () => { feeRows().filter(blank).forEach((row) => row.remove()); recount(); };
  const list = (id, items) => $(id).replaceChildren(...items.map((item) => el("li", {}, item)));
  // A result describes the figures it was worked out from; once they change it is taken away.
  let revision = 0;
  let checked = null;
  let refundBy = null;
  let creditsUnread = false;
  const stale = () => {
    revision++;
    $("result").hidden = true;
    for (const id of ["status", "shop-missing", "required-missing"]) $(id).textContent = "";
  };

  // The boxes rebuild the letter only until it has been edited by hand, so typed changes are never lost to them.
  let template = "";
  let edited = false;
  const writeLetter = () => {
    $("letter").value = fillLetter(template,
      Object.fromEntries(Object.entries(YOURS).map(([key, id]) => [key, $(id).value])));
    $("copy").textContent = "Copy the letter";
  };
  for (const id of Object.values(YOURS)) {
    $(id).addEventListener("input", () => {
      if (!edited) writeLetter();
      else $("yours-status").textContent = EDITED;
    });
  }
  $("letter").addEventListener("input", () => {
    edited = true;
    $("yours-status").textContent = EDITED;
    $("copy").textContent = "Copy the letter";
  });
  // A narrow select cuts its text off, so the chosen loan type is also written out under it.
  const showLoan = () => {
    $("transaction-full").textContent = $("transaction").selectedOptions?.[0]?.textContent || "";
  };
  $("transaction").addEventListener("change", showLoan);

  // The forms cannot say who picked a company or what the lender required, so the person is asked once and
  // nothing is set until they answer. An empty kind is left for them to choose on the row.
  const questions = [
    { id: "shop", asked: [], flag: "ask_provider", kind: (ticked) => (ticked ? "own_choice" : "listed"),
      done: (set) => `Set the kind of ${fees(set)}. You can change any of them in the fee list below the questions. `
        + "If a company is tied to your lender or broker, choose that kind instead." },
    { id: "required", asked: [], flag: "ask_required", kind: (ticked) => (ticked ? "" : "optional"),
      done: (set, left) => (set ? `Set the kind of ${fees(set)}. You can change any of them in the fee list below the questions.`
        + (left ? ` Choose the kind of each fee your lender required (${left}) on its row.` : "")
        : `Choose the kind of each fee your lender required (${left}) on its row.`) },
  ];
  const ask = (question, pairs) => {
    question.asked = pairs.filter(([line]) => line[question.flag]).map(([, row]) => {
      const tick = el("input", { type: "checkbox" });
      const text = el("span", { textContent: describe(row) });
      return { row, tick, text, label: el("label", {}, tick, text) };
    });
    $(`${question.id}-list`).replaceChildren(...question.asked.map(({ label }) => label));
    $(`${question.id}-missing`).textContent = "";
    $(question.id).hidden = !question.asked.length;
  };
  for (const question of questions) {
    $(`${question.id}-set`).addEventListener("click", () => {
      stale();
      let set = 0;
      const left = [];
      let warned = 0;
      for (const { row, tick } of question.asked) {
        const select = row.querySelector("select");
        if (!row.isConnected || select.value) continue; // removed, or already chosen by hand
        const kind = question.kind(tick.checked);
        if (!kind) {
          // Nothing is set for this one, so it comes out of the fold to be seen.
          const fold = row.closest("details");
          if (fold) rows.insertBefore(row, fold);
          left.push(select);
          continue;
        }
        select.value = kind;
        select.dispatchEvent(new Event("change"));
        set++;
        // A warning inside the closed fold would go unseen, so the row comes out. Focus stays where it goes today.
        if (row.querySelector(".kind-warning").textContent) {
          warned++;
          const fold = row.closest("details");
          if (fold) rows.insertBefore(row, fold);
        }
      }
      ask(question, []);
      recount();
      $("status").textContent = question.done(set, left.length)
        + (warned ? ` ${fees(warned)} ${warned === 1 ? "has a name that does" : "have names that do"} not fit the kind: read the note on the row.` : "");
      // To what still needs an answer, if anything does; the status is read out either way.
      const next = questions.find((other) => open(other).length);
      (left[0] || (next ? open(next)[0].tick : $("status"))).focus();
    });
  }

  const fill = (data) => {
    stale();
    rows.replaceChildren();
    $("need-count").hidden = true;
    const pairs = data.lines.map((line) => [line, addRow(line)]);
    questions.forEach((question) => ask(question, pairs));
    const values = [data.creditEstimate, data.creditFinal, data.cure, "", data.closingDate];
    extras.forEach((id, i) => { $(id).value = values[i] || ""; });
    // A blank is checked as $0. With only one credit read, or a refund stated, that would give a wrong answer.
    const oneUnread = (data.creditEstimate === null) !== (data.creditFinal === null);
    creditsUnread = data.creditEstimate === null && data.creditFinal === null;
    [data.creditEstimate, data.creditFinal, data.cure].forEach((value, i) => {
      const input = $(extras[i]);
      delete input.dataset.review;
      input.placeholder = "";
      if (value === null && (i === 2 || oneUnread)) {
        input.dataset.review = "";
        input.placeholder = "Type it";
      }
    });
  };
  const typed = () => !feeRows().every(blank) || [...rows.querySelectorAll("select")].some((s) => s.value)
    || extras.some((id) => $(id).value.trim()) || $("paste").value.trim();
  // The example is filled in and checked in one go, but never over figures already typed.
  example.addEventListener("click", () => {
    if ((typed() || $("transaction").selectedIndex > 0) && !confirm("Replace your figures and loan type with an example?")) return;
    fill(EXAMPLE);
    $("transaction").selectedIndex = 0;
    showLoan();
    $("bill").requestSubmit();
  });
  $("add").addEventListener("click", () => { stale(); addRow().querySelector("input").focus(); });
  $("use-paste").addEventListener("click", () => {
    const found = parsePasted($("paste").value);
    if (!found.length) { $("status").textContent = "Nothing to add. Put one fee on each line: name; estimate; final amount."; return; }
    stale();
    dropBlankRows();
    found.forEach(addRow);
    recount();
    $("paste").value = "";
  });
  $("bill").addEventListener("input", (event) => {
    // Only a typed amount settles an unread one; emptied again, it would read as "not charged".
    if (event.target.value.trim()) delete event.target.dataset.review;
    else if (event.target.placeholder === "Type it") event.target.dataset.review = "";
    if (event.target.id !== "paste") stale();
    recount();
  });

  const estimatePdf = $("estimate-pdf"), finalPdf = $("final-pdf"), prefill = $("prefill"), pdfStatus = $("pdf-status");
  let ready = false;
  const canPrefill = () => { prefill.disabled = !(ready && estimatePdf.files[0] && finalPdf.files[0]); };
  estimatePdf.addEventListener("change", canPrefill);
  finalPdf.addEventListener("change", canPrefill);
  prefill.addEventListener("click", async () => {
    const [first, second] = [estimatePdf.files[0], finalPdf.files[0]];
    prefill.disabled = true;
    pdfStatus.textContent = "Reading both forms…";
    try {
      const send = async () => {
        const reply = await fetch(new URL("../v1/public/bill-prefill", location.href), {
          method: "POST", body: new Blob([first, second]),
          headers: { "Content-Type": "application/octet-stream", "X-Estimate-Bytes": String(first.size) },
          cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(45_000),
        });
        return [reply, await reply.json()];
      };
      let [response, out] = await send();
      // The reader takes one upload at a time from an address, and an office or a home shares one.
      for (let wait = 0; out.code === "BUSY" && wait < 3; wait++) {
        pdfStatus.textContent = "The PDF reader is busy. Trying again…";
        await new Promise((done) => setTimeout(done, 3000));
        [response, out] = await send();
      }
      if (!response.ok) throw new Error(out.message || "The forms could not be read.");
      if (typed() && !confirm("Replace the figures you have typed with the ones from these forms? Credits, refunds and the closing date you typed are cleared unless the forms give them.")) {
        pdfStatus.textContent = "Your figures were kept.";
        return;
      }
      fill({ lines: out.lines, creditEstimate: out.lender_credit_estimate, creditFinal: out.lender_credit_final,
        cure: out.cure_in_credit });
      foldSettled();
      const unread = rows.querySelectorAll("[data-review]").length;
      pdfStatus.textContent = `Added ${out.lines.length} fees. Compare each with your forms and `
        + (covered().size ? "answer the questions below. " : "choose any missing kind. ")
        + creditNote(out)
        + (out.payers_known ? (out.lines.some((line) => line.lender_paid !== undefined)
          ? "Added what you paid, and what your lender paid for you (marked L)." : "Only fees you paid were added.")
          : "We could not tell who paid every fee: remove any the seller or someone else paid, and put any your "
            + "lender paid under “Lender paid”, before you check.")
        + (unread ? ` Type the amounts that could not be read (${unread}).` : "");
    } catch (error) {
      pdfStatus.textContent = error.name === "Error" ? error.message : "The forms could not be read. Enter the figures below.";
    } finally {
      canPrefill();
    }
  });
  $("bill").addEventListener("click", (event) => { if (event.target.textContent === "Remove") stale(); });

  $("bill").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!ready || submit.disabled) return;
    stale();
    dropBlankRows();
    // A blank starter row is not a fee. A filled lender credit on the estimate is enough on its own.
    const estimateCredit = $("credit-estimate").value.trim();
    const creditDigits = estimateCredit.replace(/[$,()\s\u2212+-]/g, "");
    const creditOnly = creditDigits !== "" && Number(creditDigits) !== 0;
    if (!feeRows().length && !creditOnly) {
      addRow();
      $("status").textContent = "Enter a fee or the lender credit on the Loan Estimate.";
      return;
    }
    const pending = questions.find((question) => open(question).length);
    if (pending) {
      // Said inside the question: #status sits below the button, out of sight from up there.
      $(`${pending.id}-missing`).textContent = "Answer this first: tick any that apply, then press “Set these kinds”.";
      $(pending.id).scrollIntoView({ block: "start" });
      open(pending)[0].tick.focus({ preventScroll: true });
      return;
    }
    const unsure = [...rows.querySelectorAll("select")].find((select) => !select.value);
    if (unsure) { $("status").textContent = "Choose what kind each fee is."; reveal(unsure); return; }
    const unread = rows.querySelector("[data-review]");
    if (unread) { $("status").textContent = "Type the amounts the PDF reader could not read."; reveal(unread); return; }
    const credit = extras.map((id) => $(id)).find((input) => "review" in input.dataset);
    if (credit) {
      $("status").textContent = "Type the amount marked under Credits and dates, or 0 if your form shows none.";
      credit.focus();
      return;
    }
    const body = {
      transaction_type: $("transaction").value,
      lines: feeRows().map((row) => Object.fromEntries(
        [...row.querySelectorAll("[data-field]")].map((c) => [c.dataset.field, c.value]))),
      lender_credit_estimate: $("credit-estimate").value,
      lender_credit_final: $("credit-final").value,
      cure_in_credit: $("cure").value,
      already_refunded: $("refunded").value,
      closing_date: $("closing-date").value,
    };
    const sent = revision;
    submit.disabled = example.disabled = true;
    try {
      const response = await fetch(new URL("../v1/public/bill-check", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(45_000),
      });
      const out = await response.json();
      if (sent !== revision) return;
      // The server names a fee by its name or number, so every row has to be in view to find it.
      const fold = rows.querySelector(".folded");
      if (!response.ok && fold) fold.open = true;
      if (!response.ok) throw new Error(out.message || "The bill could not be checked.");
      checked = body;
      $("answer").textContent = out.answer;
      list("reasons", out.reasons);
      const due = out.owed_minor && !out.could_be_rounding && out.refund_deadline;
      $("deadline").textContent = !due ? "" : out.refund_deadline_passed
        ? `The 60 days for a refund ended on ${inWords(due)}.`
        : `A refund is due by ${inWords(due)}, 60 days after closing.`;
      $("letter-box").hidden = !out.letter;
      template = out.letter || "";
      edited = false;
      $("yours-status").textContent = "";
      writeLetter();
      refundBy = due && !out.refund_deadline_passed ? due : null;
      $("remind").hidden = !refundBy;
      // Only what was entered is known here: the two forms can name one cost differently.
      list("caveats", [...(out.ask_about ? [`The estimate is blank or $0 for ${out.ask_about.join(", ")}. If your Loan Estimate `
        + "says the same, ask your lender why: a cost it required and knew about should have been there."] : []),
      ...(creditsUnread && !body.lender_credit_estimate.trim() && !body.lender_credit_final.trim()
        ? ["Your forms' lender credits could not be read, so they count as $0 here. If either form shows a credit, "
          + "type both under Credits and dates and check again."] : []),
      ...out.caveats]);
      list("sources", out.sources.map((s) => el("a", { href: s.url, textContent: s.title, rel: "noopener", target: "_blank" })));
      $("result").hidden = false;
      $("result").scrollIntoView({ block: "start" });
      $("answer").focus({ preventScroll: true });
    } catch (error) {
      if (sent !== revision) return;
      $("status").textContent = error.name === "Error" ? error.message : "The server did not answer. Try again.";
      $("status").focus();
    } finally {
      submit.disabled = example.disabled = false;
    }
  });
  // The figures go to the agent page in this tab only, where the visitor can forget them.
  $("ask").addEventListener("click", () => {
    try { sessionStorage.setItem(PRIVATE_BILL, JSON.stringify(checked)); } catch { /* the agent then asks for figures */ }
  });
  $("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("letter").value);
      $("copy").textContent = "Copied";
    } catch {
      $("letter").select();
      $("copy").textContent = "Press Ctrl+C or ⌘C to copy";
    }
  });

  // Everything below is made in the browser: nothing more is sent anywhere.
  const save = (name, type, text) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    el("a", { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  $("download").addEventListener("click", () => save("letter-to-lender.txt", "text/plain;charset=utf-8", $("letter").value));
  $("remind").addEventListener("click", () => save("refund-date.ics", "text/calendar;charset=utf-8", refundReminder(refundBy)));
  // A text box prints only what it shows, so paper gets the letter as ordinary text.
  globalThis.addEventListener?.("beforeprint", () => { $("letter-print").textContent = $("letter").value; });
  $("print").addEventListener("click", () => globalThis.print());

  // The kinds come from the server, so the page and the agent offer the same ones. Rows cannot be built before them.
  const builders = [example, $("add"), $("use-paste"), submit];
  builders.forEach((b) => { b.disabled = true; });
  fetch(new URL("../v1/public/capabilities", location.href), { cache: "no-store" })
    .then((r) => r.json())
    .then((catalog) => {
      const schema = catalog.items.find((c) => c.name === "check_closing_bill").input_schema.properties;
      const loans = schema.transaction_type;
      $("transaction").replaceChildren(...loans.enum.map((value, i) => el("option", { value, textContent: loans["x-labels"][i] })));
      showLoan();
      const help = schema.lines.items.properties.kind;
      kinds = Object.fromEntries(help.enum.map((key, i) => [key, help["x-labels"][i]]));
      kindDetails = Object.fromEntries(help.enum.map((key, i) => [key, help["x-details"][i]]));
      $("kinds").replaceChildren(...help["x-labels"].flatMap((label, i) => [el("dt", { textContent: label }), el("dd", { textContent: help["x-details"][i] })]));
      addRow();
      builders.forEach((b) => { b.disabled = false; });
      ready = true;
      canPrefill();
      // "Try a sample" on the front page lands here: run it, unless figures are already on the page.
      if (new URLSearchParams(location.search).get("sample") === "1" && !typed()) {
        fill(EXAMPLE);
        $("bill").requestSubmit();
      }
    })
    .catch(() => { $("status").textContent = "The check could not load. Reload the page."; });
}

if (typeof document !== "undefined" && document.getElementById("bill")) start();
