// Simulated title company notes for the four made-up sample cases. Nothing here is real data or changes Verdict.
const SECOND_VISIT_NOTE = "Simulated note: the settlement fee was billed at $1,080 against an estimate of $900 because a second signing visit was added.";

const SAMPLE_NOTES = Object.freeze({
  "SYN-DEMO-0001": SECOND_VISIT_NOTE,
  "SYN-DEMO-0002": "Simulated note: the settlement fee was billed at $900, as estimated.",
  "SYN-DEMO-0003": SECOND_VISIT_NOTE,
  "SYN-DEMO-0004": "No final invoice has been issued for this sample case yet, so there is nothing to explain.",
});

export const SAMPLE_CASE_REFS = Object.freeze(Object.keys(SAMPLE_NOTES));

export function sampleCaseNote(args) {
  const ref = args?.case_ref;
  if (typeof ref !== "string" || !Object.hasOwn(SAMPLE_NOTES, ref)) {
    return { ok: false, reason: "Unknown sample case reference." };
  }
  return { ok: true, case_ref: ref, simulated: true, statement: SAMPLE_NOTES[ref] };
}
