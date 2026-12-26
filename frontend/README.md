# Mortgage / competing visual studies

Independent Stage A–D creative studies for a **governed post-application mortgage closing coordination and compliance arbiter**. The figures are synthetic demonstration data. These pages neither process real mortgage transactions nor certify a regulatory implementation.

Open [Intaglio Guilloché](intaglio.html) or [Raking Light](raking-light.html) through a local HTTP server. Each page contains a playable opening, a landing hero, and a closing-exception workspace. Replay, skip, provenance drawer, and the synthetic human-review request are functional. The request does not send data or release a file.

## Scenario and boundaries

| Finding | Synthetic value |
| --- | ---: |
| Box A zero-tolerance breach | $495.00 |
| 10% bucket excess | $120.00 |
| Total lender cure held | $615.00 |
| Separate finance charge understatement | $495.00 |
| Release | HELD pending explicit human approval |

The older title-fee correction `$1,261.00 → $800.00` remains a **separate regression fixture** in the workspace provenance drawer. It is not added to this scenario's cure.

## Reproduce

From this `frontend/` folder, with Blender and Python installed:

```powershell
blender --background --factory-startup --python artwork\render_document.py
python -m http.server 8765
```

In another terminal:

```powershell
python artwork\browser_acceptance.py
```

The Blender script produced `assets/document-{initial,climax,settled}.png` and `artwork/closing-instrument.blend` using the RTX 5090 OptiX device. It uses original geometry, typography and procedural paper/slate texture; no external artwork is embedded. Chrome was tested by the installed Playwright Python package. Its screenshots and report were written under `evidence/`, which is no longer in this tree.

## Review map

The captures named below are not in this tree.

- Opening: initial, climax and settled captures for each study at 1440×900 and 390×844.
- Continuity: `document-initial.png`, `document-climax.png`, `document-settled.png` compare the physical light states; browser CSS crossfades those exact rendered states.
- Landing and workspace: corresponding `*-hero.png` and `*-workspace.png` captures at both sizes.
- Reduced motion: `*-reduced.png` captures use the real `prefers-reduced-motion: reduce` media emulation and start settled.
- [Timing and interaction specification](TIMING.md); [asset and reference provenance](PROVENANCE.md).

These are vertical visual studies for creative review. Application workflows, lender integrations, regulatory engines and live approvals are outside this stage.
