// A bill handed over from the check page. It stays in this tab's storage (the free chat reloads the page) until the
// visitor forgets it or closes the tab. The runtime passes it to the bill check as sly_data, so the AI model never
// receives what was typed.
export const PRIVATE_BILL = "verdict.private-bill";

let bill;

export function privateBill() {
  if (bill === undefined) {
    bill = null;
    try {
      const raw = sessionStorage.getItem(PRIVATE_BILL);
      if (raw) bill = JSON.parse(raw);
    } catch { /* storage may be off, and then there is no private bill */ }
  }
  return bill;
}

export function forgetBill() {
  try { sessionStorage.removeItem(PRIVATE_BILL); } catch { /* nothing was kept */ }
}

const money = (minor) => `$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What the model is told: which limits were broken and by how much. No fee name, typed figure, date or letter. */
export function findingsOnly(out) {
  const none = out.no_increase_allowed || [];
  const broken = [
    ["fees that may not increase", none.reduce((sum, fee) => sum + fee.over_minor, 0)],
    ["fees that may rise 10% together", out.ten_percent_group?.over_minor || 0],
    ["lender credit below the estimate", out.lender_credit_shortfall_minor || 0],
  ].filter(([, minor]) => minor > 0).map(([limit, minor]) => ({ limit, over: money(minor) }));
  return {
    who_pays: out.could_be_rounding ? "The difference is small enough to be rounding on the Loan Estimate. The visitor should "
        + "ask the lender for the unrounded figures first. The visitor owes nothing."
      : out.owed_minor ? "The lender owes this money back to the visitor. The visitor owes nothing."
      : "The check found no money to refund.",
    ...(out.refund_deadline_passed && { deadline: "The 60 days for a refund have ended." }),
    owed: out.owed, owed_minor: out.owed_minor, broken_limits: broken, legal_advice: false,
    note: "What is owed already counts every broken limit listed here, less any refund already made. "
      + "The visitor's fee names, figures and letter are on the bill check page. You do not have them.",
  };
}
