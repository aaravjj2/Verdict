/**
 * Dossier texture + page painter module.
 * Every texture here is generated in code (original, no external imagery):
 *   - paper with fibre + tone cloud, bump
 *   - gunmetal leather grain (height -> normal)
 *   - brushed champagne brass roughness / normal
 *   - printed page contents (borrower / property / underwriting / compliance / closing)
 *   - tab labels, brass label plate, crimson rubber stamp, closing-route slip
 * All figures are synthetic and are drawn ONLY as their final values (no count-up).
 */
import * as THREE from 'three';

export const PAGE_W = 640;
export const PAGE_H = 923;
export const TAB_W = 512;
export const TAB_H = 128;
export const ROUTE_W = 2048;
export const ROUTE_H = 300;

const INK = '#15171c';
const MUTED = '#4a4740';
const CRIMSON = '#b83f38';
const CRIMSON_ON_PAPER = '#70211f';
const STEEL = '#1f5f7c';
const BRASS_INK = '#7a6532';

export const SECTIONS = [
  { key: 'borrower', tab: 'BORROWER', title: 'Borrower' },
  { key: 'property', tab: 'PROPERTY', title: 'Property' },
  { key: 'underwriting', tab: 'UNDERWRITING REVIEW', title: 'Underwriting' },
  { key: 'compliance', tab: 'COMPLIANCE', title: 'Compliance' },
  { key: 'closing', tab: 'CLOSING', title: 'Closing' },
];

/** Log of every text draw: {surface, text, size}. Used by the legibility audit. */
export const FONT_LOG = new Map();
function logFont(surface, text, size) {
  let m = FONT_LOG.get(surface);
  if (!m) {
    m = { min: Infinity, minText: '', figMin: Infinity, figText: '' };
    FONT_LOG.set(surface, m);
  }
  if (size < m.min) {
    m.min = size;
    m.minText = text;
  }
  if (/[0-9$%]/.test(text) && size < m.figMin) {
    m.figMin = size;
    m.figText = text;
  }
}

/** Every figure-bearing string actually drawn (for the no-transient-numbers audit) + its texture-space rect. */
export const FIGURE_TEXTS = new Set();
export const FIG_RECTS = new Map();
const FIG_RE = /\$\d|\d%|8a18a8fd|\d{4}-\d\d-\d\d|^\d+\.\d+/;

function rngFactory(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function finalizeTexture(canvas, { srgb = true, aniso = 4, repeat = null } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = aniso;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  if (repeat) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat[0], repeat[1]);
  }
  t.needsUpdate = true;
  return t;
}

/* ------------------------------------------------------------------ */
/* Height -> normal                                                    */
/* ------------------------------------------------------------------ */
function heightToNormalCanvas(heightCanvas, strength = 2.0) {
  const w = heightCanvas.width;
  const h = heightCanvas.height;
  const src = heightCanvas.getContext('2d').getImageData(0, 0, w, h).data;
  const out = makeCanvas(w, h);
  const og = out.getContext('2d');
  const img = og.createImageData(w, h);
  const H = (x, y) => src[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (H(x + 1, y) - H(x - 1, y)) * strength;
      const dy = (H(x, y + 1) - H(x, y - 1)) * strength;
      let nx = -dx;
      let ny = dy;
      let nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv;
      ny *= inv;
      nz *= inv;
      const i = (y * w + x) * 4;
      img.data[i] = (nx * 0.5 + 0.5) * 255;
      img.data[i + 1] = (ny * 0.5 + 0.5) * 255;
      img.data[i + 2] = (nz * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

/* ------------------------------------------------------------------ */
/* Paper                                                               */
/* ------------------------------------------------------------------ */
export function makePaperBase(seed = 7) {
  const w = PAGE_W;
  const h = PAGE_H;
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  const r = rngFactory(seed);
  // clean stock: one flat tone, no clouds. Grain is short, fine, low-contrast fibre only.
  g.fillStyle = '#f3eee1';
  g.fillRect(0, 0, w, h);
  g.lineCap = 'round';
  for (let i = 0; i < 7200; i++) {
    const x = r() * w;
    const y = r() * h;
    const len = 3 + r() * 11;
    const ang = (r() - 0.5) * 1.1 + (r() < 0.5 ? 0 : Math.PI / 2); // two crossing fibre directions
    const dark = r() < 0.5;
    g.strokeStyle = dark ? `rgba(120,104,72,${0.025 + r() * 0.035})` : `rgba(255,255,250,${0.12 + r() * 0.12})`;
    g.lineWidth = 0.5 + r() * 0.5;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    g.stroke();
  }
  return c;
}

export function makePaperBump(seed = 11) {
  const w = 256;
  const h = 256;
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  const r = rngFactory(seed);
  g.fillStyle = '#808080';
  g.fillRect(0, 0, w, h);
  g.lineCap = 'round';
  for (let i = 0; i < 2600; i++) {
    const x = r() * w;
    const y = r() * h;
    const len = 3 + r() * 9;
    const ang = (r() - 0.5) * 1.1 + (r() < 0.5 ? 0 : Math.PI / 2);
    const v = r() < 0.5 ? 100 : 160;
    g.strokeStyle = `rgba(${v},${v},${v},${0.12 + r() * 0.14})`;
    g.lineWidth = 0.7 + r() * 0.6;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    g.stroke();
  }
  return c;
}

/* ------------------------------------------------------------------ */
/* Leather (gunmetal)                                                  */
/* ------------------------------------------------------------------ */
export function makeLeatherMaps(aniso = 4) {
  const s = 512;
  const hc = makeCanvas(s, s);
  const hg = hc.getContext('2d');
  const r = rngFactory(99);
  hg.fillStyle = '#7a7a7a';
  hg.fillRect(0, 0, s, s);
  for (let i = 0; i < 9500; i++) {
    const x = r() * s;
    const y = r() * s;
    const rad = 2.2 + r() * 4.6;
    const gr = hg.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, `rgba(255,255,255,${0.3 + r() * 0.3})`);
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    hg.fillStyle = gr;
    hg.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }
  // darker creases
  hg.strokeStyle = 'rgba(0,0,0,0.25)';
  hg.lineWidth = 1.1;
  for (let i = 0; i < 260; i++) {
    const x = r() * s;
    const y = r() * s;
    hg.beginPath();
    hg.moveTo(x, y);
    hg.lineTo(x + (r() - 0.5) * 36, y + (r() - 0.5) * 36);
    hg.stroke();
  }
  const normal = finalizeTexture(heightToNormalCanvas(hc, 2.4), { srgb: false, aniso, repeat: [1.6, 1.9] });

  const cc = makeCanvas(s, s);
  const cg = cc.getContext('2d');
  cg.fillStyle = '#1b202b';
  cg.fillRect(0, 0, s, s);
  for (let i = 0; i < 70; i++) {
    const x = r() * s;
    const y = r() * s;
    const rad = 60 + r() * 140;
    const gr = cg.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, r() < 0.5 ? 'rgba(54,62,80,0.18)' : 'rgba(10,12,18,0.20)');
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    cg.fillStyle = gr;
    cg.fillRect(0, 0, s, s);
  }
  const map = finalizeTexture(cc, { srgb: true, aniso, repeat: [1.6, 1.9] });
  return { normal, map };
}

/* ------------------------------------------------------------------ */
/* Brushed champagne brass                                             */
/* ------------------------------------------------------------------ */
export function makeBrassMaps(aniso = 4) {
  const w = 512;
  const h = 512;
  const hc = makeCanvas(w, h);
  const hg = hc.getContext('2d');
  const r = rngFactory(5);
  hg.fillStyle = '#808080';
  hg.fillRect(0, 0, w, h);
  for (let i = 0; i < 1500; i++) {
    const y = r() * h;
    const x = r() * w;
    const len = 60 + r() * 260;
    const v = r() < 0.5 ? 30 : 230;
    hg.strokeStyle = `rgba(${v},${v},${v},${0.08 + r() * 0.22})`;
    hg.lineWidth = 0.6 + r() * 1.4;
    hg.beginPath();
    hg.moveTo(x, y);
    hg.lineTo(x + len, y + (r() - 0.5) * 2);
    hg.stroke();
  }
  const normal = finalizeTexture(heightToNormalCanvas(hc, 1.1), { srgb: false, aniso, repeat: [1, 1] });
  const rc = makeCanvas(w, h);
  const rg = rc.getContext('2d');
  rg.fillStyle = '#6b6b6b';
  rg.fillRect(0, 0, w, h);
  for (let i = 0; i < 900; i++) {
    const y = r() * h;
    const x = r() * w;
    const len = 80 + r() * 220;
    const v = 70 + Math.floor(r() * 80);
    rg.strokeStyle = `rgba(${v},${v},${v},${0.2 + r() * 0.3})`;
    rg.lineWidth = 0.8 + r() * 1.6;
    rg.beginPath();
    rg.moveTo(x, y);
    rg.lineTo(x + len, y);
    rg.stroke();
  }
  const rough = finalizeTexture(rc, { srgb: false, aniso, repeat: [1, 1] });
  return { normal, rough };
}

/* ------------------------------------------------------------------ */
/* Text helper                                                         */
/* ------------------------------------------------------------------ */
function T(g, surface, text, x, y, o = {}) {
  const {
    size: reqSize = 38,
    font = 'Inter',
    weight = 500,
    color = INK,
    align = 'left',
    alpha = 1,
    style = 'normal',
    spacing = 0,
  } = o;
  // printed page text never drops below 46 texture px (>= 13 css px at the widest settled desktop framing)
  const size = surface.startsWith('page:') ? Math.max(reqSize, 46) : reqSize;
  g.save();
  g.globalAlpha *= alpha;
  g.fillStyle = color;
  g.textAlign = align;
  g.textBaseline = 'alphabetic';
  g.font = `${style} ${weight} ${size}px "${font}", ${font === 'IBM Plex Mono' ? 'monospace' : font === 'Cormorant Garamond' ? 'Georgia, serif' : 'sans-serif'}`;
  if ('letterSpacing' in g) g.letterSpacing = `${spacing}px`;
  g.fillText(text, x, y);
  const measured = g.measureText(text).width + spacing * text.length;
  g.restore();
  logFont(surface, text, size);
  if (FIG_RE.test(text)) {
    FIGURE_TEXTS.add(text);
    const x0 = align === 'center' ? x - measured / 2 : align === 'right' ? x - measured : x;
    const list = FIG_RECTS.get(surface);
    if (list) list.push({ text, x: x0, y: y - size * 0.82, w: measured, h: size * 1.02 });
  }
}

function rule(g, y, color = INK, w = 2, x0 = 44, x1 = PAGE_W - 44, alpha = 0.9) {
  g.save();
  g.globalAlpha = alpha;
  g.strokeStyle = color;
  g.lineWidth = w;
  g.beginPath();
  g.moveTo(x0, y);
  g.lineTo(x1, y);
  g.stroke();
  g.restore();
}

function pageHeader(g, surface, title, rY = 148) {
  T(g, surface, title, 40, 118, { size: 76, font: 'Cormorant Garamond', weight: 600 });
  rule(g, rY, INK, 2, 40, PAGE_W - 40);
  rule(g, rY, BRASS_INK, 6, 40, 126, 1);
}

/* Crimson rubber stamp (drawn directly into a page canvas or a stamp texture) */
export function drawStamp(g, surface, text, cx, cy, w, h, rot, alpha, fontSize, color = CRIMSON) {
  if (alpha <= 0.002) return;
  g.save();
  g.translate(cx, cy);
  g.rotate(rot);
  g.globalAlpha = alpha;
  g.strokeStyle = color;
  g.lineWidth = Math.max(8, fontSize * 0.075);
  g.strokeRect(-w / 2, -h / 2, w, h);
  g.lineWidth = Math.max(3, fontSize * 0.03);
  g.strokeRect(-w / 2 + 12, -h / 2 + 12, w - 24, h - 24);
  T(g, surface, text, 0, fontSize * 0.34, {
    size: fontSize,
    weight: 600,
    color,
    align: 'center',
    spacing: fontSize * 0.08,
  });
  // light wear only (a few tiny pin-holes) so the edges and letterforms stay crisp
  g.globalCompositeOperation = 'destination-out';
  const r = rngFactory(41);
  for (let i = 0; i < 26; i++) {
    g.globalAlpha = 0.5;
    g.beginPath();
    g.arc((r() - 0.5) * w, (r() - 0.5) * h, 0.8 + r() * 1.4, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
}

/* ------------------------------------------------------------------ */
/* Page painters                                                       */
/* ------------------------------------------------------------------ */
const ease = (x) => {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
};

/**
 * state = {
 *   rows: [a0..a4]  // compliance landing alphas (0..1), final values only, no count-up
 *   decision: 0..1  // HELD stamp -> awaiting authorization slip
 * }
 */
export function paintPage(g, key, state, base, k = 1) {
  const surface = `page:${key}`;
  g.setTransform(k, 0, 0, k, 0, 0);
  FIG_RECTS.set(surface, []);
  g.clearRect(0, 0, PAGE_W, PAGE_H);
  g.drawImage(base, 0, 0, PAGE_W, PAGE_H);
  const lab = { size: 46, weight: 600, color: MUTED, spacing: 0.8 };
  const note = { size: 46, weight: 500, color: MUTED };
  const mono = (size = 50) => ({ size, font: 'IBM Plex Mono', weight: 500, spacing: -1 });
  const X = 40;

  if (key === 'borrower') {
    pageHeader(g, surface, 'Borrower');
    T(g, surface, 'SYNTHETIC BORROWER', X, 222, { ...lab, size: 44 });
    T(g, surface, 'Maya K. Lin', X, 312, { size: 92, font: 'Cormorant Garamond', weight: 600, style: 'italic' });
    rule(g, 352, INK, 1, X, PAGE_W - X, 0.35);
    T(g, surface, 'CASE REF', X, 424, lab);
    T(g, surface, 'loan-demo-001', X, 488, mono(52));
    T(g, surface, 'SPECIMEN', X, 580, lab);
    T(g, surface, 'M-495', X, 644, mono(52));
    T(g, surface, 'STATUS', X, 736, lab);
    T(g, surface, 'HELD', X, 800, mono(52));
    T(g, surface, 'Synthetic data only', X, 886, note);
  } else if (key === 'property') {
    pageHeader(g, surface, 'Property');
    T(g, surface, 'PROPERTY REF', X, 212, lab);
    T(g, surface, 'SYN-PROP-0495', X, 268, mono(50));
    T(g, surface, 'No real address held', X, 322, { ...note, size: 46 });
    rule(g, 346, INK, 1, X, PAGE_W - X, 0.35);
    T(g, surface, 'DOCUMENTS', X, 400, lab);
    T(g, surface, 'LE v1  baseline', X, 452, mono(46));
    T(g, surface, 'CD v2  received', X, 504, mono(46));
    T(g, surface, 'v2     HELD', X, 556, mono(46));
    rule(g, 582, INK, 1, X, PAGE_W - X, 0.35);
    T(g, surface, 'COUNTERPARTIES', X, 636, lab);
    T(g, surface, 'Harborline · insurer', X, 690, { size: 46, weight: 600 });
    T(g, surface, 'Awaiting evidence', X, 742, mono(46));
    T(g, surface, 'Keystone · title', X, 800, { size: 46, weight: 600 });
    T(g, surface, 'Executed', X, 852, mono(46));
  } else if (key === 'underwriting') {
    T(g, surface, 'Underwriting', X, 112, { size: 72, font: 'Cormorant Garamond', weight: 600 });
    T(g, surface, 'review', X, 170, { size: 56, font: 'Cormorant Garamond', weight: 500, style: 'italic', color: MUTED });
    rule(g, 196, INK, 2, X, PAGE_W - X);
    rule(g, 196, BRASS_INK, 6, X, 126, 1);
    g.save();
    g.strokeStyle = INK;
    g.lineWidth = 3;
    g.strokeRect(X + 2, 232, 392, 74);
    g.restore();
    T(g, surface, 'REVIEW FLAG', X + 24, 284, { size: 46, weight: 600, spacing: 1.2 });
    T(g, surface, 'DTI', X, 396, lab);
    T(g, surface, '40.00% → 43.43%', X, 470, mono(56));
    T(g, surface, 'vs 43% demo threshold', X, 530, { size: 46, weight: 500 });
    rule(g, 574, INK, 1, X, PAGE_W - X, 0.35);
    T(g, surface, 'Review flag only.', X, 644, { size: 46, weight: 500 });
    T(g, surface, 'Not an eligibility', X, 700, { size: 46, weight: 500 });
    T(g, surface, 'or approval decision.', X, 756, { size: 46, weight: 500 });
    T(g, surface, 'Demo threshold only.', X, 880, note);
  } else if (key === 'compliance') {
    pageHeader(g, surface, 'Compliance');
    const rows = state.rows || [1, 1, 1, 1, 1];
    // a row "lands": it drops 24px, ease-out, and settles with a short overshoot; alpha snaps on in the first 20%
    const row = (i, fn) => {
      const p = Math.max(0, Math.min(1, rows[i]));
      if (p <= 0.001) return;
      const eo = 1 - Math.pow(1 - p, 3);
      g.save();
      g.globalAlpha = Math.min(1, p * 5);
      g.translate(0, -(1 - eo) * 26);
      fn();
      g.restore();
    };
    row(0, () => {
      T(g, surface, 'BOX A · ZERO TOL.', X, 208, lab);
      T(g, surface, '$495.00', X, 272, { ...mono(66), color: CRIMSON_ON_PAPER, weight: 600 });
    });
    row(1, () => {
      T(g, surface, '10% BUCKET EXCESS', X, 336, lab);
      T(g, surface, '$120.00', X, 400, { ...mono(66) });
    });
    row(2, () => {
      T(g, surface, 'LENDER CURE HELD', X, 466, lab);
      T(g, surface, '$615.00', X, 530, { ...mono(66), color: CRIMSON_ON_PAPER, weight: 600 });
      T(g, surface, '$495 + $120 = $615', X, 580, { ...mono(46) });
    });
    row(3, () => {
      rule(g, 610, INK, 1, X, PAGE_W - X, 0.35);
      T(g, surface, 'APR', X, 660, lab);
      T(g, surface, '7.1163% → 7.1288%', X, 712, mono(46));
    });
    row(4, () => {
      rule(g, 740, INK, 1, X, PAGE_W - X, 0.35);
      T(g, surface, 'FC UNDERSTATEMENT', X, 790, lab);
      T(g, surface, '$495.00', X, 846, { ...mono(52), color: CRIMSON_ON_PAPER, weight: 600 });
      T(g, surface, 'separate · never netted', X, 898, note);
    });
  } else if (key === 'closing') {
    pageHeader(g, surface, 'Closing');
    T(g, surface, 'LE v1  →  CD v2', X, 214, mono(46));
    T(g, surface, 'v2  HELD', X, 266, mono(46));
    T(g, surface, 'v3  REVIEW_READY', X, 318, mono(46));
    rule(g, 346, INK, 1, X, PAGE_W - X, 0.35);
    T(g, surface, 'PENDING PROPOSAL', X, 400, lab);
    T(g, surface, 'intent_hash', X, 450, { size: 46, weight: 500 });
    T(g, surface, '8a18a8fd7bbb…49caa8af', X, 500, mono(46));
    T(g, surface, 'Expires', X, 556, { size: 46, weight: 500 });
    T(g, surface, '1 h after proposal', X, 606, mono(46));
    T(g, surface, 'approver != proposer', X, 662, mono(46));
    const d = ease(state.decision || 0);
    // HELD stamp fades as the next-action slip lands
    drawStamp(g, surface, 'HELD', 330, 800, 380, 156, -0.12, 1 - d, 108);
    if (d > 0.002) {
      g.save();
      g.globalAlpha = d;
      g.fillStyle = '#e9f1f4';
      g.fillRect(X, 708, PAGE_W - 2 * X, 190);
      g.strokeStyle = STEEL;
      g.lineWidth = 5;
      g.strokeRect(X, 708, PAGE_W - 2 * X, 190);
      T(g, surface, 'NEXT ACTION', X + 24, 758, { size: 46, weight: 600, color: STEEL, spacing: 1.2 });
      T(g, surface, 'Awaiting', X + 24, 824, { size: 58, font: 'Cormorant Garamond', weight: 600, color: INK });
      T(g, surface, 'authorization', X + 24, 880, { size: 58, font: 'Cormorant Garamond', weight: 600, style: 'italic', color: INK });
      g.restore();
    }
  }
}

/* ------------------------------------------------------------------ */
/* Felt lining layout: foil-outlined slots (01..05), file references   */
/* ------------------------------------------------------------------ */
export const LINING_PPU = 400; // texture px per world unit
export const LINING_W = Math.round(2.54 * LINING_PPU);
export const LINING_H = Math.round(2.74 * LINING_PPU);
const FOIL = '#c9b684';
const FOIL_DIM = 'rgba(201,182,132,0.5)';
const SLOT_NAMES = ['BORROWER', 'PROPERTY', 'UNDERWRITING REVIEW', 'COMPLIANCE', 'CLOSING'];

/**
 * side 'left'  : lining of the cover (world x -2.67 .. -0.13 once open)
 * side 'right' : lining of the back board (world x  0.13 ..  2.67)
 * Pages land in the foil slots; the lower band carries the file references until the route slip covers it.
 */
export function paintLining(g, side, pageUH, pageY, pitch, pageUW) {
  const surface = 'lining';
  const W = LINING_W;
  const H = LINING_H;
  const x0w = side === 'left' ? -2.67 : 0.13;
  const toX = (xw) => (xw - x0w) * LINING_PPU;
  const toY = (yw) => (1.37 - yw) * LINING_PPU;
  const r = rngFactory(side === 'left' ? 3 : 4);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#141b2c';
  g.fillRect(0, 0, W, H);
  g.lineCap = 'round';
  for (let i = 0; i < 2400; i++) {
    g.strokeStyle = r() < 0.5 ? 'rgba(60,72,98,0.10)' : 'rgba(4,6,12,0.14)';
    g.lineWidth = 0.8 + r();
    const x = r() * W;
    const y = r() * H;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (r() - 0.5) * 10, y + (r() - 0.5) * 10);
    g.stroke();
  }

  // slots
  const sw = pageUW + 0.08;
  const sh = pageUH + 0.08;
  SLOT_NAMES.forEach((name, i) => {
    const cx = (i - 2) * pitch;
    const cy = pageY - 0.012 * (i - 2) * (i - 2);
    const L = toX(cx - sw / 2);
    const R = toX(cx + sw / 2);
    const Tp = toY(cy + sh / 2);
    const B = toY(cy - sh / 2);
    if (R < 0 || L > W) return;
    g.save();
    g.strokeStyle = FOIL_DIM;
    g.lineWidth = 2;
    g.setLineDash([14, 9]);
    g.strokeRect(L, Tp, R - L, B - Tp);
    g.setLineDash([]);
    g.lineWidth = 4;
    g.strokeStyle = FOIL;
    const c = 26;
    [[L, Tp, 1, 1], [R, Tp, -1, 1], [L, B, 1, -1], [R, B, -1, -1]].forEach(([x, y, dx, dy]) => {
      g.beginPath();
      g.moveTo(x + dx * c, y);
      g.lineTo(x, y);
      g.lineTo(x, y + dy * c);
      g.stroke();
    });
    g.restore();
    // numeral + name (clipped by the lining edge on the gutter side)
    g.save();
    g.beginPath();
    g.rect(0, 0, W, H);
    g.clip();
    const numX = i === 2 ? (side === 'right' ? toX(0.34) : -9999) : (L + R) / 2;
    T(g, surface, `0${i + 1}`, numX, (Tp + B) / 2 + 40, {
      size: 140, font: 'Cormorant Garamond', weight: 600, color: 'rgba(201,182,132,0.22)', align: 'center',
    });
    if (i !== 2) {
      const words = name.split(' ');
      const lines = words.length === 2 ? [words[0], words[1]] : [name];
      lines.forEach((ln, li) => {
        T(g, surface, ln, (L + R) / 2, Tp + 52 + li * 36, {
          size: 28, weight: 600, color: FOIL, align: 'center', spacing: 2.2,
        });
      });
    }
    g.restore();
  });

  // lower band: file references (the route slip covers this band once the workflow is drawn)
  const bandTop = toY(-0.62);
  const bx = side === 'left' ? toX(-2.5) : toX(0.3);
  g.strokeStyle = FOIL_DIM;
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(side === 'left' ? toX(-2.55) : toX(0.13), bandTop);
  g.lineTo(side === 'left' ? toX(-0.13) : toX(2.55), bandTop);
  g.stroke();
  if (side === 'left') {
    T(g, surface, 'FILE REFERENCES', bx, bandTop + 56, { size: 28, weight: 600, color: FOIL, spacing: 3 });
    T(g, surface, 'CASE       loan-demo-001', bx, bandTop + 112, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
    T(g, surface, 'SPECIMEN   M-495', bx, bandTop + 160, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
    T(g, surface, 'STATUS     HELD', bx, bandTop + 208, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
  } else {
    T(g, surface, 'REVIEW BASIS', bx, bandTop + 56, { size: 28, weight: 600, color: FOIL, spacing: 3 });
    T(g, surface, 'SYNTHETIC DATA ONLY', bx, bandTop + 112, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
    T(g, surface, 'NO RELEASE CONTROL', bx, bandTop + 160, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
    T(g, surface, 'APPROVER != PROPOSER', bx, bandTop + 208, { size: 30, font: 'IBM Plex Mono', weight: 500, color: '#e4d9bb' });
  }
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */
export function paintTab(g, label, active, k = 1) {
  const surface = 'tab';
  g.setTransform(k, 0, 0, k, 0, 0);
  g.clearRect(0, 0, TAB_W, TAB_H);
  const grad = g.createLinearGradient(0, 0, 0, TAB_H);
  if (active) {
    grad.addColorStop(0, '#e2d3ad');
    grad.addColorStop(1, '#c4b185');
  } else {
    grad.addColorStop(0, '#363c4a');
    grad.addColorStop(1, '#222732');
  }
  g.fillStyle = grad;
  g.fillRect(0, 0, TAB_W, TAB_H);
  g.strokeStyle = active ? '#7f704e' : 'rgba(201,182,138,0.55)';
  g.lineWidth = 3;
  g.strokeRect(6, 6, TAB_W - 12, TAB_H - 12);
  const color = active ? '#171309' : '#e8dcb8';
  const words = label.split(' ');
  g.save();
  g.font = '600 100px Inter, sans-serif';
  const widthPer100 = (txt) => g.measureText(txt).width;
  g.restore();
  if (words.length === 2) {
    const s = Math.min(50, (TAB_W - 70) / (widthPer100(words[0]) / 100));
    T(g, surface, words[0], TAB_W / 2, 58, { size: s, weight: 600, color, align: 'center', spacing: 0.6 });
    T(g, surface, words[1], TAB_W / 2, 58 + s * 0.98, { size: s, weight: 600, color, align: 'center', spacing: 0.6 });
  } else {
    const s = Math.min(54, (TAB_W - 70) / (widthPer100(label) / 100));
    T(g, surface, label, TAB_W / 2, TAB_H / 2 + s * 0.35, { size: s, weight: 600, color, align: 'center', spacing: 0.6 });
  }
}

/* ------------------------------------------------------------------ */
/* Cover label plate                                                   */
/* ------------------------------------------------------------------ */
export function paintPlate(g, w, h) {
  const surface = 'plate';
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#d8c79c');
  grad.addColorStop(0.5, '#bfa974');
  grad.addColorStop(1, '#a58f5c');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  g.strokeStyle = 'rgba(40,30,12,0.7)';
  g.lineWidth = 5;
  g.strokeRect(20, 20, w - 40, h - 40);
  g.lineWidth = 2;
  g.strokeRect(34, 34, w - 68, h - 68);
  const ink = '#1d1710';
  T(g, surface, 'CLOSING PACKAGE', w / 2, 168, { size: 112, font: 'Cormorant Garamond', weight: 600, color: ink, align: 'center' });
  T(g, surface, 'loan-demo-001', w / 2, 268, { size: 84, font: 'IBM Plex Mono', weight: 500, color: ink, align: 'center' });
  T(g, surface, 'SPECIMEN M-495', w / 2, 358, { size: 64, weight: 600, color: ink, align: 'center', spacing: 5 });
}

/* ------------------------------------------------------------------ */
/* Closing-route slip (drawn progressively)                            */
/* ------------------------------------------------------------------ */
const ROUTE_NODES = [
  { x: 150, label: ['LE v1'], color: '#dfd0aa' },
  { x: 460, label: ['CD v2'], color: '#dfd0aa' },
  { x: 760, label: ['HELD'], color: '#e8685f' },
  { x: 1060, label: ['Cure $615'], color: '#e8685f' },
  { x: 1400, label: ['REVIEW_READY'], color: '#8fd0ea' },
  { x: 1760, label: ['READY_FOR_', 'EXTERNAL_REVIEW'], color: '#8fd0ea' },
];
const ROUTE_Y = [200, 200, 150, 150, 200, 110];

/** progress 0..1 across the whole route; node k lights at k/(n-1) */
export function paintRoute(g, progress, k = 1) {
  const surface = 'route';
  g.setTransform(k, 0, 0, k, 0, 0);
  FIG_RECTS.set(surface, []);
  const w = ROUTE_W;
  const h = ROUTE_H;
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#0d1019';
  g.fillRect(0, 0, w, h);
  g.strokeStyle = 'rgba(201,182,138,0.7)';
  g.lineWidth = 4;
  g.strokeRect(12, 12, w - 24, h - 24);
  T(g, surface, 'CLOSING · WORKFLOW ROUTE', 48, 66, { size: 38, weight: 600, color: '#dfd0aa', spacing: 2 });
  T(g, surface, 'loan-demo-001', w - 48, 66, { size: 38, font: 'IBM Plex Mono', weight: 500, color: '#cfd6e2', align: 'right' });

  const pts = ROUTE_NODES.map((n, i) => ({ x: n.x, y: ROUTE_Y[i] }));
  // base path (dim)
  const pathTo = (limit) => {
    g.beginPath();
    g.moveTo(60, pts[0].y);
    let drawn = 0;
    const segs = [];
    segs.push([{ x: 60, y: pts[0].y }, { x: pts[0].x, y: pts[0].y }]);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const mx = (a.x + b.x) / 2;
      segs.push([a, { x: mx - 40, y: a.y }]);
      segs.push([{ x: mx - 40, y: a.y }, { x: mx + 40, y: b.y }]);
      segs.push([{ x: mx + 40, y: b.y }, b]);
    }
    const lens = segs.map(([a, b]) => Math.hypot(b.x - a.x, b.y - a.y));
    const total = lens.reduce((s, v) => s + v, 0);
    let target = total * limit;
    g.moveTo(segs[0][0].x, segs[0][0].y);
    for (let i = 0; i < segs.length; i++) {
      const [a, b] = segs[i];
      if (target <= 0) break;
      const f = Math.min(1, target / Math.max(lens[i], 0.001));
      g.lineTo(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
      target -= lens[i];
      drawn += lens[i];
    }
    return { total, drawn };
  };
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = 'rgba(207,214,226,0.22)';
  g.lineWidth = 6;
  pathTo(1);
  g.stroke();
  if (progress > 0) {
    g.strokeStyle = '#dfd0aa';
    g.lineWidth = 8;
    pathTo(Math.min(1, progress));
    g.stroke();
  }
  // nodes + labels
  ROUTE_NODES.forEach((n, i) => {
    const lit = progress >= (i / (ROUTE_NODES.length - 1)) - 0.001;
    const y = ROUTE_Y[i];
    g.fillStyle = lit ? n.color : '#2a3142';
    g.fillRect(n.x - 15, y - 15, 30, 30);
    g.strokeStyle = lit ? '#f4f1ea' : 'rgba(207,214,226,0.4)';
    g.lineWidth = 3;
    g.strokeRect(n.x - 15, y - 15, 30, 30);
    n.label.forEach((ln, li) => {
      T(g, surface, ln, n.x, y + 64 + li * 42, {
        size: 38,
        font: 'IBM Plex Mono',
        weight: 500,
        color: lit ? '#f4f1ea' : '#aeb6c6',
        align: 'center',
      });
    });
  });
}
