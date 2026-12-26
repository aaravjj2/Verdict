// The bill check page. The server works out every amount (POST /v1/public/bill-check); this only
// collects what was typed and shows the answer. Nothing is kept in the browser or on the server.

/** Rows from pasted text: name, estimate, final, separated by tabs or semicolons (commas appear in amounts). */
export function parsePasted(text) {
  return text.split(/\r?\n/).map((line) => line.split(/\t|;/).map((part) => part.trim()))
    .filter((parts) => parts[0] && parts.length >= 2)
    .map(([name, estimate = "", final = ""]) => ({ name: name.slice(0, 80), estimate, final, kind: guessKind(name) }));
}

/** Only the two kinds a name settles; anything else is for the person to choose. */
export function guessKind(name) {
  if (/transfer tax/i.test(name)) return "transfer_tax";
  if (/\brecording (fee|charge)s?\b/i.test(name)) return "recording"; // a "recording tax" is a tax, not this
  return "";
}

export const EXAMPLE = Object.freeze({
  lines: [
    { name: "Origination charge", kind: "lender", estimate: "1,200", final: "1,200" },
    { name: "Appraisal fee", kind: "no_shop", estimate: "500", final: "650" },
    { name: "Title and settlement services", kind: "listed", estimate: "900", final: "1,150" },
    { name: "Recording fee", kind: "recording", estimate: "100", final: "145" },
  ],
  creditEstimate: "500", creditFinal: "300", closingDate: "2026-12-18",
});

function start() {
  const $ = (id) => document.getElementById(id);
  const rows = $("rows");
  let kinds = {};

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
    const select = el("select", { required: true }, el("option", { value: "", textContent: "Choose what kind of fee this is…" }),
      ...Object.entries(kinds).map(([value, textContent]) => el("option", { value, textContent })));
    select.value = line.kind || "";
    const remove = el("button", { type: "button", textContent: "Remove" });
    const row = el("div", { className: "fee-row" },
      field("Fee", "name", el("input", { value: line.name || "", maxLength: 80 })),
      field("Estimate $", "estimate", el("input", { value: line.estimate || "", inputMode: "decimal" })),
      field("Final $", "final", el("input", { value: line.final || "", inputMode: "decimal" })),
      remove, field("Kind", "kind", select));
    remove.addEventListener("click", () => { row.remove(); $("add").focus(); });
    rows.append(row);
    return row;
  };
  const blank = (row) => ["name", "estimate", "final"].every((f) => !row.querySelector(`[data-field="${f}"]`).value.trim());
  const dropBlankRows = () => [...rows.children].filter(blank).forEach((row) => row.remove());
  const list = (id, items) => $(id).replaceChildren(...items.map((item) => el("li", {}, item)));
  // A result describes the figures it was worked out from; once they change it is taken away.
  const stale = () => { $("result").hidden = true; $("status").textContent = ""; };

  const fill = (data) => {
    stale();
    rows.replaceChildren();
    data.lines.forEach(addRow);
    $("credit-estimate").value = data.creditEstimate;
    $("credit-final").value = data.creditFinal;
    $("closing-date").value = data.closingDate;
    $("refunded").value = "";
  };
  // The example is filled in and checked in one go, but never over figures already typed.
  $("example").addEventListener("click", () => {
    if (![...rows.children].every(blank) && !confirm("Replace the figures you have typed with an example?")) return;
    fill(EXAMPLE);
    $("bill").requestSubmit();
  });
  $("add").addEventListener("click", () => { stale(); addRow().querySelector("input").focus(); });
  $("use-paste").addEventListener("click", () => {
    const found = parsePasted($("paste").value);
    if (!found.length) { $("status").textContent = "Nothing to add. Put one fee on each line: name; estimate; final amount."; return; }
    stale();
    dropBlankRows();
    found.forEach(addRow);
    $("paste").value = "";
  });
  $("bill").addEventListener("input", (event) => { if (event.target.id !== "paste") stale(); });
  $("bill").addEventListener("click", (event) => { if (event.target.textContent === "Remove") stale(); });

  $("bill").addEventListener("submit", async (event) => {
    event.preventDefault();
    stale();
    dropBlankRows();
    if (!rows.children.length) { addRow(); $("status").textContent = "Add at least one fee."; return; }
    const unsure = [...rows.querySelectorAll("select")].find((select) => !select.value);
    if (unsure) { $("status").textContent = "Choose what kind each fee is."; unsure.focus(); return; }
    const body = {
      lines: [...rows.children].map((row) => Object.fromEntries(
        [...row.querySelectorAll("[data-field]")].map((c) => [c.dataset.field, c.value]))),
      lender_credit_estimate: $("credit-estimate").value,
      lender_credit_final: $("credit-final").value,
      already_refunded: $("refunded").value,
      closing_date: $("closing-date").value,
    };
    const button = event.submitter || $("bill").querySelector("[type=submit]");
    button.disabled = true;
    const sent = JSON.stringify(body);
    try {
      const response = await fetch(new URL("../v1/public/bill-check", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: sent,
        cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(45_000),
      });
      const out = await response.json();
      if (!response.ok) throw new Error(out.message || "The bill could not be checked.");
      $("answer").textContent = out.answer;
      list("reasons", out.reasons);
      $("deadline").textContent = out.owed_minor && out.refund_deadline
        ? `A refund is due by ${out.refund_deadline}, 60 days after closing.` : "";
      $("letter-box").hidden = !out.letter;
      $("letter").value = out.letter || "";
      list("caveats", out.caveats);
      list("sources", out.sources.map((s) => el("a", { href: s.url, textContent: s.title, rel: "noopener", target: "_blank" })));
      $("result").hidden = false;
      $("answer").focus();
    } catch (error) {
      $("status").textContent = error.name === "Error" ? error.message : "The server did not answer. Try again.";
    } finally {
      button.disabled = false;
    }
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

  // The kinds come from the server, so the page and the agent offer the same ones. Rows cannot be built before them.
  const builders = ["example", "add", "use-paste"].map($).concat($("bill").querySelector("[type=submit]"));
  builders.forEach((b) => { b.disabled = true; });
  fetch(new URL("../v1/public/capabilities", location.href), { cache: "no-store" })
    .then((r) => r.json())
    .then((catalog) => {
      const help = catalog.items.find((c) => c.name === "check_closing_bill").input_schema.properties.lines.items.properties.kind;
      kinds = Object.fromEntries(help.enum.map((key, i) => [key, help["x-labels"][i]]));
      $("kinds").replaceChildren(...help["x-labels"].flatMap((label, i) => [el("dt", { textContent: label }), el("dd", { textContent: help["x-details"][i] })]));
      addRow();
      builders.forEach((b) => { b.disabled = false; });
    })
    .catch(() => { $("status").textContent = "The check could not load. Reload the page."; });
}

if (typeof document !== "undefined") start();
