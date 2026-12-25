# The Closing Engine · runtime performance repair

Candidate: **v3-performance**. The original `v3` and the higher-resolution `v3-hd` are
untouched. No Blender render was repeated, the artwork and choreography are unchanged,
and the copy, synthetic case values, controls and the human authorization boundary are
byte-identical to `v3-hd`.

`v3-hd` raised the scroll sequence from 1120×700 to 1920×1200 and the film from
1280×800 to 2560×1600, but kept the v3 delivery strategy: a `Map` of `.decode()`
promises that is filled for all 41 stations after load and never trimmed, plus a scroll
handler that forces layout and repaints whether or not the painted pixels change. At
1920×1200 that is 41 × 9.22 MiB ≈ **377.9 MiB** of decoded bitmaps, and 5.0 MB of
frames fetched and decoded before the user has scrolled once.

## What changed

| Requirement | Change |
| --- | --- |
| 2. Bounded cache | `createStore()` is an LRU over decoded images with a hard resident ceiling: **7 frames** desktop (6 on a phone) plus a **320×200 proxy track** capped at 41. The full-resolution count can never exceed the limit because a slot is reserved before a decode starts. |
| 3. Direction priority | The wanted set is the painted pair plus 3 stations ahead in the direction of travel and 1 behind; urgent requests jump the decode queue (2 in flight). |
| 4. Obsolete requests | Every decode is re-checked against the wanted set on completion: stale results are released and counted as `discarded`, never drawn. A generation guard (`lastKey`) means only the current station can paint. |
| 5. Redraws and layout | The canvas repaints only when the painted state changes (`first:second:blend`, or a proxy frame). Marker placement is pure arithmetic from the CSS insets — the scroll handler performs **no** `getBoundingClientRect`, `separation.value` and `aria-valuetext` are written only when the station changes, and `data-scrolled` only when it flips. |
| 6. Responsive delivery | Scroll frames in two renditions (1920×1200 wide, 1280×800 narrow) selected from the device pixels the artwork box actually occupies; `<img srcset>` for the poster, occluder and static still; mobile CSS for the loading macro; two film encodes. |
| 7. Video | `ffmpeg` re-encodes measured against the existing master (see below). |
| 8. Stepped animation | Adjacent stations are cross-dissolved (16 steps) instead of snapping, so 41 renders read as continuous motion. |
| 9. Preserved behaviour | Film, skip, replay, Escape, slider, reverse scroll, projected markers, reduced motion and `?still` all run through the same code paths; asserted per profile. |

The proxy track exists because a bounded full-resolution cache alone cannot answer a
fast drag: at 2 % of the runway per frame the requested station is evicted before it
decodes, and the canvas would either hold an older station or paint nothing. A 320×200
frame decodes inside one frame, so the exact station is always painted and then replaced
by the full-resolution frame as it arrives.

## Measured before and after

Same harness, same machine, same scripted 64-step down + 64-step up sweep after the film
settles. `tools/bench.py`; raw numbers in `evidence/bench-baseline.json` and
`evidence/bench-candidate.json`.

| Profile | P95 frame interval (ms) | P99 (ms) | Layouts | Canvas paints | Decodes during sweep | Frames fetched at settle | Page media at settle |
| --- | --- | --- | --- | --- | --- | --- | --- |
| desktop DPR 1 | 15.2 → **14.0** | 16.4 → 21.1 | 216 → **126** | 79 → 234 | 0 → 70 | 4.97 → **0.48 MB** | 12.93 → **7.81 MB** |
| desktop DPR 2 | 18.7 → **15.8** | 25.0 → **18.4** | 216 → **126** | 79 → 174 | 0 → 61 | 4.97 → **0.48 MB** | 12.93 → **7.81 MB** |
| desktop DPR 3 | 15.1 → **14.3** | 16.4 → **15.3** | 216 → **126** | 79 → 234 | 0 → 70 | 4.97 → **0.48 MB** | 12.93 → **7.81 MB** |
| mobile DPR 1 | 15.5 → **6.8** | 22.9 → **7.2** | 216 → **137** | 79 → 241 | 0 → 71 | 4.97 → **0.25 MB** | 12.93 → **1.50 MB** |
| mobile DPR 2 | 13.0 → **7.3** | 13.3 → **9.2** | 216 → **137** | 79 → 248 | 0 → 71 | 4.97 → **0.25 MB** | 12.93 → **1.50 MB** |
| mobile DPR 3 | 13.2 → 14.2 | 14.8 → 15.6 | 216 → **137** | 79 → 234 | 0 → 70 | 4.97 → **0.48 MB** | 12.93 → **2.44 MB** |

Decoded scroll-frame cache, measured in the running page:

| | v3-hd | v3-performance |
| --- | --- | --- |
| Full-resolution frames retained | 41 (unbounded `Map`) | **7** desktop / **6** phone |
| Decoded bytes | 377.9 MiB (41 × 1920×1200×4) | **74.8 MiB** peak desktop (64.5 + 10.2), 65.5 MiB phone |
| Frames requested before first scroll | 40 of 41 | **3** full + 40 proxies (0.48 MB) |

JS heap (`performance.memory`) is not a useful signal here — decoded bitmaps live outside
it, and it moved only 2.1 → 2.5 MB across the sweep in both versions. The decoded-cache
accounting above, read back from the running page, is the memory observable that matters.

Distinct painted states across 400 fine scroll steps over 50 % of the runway:
**22 → 314** (desktop), 305–307 on mobile. That is the stepped animation: 41 hard switches became a
continuous dissolve, and each state is verified to be the arithmetic mean of its two
stations (`evidence/browser.json`, `blend_midpoint_rgb_delta` 0.82–0.91 of 255).

## Acceptance targets

| Target | Measured | Where |
| --- | --- | --- |
| Zero console errors | 0 in all six rendered profiles, 0 failed responses | `verify.py`, `browser.json` |
| Zero dropped film frames | **0 of 120** at DPR 1, 2 and 3, desktop and mobile | clean playback pass, `browser.json` |
| P95 scroll interval < 20 ms desktop | **14.0 / 15.8 / 14.3 ms** at DPR 1/2/3 (verify pass: 4.3–13.4 ms) | `bench`, `browser.json` |
| Decoded cache < 80 MiB | **74.8 MiB** peak (7 × 9.22 + 40 × 0.24) | `__frameCache.stats()` |
| Perceived image quality preserved | Film↔poster iris delta 9.995 (v3-hd: 10.089); narrow rendition SSIM ≥ 0.985 at the size it is painted; film SSIM 0.994 / 0.979 | `browser.json`, `media-report.json` |
| Synthetic values and authorization boundary | `$495.00 / $120.00 / $615.00 / $495.00`, `RELEASE HELD · HUMAN AUTHORIZATION REQUIRED`, no approve control | asserted per profile |
| Reverse scroll, keyboard, replay, skip, reduced motion | asserted per profile, plus reduced-motion screenshots | `verify.py` |

## Media delivery

`tools/make-media.py` derives every rendition from the existing `v3-hd` renders; the wide
rendition is a byte-identical copy, so the desktop path is still the master.

| Asset | Before | After | Quality |
| --- | --- | --- | --- |
| Scroll frames, desktop | 1920×1200, 145 KB each | unchanged bytes | identical |
| Scroll frames, phone | 1920×1200, 145 KB each | 1280×800, 38 KB each (1.67 MB for 44) | SSIM 0.985–0.992 vs the wide master at the painted width |
| Scrub proxies | — | 320×200, 3.5 KB each (0.14 MB for 41) | transient, replaced by the full frame |
| Film, desktop | 2560×1600, 7.46 MB, 11.9 Mbit/s | 2560×1600, **6.79 MB**, CRF 20 | SSIM **0.994** vs master |
| Film, phone | 2560×1600, 7.46 MB | 1280×800, **1.16 MB**, CRF 23 | SSIM 0.979 vs master |
| Poster / occluder / macro | 2560×1600 | `srcset`: 1280 or 2560 chosen from `sizes` | unchanged on desktop |

Which rendition loads is decided from the device pixels the artwork box occupies, capped
at the 1920 master: the box is `1.14 × stage` wide on desktop and `1.51 × stage` on a
phone. A 390 px phone at DPR 3 needs 1767 device px at the top of the scroll, so it takes
the 1920 set; at DPR 1 and 2 it takes 1280. Desktop never drops below the v3-hd master.

## Reproduce

```bash
python tools/make-media.py                                  # renditions, encodes, SSIM (ffmpeg + Pillow)
python tools/bench.py --url v3-hd --label baseline           # before
python tools/bench.py --url v3-performance --label candidate # after
python verify.py                                             # acceptance suite, DPR 1/2/3
```

On this workstation the interpreter is
a local Python installation.

Evidence: `evidence/browser.json` (functional + acceptance), `evidence/bench-*.json`
(raw before/after), `evidence/media-report.json` (renditions, encodes, SSIM), and
screenshots at `evidence/{desktop,mobile}-dpr{1,2,3}-{hero,mid,separated,gate,macro,film-end,case}.png`
plus `evidence/blend-midpoint.png`.

## Method and limits

- Chrome 158 driven by Playwright against a localhost server, headless, desktop
  1440×900 and touch-emulated mobile 390×844 at device pixel ratios 1, 2 and 3.
- This harness runs rAF unthrottled, so a "frame interval" is the per-frame production
  interval, not vsync. Both versions are measured identically, which is what makes the
  before/after comparison valid; the absolute numbers are not a phone measurement.
- Screenshots perturbs video decode (2–3 dropped frames at DPR 3), so the
  zero-dropped-frame claim comes from a separate pass that is never screenshotted.
- Canvas paints rise from 79 to ~234 per sweep. That is the cross-dissolve: v3-hd paints
  79 times but only ever shows 22 distinct states. Main-thread `TaskDuration` over the
  sweep shows no reliable change at this sampling precision; the P95 interval, which the
  target is written against, improves at every profile except mobile DPR 3, where it moves
  13.2 → 14.2 ms — inside the run-to-run spread of repeated runs at that profile.
- Physical-phone and throttled-WAN measurement are outside this receipt, as in `v3-hd`.
