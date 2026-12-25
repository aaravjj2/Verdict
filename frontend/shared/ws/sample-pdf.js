/* Synthetic disclosure PDFs for Verify, made in the browser for the case reference in use: the server
 * refuses a document written for another case, so one fixed sample file could not serve every case.
 * The text format is the one tools/make_disclosure_pdf.py writes; the server's parser is the judge. */

const FEES = [
  ["origination_fee", "Origination fee", "A", 350000, "ZERO", "NOT_SHOPPABLE", true],
  ["underwriting_fee", "Underwriting fee", "A", 115068, "ZERO", "NOT_SHOPPABLE", true],
  ["processing_fee", "Processing fee", "A", 49500, "ZERO", "NOT_SHOPPABLE", true],
  ["appraisal_fee", "Appraisal fee", "B", 65000, "ZERO", "NOT_SHOPPABLE", false],
  ["recording_fee", "Recording fees", "E", 20000, "TEN_PERCENT", "NOT_SHOPPABLE", false],
  ["title_lenders_policy", "Title - lender's title policy", "C", 150000, "TEN_PERCENT", "SHOPPED_FROM_LIST", false],
  ["title_settlement_fee", "Title - settlement agent fee", "C", 90000, "TEN_PERCENT", "SHOPPED_FROM_LIST", false],
  ["homeowners_insurance_premium", "Homeowner's insurance premium (12 mo)", "F", 150000, "UNLIMITED", "BORROWER_SELECTED", false],
];
const HEADER = {
  loan_estimate: "VERDICT SYNTHETIC LOAN ESTIMATE 1",
  closing_disclosure: "VERDICT SYNTHETIC CLOSING DISCLOSURE 1",
};
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

/* The estimate never lists the processing fee. The first closing disclosure adds it and raises two title
 * fees; the revised one takes the new fee off and puts those two back. */
export function sampleLines(kind, revision, reference) {
  const raised = kind === "closing_disclosure" && revision === 1;
  const change = raised ? { title_lenders_policy: 20000, title_settlement_fee: 18000 } : {};
  return [
    HEADER[kind], `Loan reference: ${reference}`, `Revision: ${revision}`,
    `Issued on: ${day(kind === "loan_estimate" ? -30 + revision : -4 + revision)}`,
    "APR (%): 7.1163", "Finance charge (cents): 56268628", "Amount financed (cents): 39534932",
    ...FEES.filter(([key]) => key !== "processing_fee" || raised)
      .map(([key, label, section, amount, tolerance, choice, charge]) =>
        `Fee: ${[key, label, section, amount + (change[key] || 0), tolerance, "BORROWER", choice, charge].join(" | ")}`),
  ];
}

export function samplePdf(kind, revision, reference) {
  const text = sampleLines(kind, revision, reference).map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n");
  const stream = `BT /F1 9 Tf 18 TL 32 564 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const at = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new File([pdf], `sample-${kind.replace("_", "-")}-r${revision}.pdf`, { type: "application/pdf" });
}
