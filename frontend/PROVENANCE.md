# Source and asset provenance

## Production evidence inspected, unchanged

These are files in a local research folder of the author, outside this repository:

- the creative shortlist `MORTGAGE-INTRO-4-FINALISTS.md`, `CREATIVE-PRODUCTION-SELECTION.md` and `TECHNICAL-PRODUCTION-SELECTION.md`
- `KIMI-Reconstruction-Specification.txt` and the research note `kimi.md`
- HTML prototypes of visual studies and their 1440×900 / 390×844 screenshots; the existing intaglio climax and raking settled desktop images were visually inspected
- prototype, timing, accessibility and acceptance notes dated 2026-11-30
- `PACKAGE-CONTRACT.md`, `CINEMATIC-PRODUCTION.md` and `VERIFICATION.md`

The original research directories were read only. The KIMI specification informed **exact timing, composition breakpoints, a settled handoff, and distinct reduced-motion behavior**. Its code, brand artwork, asset paths and identity were not copied. Its original source and asset licensing are not established by the supplied reconstruction prompt.

## Nine Scrolltide references inspected

These prompts were inspected in a local reference library of the author, outside this repository. They are composition references only; no reference code, media, logos, typefaces or proprietary artwork was copied.

| Reference | Relevant mechanism considered | Study use |
| --- | --- | --- |
| Aurora | Left-anchored headline over cinematic media | Raking's quiet left slate |
| Drop a Line | Split light/dark panel and staged type reveal | Landing and workspace hierarchy |
| Fluxora | Strong display type beside an atmospheric field | Both opening title fields |
| Glacier | Exhibition-poster framing and wide tracking | Intaglio's plate labels |
| Monsoon | Readable text over bright visual media | Contrast and crop checks |
| Naiade | One continuous camera move with an evidence card at its stop | Three-stage document reveal and settled hold |
| Otis | Art crossing a headline plane and interaction feedback | Evaluated; not adopted because it impaired document clarity |
| Selene | Layered stills and progress-driven reveals | Raking's distinct rendered light states |
| Visor | Dedicated navigation row and compositional frame | Both mastheads |

## Runtime assets

| Asset | Origin | Rights / status |
| --- | --- | --- |
| `study.js` engraving path generator | Original authored source in this repo | Original; runtime |
| `assets/document-*.png` | Rendered from original `artwork/closing-instrument.blend` and `render_document.py` on local RTX 5090 | Original; runtime |
| Georgia, Arial, Consolas | Windows system fonts | System-rendered in Blender; glyphs rasterized into original image. Browser uses installed system fonts with fallbacks. |
| Synthetic figures and copy | Stage contract in user request, with document layout authored here | Synthetic demonstration |

The proposed ambientCG **Paper 001** texture was not found in the inspected local DevOS-Next tree, so the Blender file uses a documented procedural cotton-tooth shader. The proposed Poly Haven **Studio Small 09** folder contains a `SOURCE.json` receipt only; no local HDRI image was found there, so the render uses two authored area lights. The original KIMI hero models, portrait maps and licensed media are not available or cleared for this product. No substitute is represented as those original sources. No paid generation, external media download or third-party asset redistribution was used.

## Opening film (2026-12-26)

`media/film/desktop.mp4` and `mobile.mp4` show a closing disclosure for the synthetic case SYN-DEMO-0001. They are
original: geometry, lighting and camera written as a Blender script and rendered with Blender 4.3.2 (EEVEE, software
OpenGL), with this repository's own OFL fonts. They crossfade into the existing `*-settled.jpg` stills. No external
footage, textures or music. The page plays them muted.
