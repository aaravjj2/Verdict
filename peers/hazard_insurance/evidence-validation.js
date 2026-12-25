// Deterministic validation of the binder evidence Harborline returns. No I/O, no model,
// no clock: the same record and permitted fields always give the same answer. This is
// the insurer-side gate before anything is offered to the lender's control plane; the
// control plane validates the submitted fields again as untrusted evidence.
const INTEGER_MINOR_FIELDS = new Set(["coverage_amount_minor", "annual_premium_minor"]);

export function validateBinderEvidence(record, permittedFields = []) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, reason: "No policy record was found." };
  }
  if (record.binder_status !== "BOUND") {
    return { ok: false, reason: `Binder status is ${String(record.binder_status ?? "unknown")}, not BOUND.` };
  }
  // An unresolved exception is a legitimate rejection: fail closed, send no evidence.
  if (typeof record.open_exception === "string" && record.open_exception.trim()) {
    return { ok: false, reason: `Unresolved underwriting exception ${record.open_exception}; no evidence is sent.` };
  }
  const fields = {};
  for (const name of permittedFields) {
    if (!Object.hasOwn(record, name)) {
      return { ok: false, reason: `The policy record has no ${name} field.` };
    }
    const value = record[name];
    if (INTEGER_MINOR_FIELDS.has(name) && (!Number.isSafeInteger(value) || value < 0)) {
      return { ok: false, reason: `${name} must be a non-negative integer number of minor units.` };
    }
    fields[name] = value;
  }
  if (Object.hasOwn(fields, "effective_date") && !/^\d{4}-\d{2}-\d{2}$/.test(fields.effective_date)) {
    return { ok: false, reason: "effective_date must be an ISO calendar date." };
  }
  return { ok: true, fields };
}
