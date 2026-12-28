// Simulated insurer notes for the four made-up sample cases. Nothing here is real data or changes Verdict.
const SAMPLE_NOTES = Object.freeze({
  "SYN-DEMO-0001": "No binder request has reached Harborline for this sample case, so nothing was sent.",
  "SYN-DEMO-0002": "Harborline has an open binder request for this sample case and has not answered it yet.",
  "SYN-DEMO-0003": "Harborline sent the binder for this sample case.",
  "SYN-DEMO-0004": "No binder request has reached Harborline for this sample case yet.",
});

export const SAMPLE_CASE_REFS = Object.freeze(Object.keys(SAMPLE_NOTES));

export function sampleCaseNote(args) {
  const ref = args?.case_ref;
  if (typeof ref !== "string" || !Object.hasOwn(SAMPLE_NOTES, ref)) {
    return { ok: false, reason: "Unknown sample case reference." };
  }
  return { ok: true, case_ref: ref, simulated: true, statement: SAMPLE_NOTES[ref] };
}
