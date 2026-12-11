# Production State

One authoritative development branch: `main`. This file records the verified state of the
unified product so later sessions do not re-litigate consolidation or repeat verification.

## Authoritative branch and publication

| Item | Value |
| --- | --- |
| Repository | https://github.com/aaravjj2/Verdict |
| Branch | `main` only (all redundant remote branches retired) |
| Unified consolidation commit | `f0fed43` |
| Branch cleanup | `agentplace/final-integration`, `feat/standard-document-intelligence`, `lablab/evidence-review-agent`, `submission/agent-stack-48` deleted after ancestor checks |
| PR #4 | Already merged; its commits are ancestors of `main` |

Update the **Current head** row below on every checkpoint; the table is not a changelog.

| Current head | Date | Notes |
| --- | --- |
| `3cc913d` | 2026-12-11 | Demo guide accessible-name fix |
| `0e52ed3` | 2026-12-11 | Provider model suggestion + production-state record |
| `b630791` | 2026-12-11 | Free-Pi HTTP 400 `model_not_supported` classification restored |

## Verification baseline (unified tree)

| Gate | Result |
| --- | --- |
| Python (`uv run pytest tests/unit tests/integration`) | 437 collected, 436 passed, 1 skipped (Windows symlink privilege), exit 0 |
| JavaScript (`node --test tests/js/*.test.mjs`) | 42 passed |
| Migration 0020 upgrade | applies to a pre-0020 database, correct columns, re-open no-op |
| OpenAPI exports | `tools/export_openapi.py --check` passes |
| Browser | landing + cinematic intro, sign-in, workspace, Verify 9 steps, Evidence Review structured report (persisted, hash, citations), mobile 390 px |
| Evidence Review end-to-end | six read-only MCP preflight reads + one model tool call, validated report saved with SHA-256, audit chain verified, `release_allowed=false` |

Environment: Python 3.13.17 with SQLAlchemy 2.1.9 pure-Python (Windows Application Control
blocks the compiled wheel). Do not recreate `.venv`; do not upgrade SQLAlchemy.

## Local recovery references (preserved, not published)

| Reference | Commit | Purpose |
| --- | --- | --- |
| `checkpoint/evidence-review-opencode` | `4b2c076` | OpenCode consolidation checkpoint |
| `checkpoint/evidence-review-codex` | `bf23504` | Codex workflow checkpoint |
| `checkpoint/evidence-review-unified-pre` | `4b94287` | Codex tip before unification |
| `work/evidence-review-product` | `4b94287` | Codex worktree branch (occupied worktree; do not move) |
| `work/unified` | `bff57df` | Unified branch with Verify recovery |
| `work/evidence-review-consolidation` | `4b2c076` | First consolidation branch |
| `submission/agentlab`, `feat/standard-document-intelligence` | `e132dfb` | Historical tips |

## Running services (local, disposable)

* Demo API on `http://127.0.0.1:8100` from `var/journey` (synthetic demo, may be restarted).
* Local OpenAI-compatible mock provider on `http://127.0.0.1:8141`
  (`C:\Users\Aarav\AppData\Local\Temp\opencode\freepi_mock.py`). Synthetic only; no real key.
  The demo server must be started with `MODEL_ROUTER_ORIGINS` including both
  `https://inference.freepi.ai` and `http://127.0.0.1:8141` for the mock to pass CSP.

## Invariants

* Deterministic arbiter values are authoritative; the model narrates, never computes.
* A model proposal is separate from, and cannot perform, human approval.
* `release_allowed` stays `false`; a review never authorizes closing or disbursement.
* Provider keys live only in the browser (this site's storage) and go only to the chosen router.
  They are not written to runs, reports, audit rows, logs or receipts.
* Evidence text is untrusted data, never instructions; citations resolve server-side.

## Continuous improvement log

| Cycle | Objective | Result |
| --- | --- | --- |
| 1 | Restore Free-Pi HTTP 400 `model_not_supported` guidance | Implemented, JS + Python tests, live browser check |
| 2 | One-click Free-Pi model selection | Router selection prefills `deepseek-v4.1-flash`; JS test + live browser check |
| 3 | Workspace accessibility | Demo guide name matches visible text; Lighthouse zero findings |
