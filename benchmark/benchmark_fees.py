"""Standard document benchmark with ground-truth fee extraction evaluation.

This benchmark extracts fees from CFPB PDFs using the standard disclosure parser
and compares against manually established ground-truth values.

Ground truth sources:
- CFPB H-25(B) Closing Disclosure Fixed Rate Sample (cd_fixed_rate_sample.pdf)
- CFPB H-24(B) Loan Estimate Fixed Rate Sample (le_fixed_rate_sample.pdf)
"""

import sys, json, re
sys.path.insert(0, 'src')
from mortgage.services.standard_disclosure import parse

# Ground truth fees extracted manually from CFPB public samples
# Source: https://www.consumerfinance.gov/compliance/compliance-resources/mortgage-resources/tila-respa-integrated-disclosures/forms-samples/

CD_FIXED_RATE_FEES = [
    # Section A: Origination Charges
    {"section": "A", "label": "0.25% of Loan Amount (Points)", "amount_minor": 40500},
    {"section": "A", "label": "Application Fee", "amount_minor": 30000},
    {"section": "A", "label": "Underwriting Fee", "amount_minor": 109700},
    # Section B: Services Borrower Did Not Shop For
    {"section": "B", "label": "Appraisal Fee", "amount_minor": 40500, "provider": "John Smith Appraisers Inc."},
    {"section": "B", "label": "Credit Report Fee", "amount_minor": 2980, "provider": "Information Inc."},
    {"section": "B", "label": "Flood Determination Fee", "amount_minor": 2000, "provider": "Info Co."},
    {"section": "B", "label": "Flood Monitoring Fee", "amount_minor": 3175, "provider": "Info Co."},
    {"section": "B", "label": "Tax Monitoring Fee", "amount_minor": 7500, "provider": "Info Co."},
    {"section": "B", "label": "Tax Status Research Fee", "amount_minor": 8000, "provider": "Info Co."},
    # Section C: Services Borrower Did Shop For
    {"section": "C", "label": "Pest Inspection Fee", "amount_minor": 12050, "provider": "Pests Co."},
    {"section": "C", "label": "Survey Fee", "amount_minor": 8500, "provider": "Surveys Co."},
    {"section": "C", "label": "Title Insurance Binder", "amount_minor": 65000, "provider": "Epsilon Title Co."},
    {"section": "C", "label": "Title Lender's Title Insurance", "amount_minor": 50000, "provider": "Epsilon Title Co."},
    {"section": "C", "label": "Title Settlement Agent Fee", "amount_minor": 50000, "provider": "Epsilon Title Co."},
    {"section": "C", "label": "Title Title Search", "amount_minor": 80000, "provider": "Epsilon Title Co."},
    # Section E: Taxes and Other Government Fees
    {"section": "E", "label": "Recording Fees", "amount_minor": 8500},
    {"section": "E", "label": "Transfer Tax", "amount_minor": 95000},
    # Section F: Prepaids
    {"section": "F", "label": "Homeowner's Insurance Premium (12 mo.)", "amount_minor": 120996, "provider": "Insurance Co."},
    {"section": "F", "label": "Prepaid Interest", "amount_minor": 27904},
    {"section": "F", "label": "Property Taxes", "amount_minor": 63180},
    # Section G: Initial Escrow Payment
    {"section": "G", "label": "Homeowner's Insurance", "amount_minor": 20166},
    {"section": "G", "label": "Property Taxes", "amount_minor": 21060},
    # Section H: Other
    {"section": "H", "label": "HOA Capital Contribution", "amount_minor": 50000, "provider": "HOA Acre Inc."},
    {"section": "H", "label": "HOA Processing Fee", "amount_minor": 15000, "provider": "HOA Acre Inc."},
    {"section": "H", "label": "Home Inspection Fee", "amount_minor": 75000, "provider": "Engineers Inc."},
    {"section": "H", "label": "Home Warranty Fee", "amount_minor": 45000, "provider": "XYZ Warranty Inc."},
    {"section": "H", "label": "Real Estate Commission", "amount_minor": 570000, "provider": "Alpha Real Estate Broker"},
    {"section": "H", "label": "Real Estate Commission", "amount_minor": 570000, "provider": "Omega Real Estate Broker"},
    {"section": "H", "label": "Title Owner's Title Insurance (optional)", "amount_minor": 100000, "provider": "Epsilon Title Co."},
]

LE_FIXED_RATE_FEES = [
    # Section A: Origination Charges
    {"section": "A", "label": "0.25% of Loan Amount (Points)", "amount_minor": 40500},
    {"section": "A", "label": "Application Fee", "amount_minor": 30000},
    {"section": "A", "label": "Underwriting Fee", "amount_minor": 109700},
    # Section B: Services You Cannot Shop For
    {"section": "B", "label": "Appraisal Fee", "amount_minor": 40500},
    {"section": "B", "label": "Credit Report Fee", "amount_minor": 3000},
    {"section": "B", "label": "Flood Determination Fee", "amount_minor": 2000},
    {"section": "B", "label": "Flood Monitoring Fee", "amount_minor": 3200},
    {"section": "B", "label": "Tax Monitoring Fee", "amount_minor": 7500},
    {"section": "B", "label": "Tax Status Research Fee", "amount_minor": 11000},
    # Section C: Services You Can Shop For
    {"section": "C", "label": "Pest Inspection Fee", "amount_minor": 13500},
    {"section": "C", "label": "Survey Fee", "amount_minor": 6500},
    {"section": "C", "label": "Title Insurance Binder", "amount_minor": 70000},
    {"section": "C", "label": "Title Lender's Title Policy", "amount_minor": 53500},
    {"section": "C", "label": "Title Settlement Agent Fee", "amount_minor": 50200},
    {"section": "C", "label": "Title Title Search", "amount_minor": 126100},
    # Section E: Taxes and Other Government Fees
    {"section": "E", "label": "Recording Fees and Other Taxes", "amount_minor": 8500},
    # Section F: Prepaids
    {"section": "F", "label": "Homeowner's Insurance Premium (6 months)", "amount_minor": 60500},
    {"section": "F", "label": "Prepaid Interest", "amount_minor": 26200},
    # Section G: Initial Escrow Payment
    {"section": "G", "label": "Homeowner's Insurance", "amount_minor": 20200},
    {"section": "G", "label": "Property Taxes", "amount_minor": 21100},
    # Section H: Other
    {"section": "H", "label": "Title Owner's Title Policy (optional)", "amount_minor": 101700},
]

def normalize_fee_label(label: str) -> str:
    """Normalize fee label for comparison.

    Strips section letter prefixes, provider names ("to X"), extra whitespace,
    dollar amounts, and percentage spacing so that labels like
    "Appraisal Fee to John Smith Appraisers Inc. $405.00" normalize to
    "appraisal fee".
    """
    label = label.lower()
    # PDF text extraction mangles smart quotes/dashes to U+FFFD; drop them and
    # apostrophes so "Lender�s" compares equal to ground-truth "Lender's".
    label = re.sub(r"[^\x00-\x7f]", "", label)
    label = label.replace("'", "")
    # Remove section letter prefix (e.g., "A. ", "B. ")
    label = re.sub(r"^[a-i]\.\s*", "", label)
    # Remove parenthetical qualifiers ("(12 mo.)", "($17.44 per day ...)")
    # before provider stripping so " to " inside parens doesn't unbalance them
    label = re.sub(r"\(.*?\)", "", label)
    # Remove provider names (everything after " to ")
    label = re.sub(r"\s+to\s+.*$", "", label)
    # Normalize whitespace
    label = " ".join(label.split())
    # Remove space before %
    label = label.replace(" %", "%")
    # Remove dollar amounts (with optional leading dot, e.g. ".25") from label text
    label = re.sub(r"\$?\.?[0-9][0-9,\.]*\s*", " ", label)
    # Remove quantity qualifiers ("per month for 2 mo.")
    label = re.sub(r"\s+per\s+(month|day|year)\b.*$", "", label)
    # Collapse whitespace again after removals
    label = " ".join(label.split())
    return label.strip()

def match_fee(extracted_fee, expected_fees, exclude=None):
    """Match an extracted fee against ground truth.

    ``exclude`` is a set of ``id()``s of expected fees already matched, so two
    identical-label rows (e.g. two Real Estate Commission rows) match two
    distinct expected entries instead of the same one twice.
    """
    extracted_label = normalize_fee_label(extracted_fee.get("label", ""))
    extracted_amount = extracted_fee.get("amount_minor")
    exclude = exclude or set()

    for expected in expected_fees:
        if id(expected) in exclude:
            continue
        expected_label = normalize_fee_label(expected["label"])
        expected_amount = expected["amount_minor"]

        # Match if label is similar and amount matches
        if extracted_label == expected_label and extracted_amount == expected_amount:
            return expected

    return None

def evaluate_fee_extraction(document_path, expected_fees, doc_type):
    """Evaluate fee extraction against ground truth."""
    with open(document_path, 'rb') as f:
        data = f.read()
    
    result = parse(data)
    
    if 'document' not in result:
        return {
            "document": document_path,
            "error": result.get("reason", "unknown"),
            "extracted_fees": [],
            "expected_fees": len(expected_fees),
            "true_positives": 0,
            "false_positives": 0,
            "false_negatives": len(expected_fees),
            "precision": 0.0,
            "recall": 0.0,
            "f1": 0.0,
        }
    
    doc = result["document"]
    extracted_fees = doc.get("fees", [])
    
    true_positives = []
    false_positives = []
    matched_expected = set()
    
    for ef in extracted_fees:
        match = match_fee(ef, expected_fees, matched_expected)
        if match:
            true_positives.append({
                "extracted": ef,
                "matched_expected": match,
            })
            matched_expected.add(id(match))
        else:
            false_positives.append(ef)
    
    false_negatives = [f for i, f in enumerate(expected_fees) if id(f) not in matched_expected]
    
    tp = len(true_positives)
    fp = len(false_positives)
    fn = len(false_negatives)
    
    precision = tp / (tp + fp) if (tp + fp) > 0 else 0.0
    recall = tp / (tp + fn) if (tp + fn) > 0 else 0.0
    f1 = 2 * precision * recall / (precision + recall) if (precision + recall) > 0 else 0.0
    
    return {
        "document": document_path,
        "document_type": doc_type,
        "extracted_fees": extracted_fees,
        "expected_fees": len(expected_fees),
        "extracted_count": len(extracted_fees),
        "true_positives": tp,
        "false_positives": fp,
        "false_negatives": fn,
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "true_positive_details": true_positives,
        "false_positive_details": false_positives,
        "false_negative_details": false_negatives,
    }

if __name__ == "__main__":
    print("=" * 70)
    print("FEE EXTRACTION BENCHMARK")
    print("=" * 70)
    
    cd_result = evaluate_fee_extraction(
        "benchmark/source-documents/cfpb/cd_fixed_rate_sample.pdf",
        CD_FIXED_RATE_FEES,
        "closing_disclosure",
    )
    
    le_result = evaluate_fee_extraction(
        "benchmark/source-documents/cfpb/le_fixed_rate_sample.pdf",
        LE_FIXED_RATE_FEES,
        "loan_estimate",
    )
    
    for result in [cd_result, le_result]:
        print(f"\n--- {result['document']} ({result['document_type']}) ---")
        print(f"  Expected fees: {result['expected_fees']}")
        print(f"  Extracted fees: {result['extracted_count']}")
        print(f"  True positives: {result['true_positives']}")
        print(f"  False positives: {result['false_positives']}")
        print(f"  False negatives: {result['false_negatives']}")
        print(f"  Precision: {result['precision']:.2%}")
        print(f"  Recall: {result['recall']:.2%}")
        print(f"  F1: {result['f1']:.2%}")
        
        if result['false_positives']:
            print(f"\n  False positives:")
            for fp in result['false_positive_details']:
                print(f"    - {fp.get('label', 'unknown')}: {fp.get('amount_minor')}")
        
        if result['false_negatives']:
            print(f"\n  False negatives:")
            for fn in result['false_negative_details']:
                print(f"    - {fn.get('label', 'unknown')}: {fn.get('amount_minor')}")

    report = {
        "benchmark": "fee_extraction",
        "generated_at": __import__("datetime").datetime.now().isoformat(),
        "documents": [cd_result, le_result],
        "totals": {
            "expected": cd_result["expected_fees"] + le_result["expected_fees"],
            "true_positives": cd_result["true_positives"] + le_result["true_positives"],
            "false_positives": cd_result["false_positives"] + le_result["false_positives"],
            "false_negatives": cd_result["false_negatives"] + le_result["false_negatives"],
        },
    }
    report_path = "benchmark/reports/benchmark_results.json"
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(f"\nReport written to {report_path}")
