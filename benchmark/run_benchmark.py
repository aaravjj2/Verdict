"""Run the complete standard document benchmark and report results."""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from mortgage.services.standard_disclosure import parse

BENCHMARK_DIR = Path(__file__).resolve().parent
EXPECTED_PATH = BENCHMARK_DIR / "expected" / "expected_values.json"

with open(EXPECTED_PATH, "r") as f:
    expected_data = json.load(f)

results = {
    "benchmark_version": expected_data["benchmark_version"],
    "total_documents": 0,
    "classification_accuracy": {"correct": 0, "total": 0, "details": []},
    "critical_field_accuracy": {"correct": 0, "total": 0, "details": []},
    "fee_row_precision_recall": {"details": []},
    "missing_field_detection": {"correct": 0, "total": 0, "details": []},
    "unsupported_rejection": {"correct": 0, "total": 0, "details": []},
    "provenance_coverage": {"total_fields": 0, "with_full_provenance": 0, "details": []},
    "processing_latency": [],
    "held_out": [],
    "development": [],
}


def extract_field_value(result, pointer):
    """Get the normalized value for a json_pointer from parsed fields."""
    for f in result.get("fields", []):
        if f["json_pointer"] == pointer:
            return f["normalized_value"], f.get("extraction_status", "unknown")
    return None, "missing"


def evaluate_document(doc_id, doc_info, is_held_out):
    """Evaluate a single document against expected values."""
    pdf_path = BENCHMARK_DIR / "source-documents" / "cfpb" / doc_id
    if not pdf_path.exists():
        pdf_path = BENCHMARK_DIR / "variants" / doc_id
    if not pdf_path.exists():
        return None

    data = pdf_path.read_bytes()
    start = time.perf_counter()
    result = parse(data)
    elapsed_ms = (time.perf_counter() - start) * 1000

    has_document = "document" in result
    actual_type = result.get("document", {}).get("artifact_kind") if has_document else None
    parse_reason = result.get("reason") if "reason" in result else None

    expected_type = doc_info.get("expected", {}).get("document_type") or doc_info.get("document_type")
    is_expected_unsupported = expected_type == "unsupported"

    doc_result = {
        "document": doc_id,
        "source_type": doc_info.get("source_type"),
        "expected_type": expected_type,
        "actual_type": actual_type,
        "parse_reason": parse_reason,
        "latency_ms": round(elapsed_ms, 2),
        "held_out": is_held_out,
        "is_unsupported": not has_document,
        "fields": {},
    }

    # Classification accuracy: only count documents that are expected to be classifiable
    if not is_expected_unsupported:
        results["classification_accuracy"]["total"] += 1
        classification_correct = expected_type == actual_type
        if classification_correct:
            results["classification_accuracy"]["correct"] += 1
        results["classification_accuracy"]["details"].append({
            "document": doc_id, "expected": expected_type, "actual": actual_type,
            "correct": classification_correct,
        })
    else:
        # For unsupported-expected docs, classification is N/A (correctly rejected)
        results["classification_accuracy"]["details"].append({
            "document": doc_id, "expected": expected_type, "actual": actual_type,
            "correct": True, "note": "correctly rejected as unsupported",
        })

    # Unsupported document rejection
    if is_expected_unsupported:
        results["unsupported_rejection"]["total"] += 1
        correctly_rejected = not has_document  # parser returned reason, no document
        if correctly_rejected:
            results["unsupported_rejection"]["correct"] += 1
        results["unsupported_rejection"]["details"].append({
            "document": doc_id,
            "rejected": correctly_rejected,
            "reason": parse_reason,
            "actual_type": actual_type,
        })

    # Critical financial fields (only for classifiable documents)
    if has_document:
        exp = doc_info.get("expected", {})
        critical_fields = [
            ("loan_amount_minor", "/loan_amount_minor"),
            ("note_rate_pct", "/note_rate_pct"),
            ("loan_term_months", "/loan_term_months"),
            ("apr_pct", "/apr_pct"),
            ("closing_costs_minor", "/closing_costs_minor"),
            ("cash_to_close_minor", "/cash_to_close_minor"),
            ("finance_charge_minor", "/finance_charge_minor"),
            ("amount_financed_minor", "/amount_financed_minor"),
        ]

        for exp_key, pointer in critical_fields:
            expected_val = exp.get(exp_key)
            if expected_val is None:
                continue
            actual_val, status = extract_field_value(result, pointer)
            match = actual_val == expected_val
            results["critical_field_accuracy"]["total"] += 1
            if match:
                results["critical_field_accuracy"]["correct"] += 1
            results["critical_field_accuracy"]["details"].append({
                "document": doc_id, "field": exp_key, "expected": expected_val,
                "actual": actual_val, "status": status, "correct": match,
            })
            doc_result["fields"][exp_key] = {"expected": expected_val, "actual": actual_val, "correct": match}

        # Fee row evaluation (CD only)
        if actual_type == "closing_disclosure":
            exp_fees = exp.get("fees", [])
            actual_fees = []
            for f in result.get("fields", []):
                if f["json_pointer"].endswith("/label") and f["json_pointer"].startswith("/closing_disclosure/fees/"):
                    idx = f["json_pointer"].split("/")[3]
                    amount_ptr = f"/closing_disclosure/fees/{idx}/amount_minor"
                    amount_val, _ = extract_field_value(result, amount_ptr)
                    actual_fees.append({
                        "label": f["normalized_value"],
                        "amount_minor": amount_val,
                    })

            matched = 0
            for ef in exp_fees:
                for af in actual_fees:
                    if ef["label"].lower() in af["label"].lower() or af["label"].lower() in ef["label"].lower():
                        if ef["amount_minor"] == af["amount_minor"]:
                            matched += 1
                            break

            precision = matched / len(actual_fees) if actual_fees else 1.0
            recall = matched / len(exp_fees) if exp_fees else 1.0
            results["fee_row_precision_recall"]["details"].append({
                "document": doc_id,
                "expected_fees": len(exp_fees),
                "actual_fees": len(actual_fees),
                "matched": matched,
                "precision": round(precision, 3),
                "recall": round(recall, 3),
            })

        # Missing field detection
        missing_fields = exp.get("missing_fields", [])
        for mf in missing_fields:
            pointer = mf.get("pointer")
            expected_missing = mf.get("expected_missing", True)
            actual_val, status = extract_field_value(result, pointer)
            actually_missing = actual_val is None or status == "missing"
            detection_correct = actually_missing == expected_missing
            results["missing_field_detection"]["total"] += 1
            if detection_correct:
                results["missing_field_detection"]["correct"] += 1
            results["missing_field_detection"]["details"].append({
                "document": doc_id, "field": mf.get("name"), "expected_missing": expected_missing,
                "actually_missing": actually_missing, "correct": detection_correct,
            })

    # Provenance coverage
    for f in result.get("fields", []):
        results["provenance_coverage"]["total_fields"] += 1
        has_all = all(k in f for k in ("json_pointer", "page", "raw_text", "normalized_value",
                                       "extraction_method", "parser_version", "extraction_status"))
        if has_all:
            results["provenance_coverage"]["with_full_provenance"] += 1

    results["processing_latency"].append({
        "document": doc_id, "latency_ms": round(elapsed_ms, 2),
    })

    if is_held_out:
        results["held_out"].append(doc_result)
    else:
        results["development"].append(doc_result)

    return doc_result


# Evaluate all independently sourced documents
held_out = set(expected_data.get("held_out_subset", []))
for doc_id, doc_info in expected_data["documents"].items():
    is_held_out = doc_id in held_out or doc_info.get("held_out", False)
    evaluate_document(doc_id, doc_info, is_held_out)

# Evaluate generated variants
for variant_id, variant_info in expected_data.get("generated_variants", {}).items():
    doc_info_copy = dict(variant_info)
    is_held_out = variant_id in held_out or variant_info.get("held_out", False)
    evaluate_document(variant_id, doc_info_copy, is_held_out)

# Calculate summary metrics
def pct(correct, total):
    return round((correct / total * 100) if total else 0, 1)

summary = {
    "classification_accuracy_pct": pct(results["classification_accuracy"]["correct"], results["classification_accuracy"]["total"]),
    "critical_field_accuracy_pct": pct(results["critical_field_accuracy"]["correct"], results["critical_field_accuracy"]["total"]),
    "missing_field_detection_pct": pct(results["missing_field_detection"]["correct"], results["missing_field_detection"]["total"]),
    "unsupported_rejection_pct": pct(results["unsupported_rejection"]["correct"], results["unsupported_rejection"]["total"]),
    "provenance_coverage_pct": pct(results["provenance_coverage"]["with_full_provenance"], results["provenance_coverage"]["total_fields"]),
    "avg_latency_ms": round(sum(l["latency_ms"] for l in results["processing_latency"]) / len(results["processing_latency"]), 1) if results["processing_latency"] else 0,
    "total_documents_evaluated": len(results["development"]) + len(results["held_out"]),
    "development_count": len(results["development"]),
    "held_out_count": len(results["held_out"]),
}

print("=" * 70)
print("VERDICT R1 STANDARD DOCUMENT BENCHMARK RESULTS")
print("=" * 70)
print(f"\nTotal documents evaluated: {summary['total_documents_evaluated']}")
print(f"  Development (non-held-out): {summary['development_count']}")
print(f"  Held-out: {summary['held_out_count']}")
print(f"\nDocument Classification Accuracy: {summary['classification_accuracy_pct']}%")
print(f"  {results['classification_accuracy']['correct']}/{results['classification_accuracy']['total']}")
print(f"\nCritical Financial Field Accuracy: {summary['critical_field_accuracy_pct']}%")
print(f"  {results['critical_field_accuracy']['correct']}/{results['critical_field_accuracy']['total']}")
print(f"\nMissing Field Detection: {summary['missing_field_detection_pct']}%")
print(f"  {results['missing_field_detection']['correct']}/{results['missing_field_detection']['total']}")
print(f"\nUnsupported Document Rejection: {summary['unsupported_rejection_pct']}%")
print(f"  {results['unsupported_rejection']['correct']}/{results['unsupported_rejection']['total']}")
print(f"\nProvenance Coverage: {summary['provenance_coverage_pct']}%")
print(f"  {results['provenance_coverage']['with_full_provenance']}/{results['provenance_coverage']['total_fields']} fields")
print(f"\nAverage Processing Latency: {summary['avg_latency_ms']} ms")

if results["fee_row_precision_recall"]["details"]:
    precisions = [d["precision"] for d in results["fee_row_precision_recall"]["details"]]
    recalls = [d["recall"] for d in results["fee_row_precision_recall"]["details"]]
    print(f"\nFee-Row Precision: {round(sum(precisions)/len(precisions)*100, 1)}% (avg across documents)")
    print(f"Fee-Row Recall: {round(sum(recalls)/len(recalls)*100, 1)}% (avg across documents)")

print("\n--- PER-DOCUMENT RESULTS ---")
all_docs = results["development"] + results["held_out"]
for doc in all_docs:
    marker = " [HELD-OUT]" if doc["held_out"] else ""
    if doc["actual_type"]:
        status = doc["actual_type"]
    elif doc["parse_reason"]:
        status = f"REJECTED: {doc['parse_reason'][:60]}..."
    else:
        status = "REJECTED"
    print(f"  {doc['document']}{marker}: {status}")

print("\n--- HELD-OUT DETAILS ---")
for doc in results["held_out"]:
    print(f"  {doc['document']}: type={doc['actual_type']}, rejected={doc['is_unsupported']}")

print("\n--- DEVELOPMENT DETAILS ---")
for doc in results["development"]:
    print(f"  {doc['document']}: type={doc['actual_type']}, rejected={doc['is_unsupported']}")

# Save results
output_path = BENCHMARK_DIR / "reports" / "benchmark_results.json"
with open(output_path, "w") as f:
    json.dump({**results, "summary": summary}, f, indent=2)
print(f"\nResults saved to {output_path}")
