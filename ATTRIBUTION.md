# Provenance and attribution

The final integration review made small release-only repairs to navigation, live refresh isolation,
and financial state presentation. See [the R18 handoff](docs/production/RELEASE-FRONTEND-HANDOFF.md).

## Where each part came from

| Part | Source | Notes |
| --- | --- | --- |
| Backend, schema, tests, fixtures, deployment files | `Verdict-consolidated` (accepted 360-test candidate) | Round 24 accepted refinement plus the seven backend files, migration `0016` and three test modules from the integrated line. See `docs/CONSOLIDATION-REPORT.md` for the file-by-file record and `docs/BACKEND-HANDOFF-ROUNDS21-24.md` for the preceding rounds. |
| Product frontend (`index.html`, `app.html`, `signin.html`, `landing.*`, `auth.js`, `config.js`, `*.css`, `lib/`, `shared/ws/`, `fonts/`, `media/`) | `Verdict/frontend/lab/r18` | Freebuff's R18 workspace build, copied as-is at its last edit (2026-12-05). Only one change was applied in this tree: the landing page's archive band was reduced to the original production card, the sign-in page's link to an experimental variant was removed, and the import paths were left as the build authored them. No screen was redesigned here. |
| Introduction dossier (`frontend/dossier/`) | `Verdict/frontend/dossier` | The original production dossier page, self-contained, with its own assets and vendored libraries. Its two links to `/workspace/` now point to `/signin.html`, so the testing fixture is not reachable from product navigation. |
| Introduction film (`frontend/media/film/`) | The R18 build | `desktop.mp4`, `mobile.mp4` and their settled poster frames. |
| Reference workspace (`frontend/workspace/`) | `Verdict-consolidated` (its own fixture) | Used by acceptance drivers and tests. No product screen links to it. |
| Public agent page (`frontend/agent/`), partner sites (`peers/`), interop test caller (`interop/`), 3D introduction (`frontend/intro3d/`) | Added to this repository after the release | They include the third-party components listed below. |
| `tools/serve.py`, `tools/verify_release.py`, `.env.example`, this file and the other release documents | Written for this release | `tools/serve.py` is the single documented launch path. |

## What was removed, and what remains

The design experiments that used to sit beside the product (`creative/`, `frontend/lab`, `frontend/v3`, `frontend/v3-hd`,
`frontend/evidence`, most of `frontend/artwork-v4`) and the Blender and capture tools that made them were removed on
2026-12-25. No product page used them. They remain in the Git history up to commit `6e307c8`.

Still in `frontend/`:

* the two earlier visual studies (`intaglio.html`, `raking-light.html`, `study.*`) with their Blender file and script in
  `artwork/` and their rendered images in `assets/`;
* the dossier page with its film in `dossier/assets/film/`;
* `/v3-performance/`, kept by decision D20 (`docs/production/DECISIONS.md`), with its media and measurement records;
* the fonts in `artwork-v4/fonts/`, because `/workspace/` uses them.

## Third-party components

| Component | Licence | Where |
| --- | --- | --- |
| Cognizant agent browser runtime: the `runtime/` of the `agentify-website` skill in [agentic-web](https://github.com/cognizant-ai-labs/agentic-web), itself an edited copy of the [nsdeploy](https://github.com/cognizant-ai-lab/nsdeploy) runtime. Copied unchanged from agentic-web commit `b33d11b` (public agent and partner sites) and `1bf8022` (workspace and interop caller) | Apache 2.0 (`LICENSE.txt` in each copy) | `frontend/agent/runtime/`, `frontend/workspace/runtime/`, `peers/hazard_insurance/runtime/`, `peers/title_escrow/runtime/`, `interop/reference_caller/runtime/` |
| Action bridge page and network files written by the same skill's build script | Apache 2.0 (same source) | `bridge/action-bridge.html` in `frontend/agent/`, `frontend/workspace/` and both `peers/` sites |
| Libraries built into the runtime's `generated/agent-runner.bundle.js`, among them LangChain, Zod and js-sha256 | MIT. The bundle carries a notice for js-sha256; the runtime copies hold no separate licence files for the others | each `runtime/generated/` folder |
| three.js r170 | MIT | `frontend/intro3d/vendor/` (`LICENSE-three`) |
| three.js r185 | MIT | `frontend/dossier/vendor/three/` (with `LICENSE`) |
| Lenis | MIT | `frontend/dossier/vendor/lenis/` (with `LICENSE`) |
| fflate | MIT | `frontend/dossier/vendor/three/examples/jsm/libs/` (licence file alongside) |
| Gentilis (trimmed, from the three.js examples) | SIL Open Font License 1.1 | `frontend/intro3d/fonts/gentilis_*.typeface.json` |
| IBM Plex Mono figures converted to outlines | SIL Open Font License 1.1 | `frontend/intro3d/fonts/figures_mono.typeface.json` |
| Inter, IBM Plex Mono, Cormorant Garamond | SIL Open Font License 1.1 | `frontend/fonts/`, `frontend/dossier/fonts/` |
| Host Grotesk, Instrument Serif, Inter, JetBrains Mono, Plus Jakarta Sans | SIL Open Font License 1.1 | `frontend/artwork-v4/fonts/` |
| Poly Haven `studio_small_09` HDRI | CC0 1.0 | `frontend/dossier/assets/hdri/` (`SOURCE.json`) |

Font licence texts are in `OFL-LICENSES.txt` or `OFL-*.txt` beside the fonts, and for the 3D lettering in
`frontend/intro3d/fonts/LICENSES.txt`. The vendored libraries keep their own licence files. Python dependencies and
their versions are pinned in `pyproject.toml` and `uv.lock` (FastAPI, Uvicorn, Pydantic, SQLAlchemy, pypdf, tzdata,
MCP; optional: psycopg, boto3; development: pytest, httpx, hypothesis).

## Media

The introduction film and its posters were produced for this project; no stock footage is included. Where the other
images in `frontend/` came from is recorded, where known, in [frontend/PROVENANCE.md](frontend/PROVENANCE.md) and
[frontend/dossier/BUILD-NOTES.md](frontend/dossier/BUILD-NOTES.md).

## No secrets, no borrower data

The tree contains no credentials, no keys, no session tokens and no real borrower information. Every
loan, person, document and amount is synthetic (`SYN-…` references, `fixtures/synthetic/`). Some older records
under `evidence/` still name a local home folder.
