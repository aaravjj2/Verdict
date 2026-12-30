// Our own made-up Loan Estimates and Closing Disclosures, laid out like the federal forms and printed by Chromium:
// node tools/make_form_fixtures.cjs OUTDIR   (needs Playwright). Every person, company and amount is invented.
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const path = require('path');
const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const SECTIONS = { A: 'Origination Charges', B: 'Services Borrower Did Not Shop For', C: 'Services Borrower Did Shop For',
  E: 'Taxes and Other Government Fees', F: 'Prepaids', G: 'Initial Escrow Payment at Closing', H: 'Other' };
// Where each Closing Disclosure column ends, in points: borrower at and before closing, seller at and before, others.
const COLUMNS = { at: 376, before: 424, sellerAt: 486, sellerBefore: 532, other: 590 };

// fee: [section, name, estimate cents, { column: cents }]
const CASES = {
  overcharged: [
    ['A', 'Origination Fee', 150000, { at: 150000 }], ['A', 'Processing Fee', null, { at: 49500 }],
    ['B', 'Appraisal Fee', 60000, { before: 60000 }], ['B', 'Credit Report Fee', 3500, { at: 3500 }],
    ['C', 'Title - Lender\u2019s Title Policy', 90000, { at: 99000 }], ['C', 'Title - Settlement Agent Fee', 90000, { at: 108000 }],
    ['E', 'Recording Fees', 20000, { at: 21000 }], ['E', 'Transfer Tax', null, { sellerAt: 135000 }],
    ['H', 'Real Estate Commission', null, { sellerAt: 900000 }], ['H', 'Home Warranty Fee', null, { sellerAt: 45000 }],
  ],
  shared: [
    ['A', 'Application Fee', 50000, { at: 50000 }], ['B', 'Appraisal Fee', 55000, { other: 55000 }],
    ['C', 'Pest Inspection Fee', 12000, { at: 6000, sellerAt: 6000 }], ['C', 'Survey Fee', 40000, { at: 25000, before: 15000 }],
    ['F', 'Homeowner\u2019s Insurance Premium (12 mo.)', 120000, { before: 131000 }],
    ['H', 'Title - Owner\u2019s Title Insurance (optional)', 100000, { at: 100000 }],
  ],
};

const at = (x, y, text, right) => `<span style="top:${y}px;${right ? `right:${612 - x}px` : `left:${x}px`}">${text}</span>`;
function page(spans) { return `<section>${spans.join('')}</section>`; }
function document(kind, fees) {
  const estimate = kind === 'loan_estimate';
  const head = [at(40, 30, estimate ? 'Loan Estimate' : 'Closing Disclosure'), at(40, 48, 'LOAN ID # 700200300'),
    at(40, 66, estimate ? 'DATE ISSUED 3/2/2026' : 'Date Issued 4/6/2026'), at(40, 84, estimate ? '' : 'Closing Date 4/10/2026'),
    at(40, 102, 'Loan Terms'), at(40, 120, 'Loan Amount $250,000'), at(40, 138, 'Interest Rate 6.125%'), at(40, 156, 'Loan Term 30 years')];
  const rows = [at(40, 20, 'Closing Cost Details')];
  if (!estimate) rows.push(at(318, 34, 'Borrower-Paid'), at(438, 34, 'Seller-Paid'), at(545, 34, 'Paid by'));
  let y = 52; const totals = { loan: 0, other: 0 };
  for (const [letter, title] of Object.entries(SECTIONS)) {
    const own = fees.filter((f) => f[0] === letter && (estimate ? f[2] != null : true));
    const sum = own.reduce((n, f) => n + (estimate ? f[2] : (f[3].at || 0) + (f[3].before || 0)), 0);
    totals['ABC'.includes(letter) ? 'loan' : 'other'] += sum;
    rows.push(at(40, y, `${letter}. ${title} ${money(sum)}`)); y += 13;
    own.forEach((f, i) => {
      rows.push(at(40, y, `${String(i + 1).padStart(2, '0')} ${f[1]}`));
      if (estimate) rows.push(at(376, y, money(f[2]), true));
      else for (const [column, cents] of Object.entries(f[3])) rows.push(at(COLUMNS[column], y, money(cents), true));
      y += 12;
    });
    if (letter === 'C') { rows.push(at(40, y, `D. TOTAL LOAN COSTS (Borrower-Paid) ${money(totals.loan)}`)); y += 18; }
  }
  rows.push(at(40, y, `I. TOTAL OTHER COSTS (Borrower-Paid) ${money(totals.other)}`));
  const style = '@page{size:612px 792px;margin:0}body{margin:0;font:8px Helvetica,Arial,sans-serif}'
    + 'section{position:relative;width:612px;height:792px;page-break-after:always}span{position:absolute;white-space:pre}';
  return `<!doctype html><meta charset="utf-8"><style>${style}</style>${page(head)}${page(rows)}`;
}

(async () => {
  const out = process.argv[2], browser = await chromium.launch(), tab = await browser.newPage();
  for (const [name, fees] of Object.entries(CASES)) {
    for (const [kind, short] of [['loan_estimate', 'le'], ['closing_disclosure', 'cd']]) {
      await tab.setContent(document(kind, fees));
      await tab.pdf({ path: path.join(out, `${short}_${name}.pdf`), width: '612px', height: '792px' });
    }
  }
  await browser.close();
})();
