/*
 * One place for the values the frozen backend actually accepts.
 *
 * Every literal here is copied from the server's own validation sets:
 *   src/mortgage/arbiter/types.py      TOLERANCE_CATEGORIES, PAYERS, PROVIDER_CHOICES
 *   src/mortgage/contracts.py          ArtifactUpload.kind, ProposalOp.op, TaskRequest.kind
 *   src/mortgage/services/tasks.py     PERMITTED_FIELDS, REQUIRED_FIELDS
 * Display labels are separate from the values so no screen has to guess.
 */

export const TOLERANCE_CATEGORIES = Object.freeze({
  ZERO: "Zero tolerance",
  TEN_PERCENT: "10% cumulative",
  UNLIMITED: "No tolerance",
});

export const PROVIDER_CHOICES = Object.freeze({
  NOT_SHOPPABLE: "Provider chosen by lender",
  SHOPPED_FROM_LIST: "Shopped from lender list",
  BORROWER_SELECTED: "Borrower selected",
});

export const PAYERS = Object.freeze({
  BORROWER: "Borrower",
  SELLER: "Seller",
  LENDER: "Lender",
  OTHER: "Other",
});

export const DECISION_REASON_CODES = Object.freeze({
  VERIFIED_CORRECTION: "Verified correction",
  EVIDENCE_INSUFFICIENT: "Evidence insufficient",
  POLICY_CONCERN: "Policy concern",
  READY_CONFIRMED: "Ready confirmed",
  OTHER: "Other",
});

export const TASK_KINDS = Object.freeze({
  INSURANCE_BINDER: {
    label: "Insurance binder",
    plain: "Waiting for insurance evidence",
    permitted: {
      binder_status: { type: "enum", label: "Binder status", options: ["BOUND", "EXCEPTION", "PENDING", "CANCELLED"], required: true },
      coverage_amount_minor: { type: "money", label: "Coverage amount" },
      annual_premium_minor: { type: "money", label: "Annual premium" },
      effective_date: { type: "date", label: "Effective date" },
      open_exception: { type: "text", label: "Open issue (exception)", optional: true },
    },
  },
  TITLE_FEE_REVISION: {
    label: "Title fee revision",
    plain: "Waiting for title fee evidence",
    permitted: {
      fee_key: { type: "text", label: "Fee key", required: true },
      amount_minor: { type: "money", label: "Corrected amount", required: true },
      reason: { type: "text", label: "Reason", required: true },
    },
  },
});

/* The Loan Estimate baseline the wizard discloses. The server validates every
 * classification, so these come from the same sets above rather than literals. */
export const LE_FEE_TEMPLATE = Object.freeze([
  { fee_key: "origination_fee", label: "Origination fee", section: "A", amount: "3500.00", tolerance_category: "ZERO", provider_choice: "NOT_SHOPPABLE", payer: "BORROWER", finance_charge: true },
  { fee_key: "underwriting_fee", label: "Underwriting fee", section: "A", amount: "1150.68", tolerance_category: "ZERO", provider_choice: "NOT_SHOPPABLE", payer: "BORROWER", finance_charge: true },
  { fee_key: "appraisal_fee", label: "Appraisal fee", section: "B", amount: "650.00", tolerance_category: "TEN_PERCENT", provider_choice: "NOT_SHOPPABLE", payer: "BORROWER", finance_charge: false },
  { fee_key: "credit_report_fee", label: "Credit report fee", section: "B", amount: "45.00", tolerance_category: "TEN_PERCENT", provider_choice: "NOT_SHOPPABLE", payer: "BORROWER", finance_charge: false },
  { fee_key: "title_insurance", label: "Title insurance", section: "B", amount: "1200.00", tolerance_category: "TEN_PERCENT", provider_choice: "SHOPPED_FROM_LIST", payer: "BORROWER", finance_charge: false },
]);

const SETS = {
  tolerance_category: TOLERANCE_CATEGORIES,
  provider_choice: PROVIDER_CHOICES,
  payer: PAYERS,
};

/** Throws before a request is sent if a classified fee would be refused by the server. */
export function assertFee(fee) {
  for (const field of ["tolerance_category", "provider_choice", "payer"]) {
    const allowed = SETS[field];
    if (fee[field] != null && !Object.hasOwn(allowed, fee[field])) {
      throw new Error(`Unsupported ${field} "${fee[field]}" on ${fee.fee_key}`);
    }
  }
  if (!Number.isInteger(fee.amount_minor) || fee.amount_minor < 0) {
    throw new Error(`Fee ${fee.fee_key} needs a non-negative integer amount`);
  }
  return fee;
}

/** The permitted submission fields for a task kind, in the server's order. */
export function taskFields(kind) {
  return TASK_KINDS[kind]?.permitted || {};
}

export function taskLabel(kind) {
  return TASK_KINDS[kind]?.plain || TASK_KINDS[kind]?.label || kind;
}
