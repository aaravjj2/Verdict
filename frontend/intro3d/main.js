/* The line that was never promised.
 * Every visible thing is geometry. The whole scene is a pure function of time `t`, so pause, skip,
 * replay, reduced motion and ?t=<seconds> are all the same code path. */
import * as THREE from "./vendor/three.module.min.js";
import { FontLoader } from "./vendor/loaders/FontLoader.js";
import { TextGeometry } from "./vendor/geometries/TextGeometry.js";
import { RoundedBoxGeometry } from "./vendor/geometries/RoundedBoxGeometry.js";
import { RoomEnvironment } from "./vendor/environments/RoomEnvironment.js";
import { EffectComposer } from "./vendor/postprocessing/EffectComposer.js";
import { RenderPass } from "./vendor/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "./vendor/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "./vendor/postprocessing/OutputPass.js";

const canvas = document.getElementById("stage");
const storyNode = document.getElementById("story");
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const params = new URLSearchParams(location.search);

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
} catch {
  location.replace("../index.html");
  throw new Error("WebGL unavailable");
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050607);
scene.fog = new THREE.FogExp2(0x050607, 0.011);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.35;
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 400);
scene.add(camera);

const key = new THREE.DirectionalLight(0xfff1d6, 1.6); key.position.set(-6, 9, 8);
const rim = new THREE.DirectionalLight(0x6f8cff, 0.9); rim.position.set(8, 3, -7);
const alarm = new THREE.PointLight(0xff3b2a, 0, 30, 1.6);
scene.add(key, rim, alarm, new THREE.AmbientLight(0x223040, 0.6));

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.5, 0.55, 0.82);
composer.addPass(bloom);
composer.addPass(new OutputPass());

/* ── helpers ─────────────────────────────────────────────────────────────── */
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ramp = (t, a, b) => clamp((t - a) / (b - a));
const ease = (x) => x * x * (3 - 2 * x);
const out = (x) => 1 - Math.pow(1 - x, 3);
const back = (x) => 1 + 2.7 * Math.pow(x - 1, 3) + 1.7 * Math.pow(x - 1, 2);
const lerp = THREE.MathUtils.lerp;

const GOLD = 0xd9b77a, IVORY = 0xece6d8, RED = 0xff4b36, INK = 0x0e1216, GREEN = 0x8fd6a8;
const metal = (color, o = {}) => new THREE.MeshStandardMaterial({ color, metalness: 0.9, roughness: 0.28, ...o });
const matte = (color, o = {}) => new THREE.MeshStandardMaterial({ color, metalness: 0.1, roughness: 0.7, ...o });
const glow = (color, i = 1.4) => new THREE.MeshStandardMaterial({ color: 0x000000, emissive: color, emissiveIntensity: i });
const box = (w, h, d, material, r = 0.06) => new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, Math.min(r, d / 2.1, h / 2.1)), material);
const group = (...children) => { const g = new THREE.Group(); if (children.length) g.add(...children); return g; };

const loader = new FontLoader();
const load = (name) => loader.loadAsync(new URL(`fonts/${name}.typeface.json`, import.meta.url).href);
const [serif, serifBold, mono] = await Promise.all([load("gentilis_regular"), load("gentilis_bold"), load("droid_sans_mono_regular")]);

/* Extruded, centred text. Wraps at `max` world units; its group exposes `fade(0..1)`. */
function text(str, size, { font = serif, color = IVORY, emissive = 0.55, max = Infinity, depth = size * 0.16, align = 0 } = {}) {
  const material = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: emissive,
    metalness: 0.35, roughness: 0.45, transparent: true, fog: false });
  const geometry = (s) => {
    const g = new TextGeometry(s, { font, size, depth, curveSegments: 5, bevelEnabled: true,
      bevelThickness: size * 0.018, bevelSize: size * 0.012, bevelSegments: 1 });
    g.computeBoundingBox();
    return g;
  };
  const width = (g) => g.boundingBox.max.x - g.boundingBox.min.x;
  const lines = [];
  let line = "";
  for (const word of str.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && width(geometry(next)) > max) { lines.push(line); line = word; } else line = next;
  }
  lines.push(line);
  const g = group();
  lines.forEach((l, i) => {
    const geo = geometry(l);
    const w = width(geo);
    geo.translate(-geo.boundingBox.min.x - w / 2 + align * w / 2, -size / 2, 0);
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.y = ((lines.length - 1) / 2 - i) * size * 1.45;
    g.add(mesh);
  });
  g.userData.height = lines.length * size * 1.45;
  g.fade = (a) => { material.opacity = a; g.visible = a > 0.01; };
  return g;
}

/* ── the world ───────────────────────────────────────────────────────────── */
const world = group();
scene.add(world);

const floor = new THREE.GridHelper(160, 80, 0x2a2418, 0x14171a);
floor.position.y = -11;
world.add(floor);

const dustGeometry = new THREE.BufferGeometry();
{
  const n = 900, p = new Float32Array(n * 3);
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) p.set([(rand() - 0.5) * 60, (rand() - 0.5) * 36, (rand() - 0.5) * 50], i * 3);
  dustGeometry.setAttribute("position", new THREE.BufferAttribute(p, 3));
}
const dust = new THREE.Points(dustGeometry, new THREE.PointsMaterial({ color: GOLD, size: 0.05, transparent: true, opacity: 0.55 }));
world.add(dust);

/* The two documents */
const FEES = [
  ["Origination", "$3,500.00", "$3,500.00"],
  ["Underwriting", "$1,150.68", "$1,150.68"],
  ["Appraisal", "$650.00", "$650.00"],
  ["Processing", null, "$495.00"],
];
function documentSlab(title, column) {
  const g = group();
  g.add(box(4.5, 5.8, 0.22, metal(INK, { roughness: 0.42, metalness: 0.75 }), 0.1));
  const edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(4.56, 5.86, 0.24)),
    new THREE.LineBasicMaterial({ color: GOLD, transparent: true, opacity: 0.55 }));
  g.add(edge);
  const head = text(title, 0.27, { font: serifBold, color: GOLD });
  head.position.set(0, 2.38, 0.14);
  g.add(head);
  const rows = FEES.map((fee, i) => {
    const row = group();
    const amount = fee[column];
    const bar = box(3.9, 0.84, 0.14, amount ? matte(0x1b2229) : matte(0x0a0c0e, { transparent: true, opacity: 0.5 }));
    row.add(bar);
    const name = text(fee[0], 0.22, { color: amount ? IVORY : 0x6c6f73, align: 1 });
    name.position.set(-1.75, 0.13, 0.09);
    const value = text(amount || "not on estimate", amount ? 0.24 : 0.17, { font: mono, color: amount ? IVORY : 0x6c6f73, align: -1, emissive: 0.4 });
    value.position.set(1.75, -0.17, 0.09);
    row.add(name, value);
    row.position.set(0, 1.45 - i * 1.02, 0.18);
    row.userData = { bar, name, value };
    g.add(row);
    return row;
  });
  g.userData.rows = rows;
  return g;
}
const estimate = documentSlab("LOAN ESTIMATE", 1);
const disclosure = documentSlab("CLOSING DISCLOSURE", 2);
world.add(estimate, disclosure);

const beams = FEES.slice(0, 3).map(() => {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 1, 8), glow(GOLD, 2));
  world.add(m);
  return m;
});
function span(mesh, from, to, amount) {
  const dir = new THREE.Vector3().subVectors(to, from);
  const len = dir.length() * amount;
  mesh.visible = len > 0.01;
  mesh.scale.set(1, len, 1);
  mesh.position.copy(from).addScaledVector(dir.normalize(), len / 2);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
}

/* The protagonist, and its smaller companion */
function ingot(label, value, w) {
  const body = box(w, 0.9, 0.46, new THREE.MeshStandardMaterial({ color: 0x55120c, emissive: RED, emissiveIntensity: 0.55, metalness: 0.6, roughness: 0.25 }), 0.12);
  const a = text(label, 0.2, { color: IVORY, emissive: 0.7 }); a.position.set(0, 0.19, 0.27);
  const b = text(value, 0.3, { font: mono, color: IVORY, emissive: 0.7 }); b.position.set(0, -0.18, 0.27);
  const g = group(body, a, b);
  g.userData = { body, label: a, value: b };
  return g;
}
const stray = ingot("Processing fee", "+$495.00", 3.9);
const excess = ingot("Over the 10% cap", "+$120.00", 3.1);
world.add(stray, excess);

/* The hold: two heavy rings that close on the file */
const hold = group();
const ringMaterial = new THREE.MeshStandardMaterial({ color: 0x3a0f0b, emissive: RED, emissiveIntensity: 0.5, metalness: 0.95, roughness: 0.22 });
const ringA = new THREE.Mesh(new THREE.TorusGeometry(6.1, 0.14, 20, 160), ringMaterial);
const ringB = new THREE.Mesh(new THREE.TorusGeometry(6.5, 0.05, 12, 160), ringMaterial);
const teeth = group();
for (let i = 0; i < 48; i++) {
  const tooth = box(0.12, 0.42, 0.2, ringMaterial, 0.03);
  const a = (i / 48) * Math.PI * 2;
  tooth.position.set(Math.cos(a) * 6.3, Math.sin(a) * 6.3, 0);
  tooth.rotation.z = a - Math.PI / 2;
  teeth.add(tooth);
}
hold.add(ringA, ringB, teeth);
world.add(hold);
const total = group(text("$615.00", 1.15, { font: mono, color: 0xff8a75, emissive: 0.75 }), text("HELD", 0.62, { font: serifBold, color: 0xff8a75, emissive: 0.75 }));
total.children[1].position.y = -1.15;
world.add(total);

/* The outside witness */
const witness = group();
const crystal = new THREE.Mesh(new THREE.IcosahedronGeometry(1.05, 0), metal(0x9fc6ff, { roughness: 0.08, metalness: 1, flatShading: true }));
const halo = new THREE.Mesh(new THREE.TorusGeometry(1.6, 0.025, 8, 80), glow(0x8fb8ff, 1.6));
const witnessName = text("INSURER", 0.34, { font: serifBold, color: 0xbcd6ff });
witnessName.position.y = -2.2;
witness.add(crystal, halo, witnessName);
const wire = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 1, 8), glow(0x8fb8ff, 2.2));
const binder = group(box(1.5, 1.05, 0.3, metal(0x9fc6ff, { roughness: 0.3 })), text("BINDER", 0.21, { font: serifBold, color: INK, emissive: 0 }));
binder.children[1].position.z = 0.18;
world.add(witness, wire, binder);

/* Two people, two keys */
function keyRing(color, name) {
  const g = group();
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1.45, 0.2, 24, 90), metal(color, { emissive: color, emissiveIntensity: 0.08 }));
  const inner = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.06, 12, 60), metal(color));
  const bit = box(0.3, 1.2, 0.3, metal(color));
  bit.position.y = 0.25;
  const turning = group(ring, inner, bit);
  const label = text(name, 0.34, { font: serifBold, color });
  label.position.y = -2.15;
  g.add(turning, label);
  g.userData = { turning, ring, label };
  return g;
}
const closer = keyRing(GOLD, "PROPOSES");
const approver = keyRing(IVORY, "APPROVES");
world.add(closer, approver);

/* The record */
const chain = group();
const LINKS = ["estimate", "disclosure", "finding", "evidence", "proposal", "approval"];
const links = LINKS.map((name, i) => {
  const link = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.15, 16, 48), metal(GOLD));
  link.scale.x = 1.35;
  if (i % 2) link.rotation.x = Math.PI / 2.4;
  const label = text(name, 0.22, { color: IVORY });
  chain.add(link, label);
  return { link, label };
});
world.add(chain);

/* The credit that makes it right */
const credit = ingot("Lender credit", "$615.00", 3.9);
credit.userData.body.material = metal(GOLD, { emissive: GOLD, emissiveIntensity: 0.18 });
credit.userData.label.children[0].material.color.set(INK);
credit.userData.label.children[0].material.emissive.set(INK);
credit.userData.value.children[0].material.color.set(INK);
credit.userData.value.children[0].material.emissive.set(INK);
world.add(credit);

/* ── story ───────────────────────────────────────────────────────────────── */
const CHAPTERS = [
  { at: 0, line: "Every home closes on two documents.", note: "One is the promise. One is the bill." },
  { at: 9, line: "They are supposed to agree.", note: "Verdict compares them to the cent." },
  { at: 18, line: "One line was never promised.", note: "A $495 fee, new on the closing disclosure." },
  { at: 28, line: "So the file is held.", note: "$495 new fee, plus $120 over the ten percent cap." },
  { at: 40, line: "Proof, not promises.", note: "An outsider answers one question, and sees nothing else." },
  { at: 50, line: "No one approves their own work.", note: "One person proposes. Another decides." },
  { at: 61, line: "Every step leaves a link.", note: "A hash-chained record anyone on the file can verify." },
  { at: 70, line: "Now the record agrees.", note: "The $615 credit is recorded. Nothing is released." },
  { at: 82, line: "", note: "" },
];
const END = 90, FINAL = 82;
const STILLS = [8, 16.5, 26, 38, 48.5, 59, 68, 79, 89];

let portrait = false, captions = [], finale;
function buildCaptions() {
  [...captions.flatMap((c) => [c.line, c.note]), finale?.node].filter(Boolean).forEach((n) => {
    n.removeFromParent();
    n.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
  });
  const max = portrait ? 8.4 : 17;
  captions = CHAPTERS.slice(0, -1).map((c) => {
    const line = text(c.line, portrait ? 0.68 : 0.74, { font: serif, max, emissive: 0.32, depth: 0.07 });
    const note = text(c.note, portrait ? 0.36 : 0.34, { color: GOLD, max, emissive: 0.4, depth: 0.03 });
    hud.add(line, note);
    return { line, note };
  });
  const mark = text("VERDICT", portrait ? 1.45 : 2.3, { font: serifBold, color: GOLD, emissive: 0.4, depth: 0.55 });
  const motto = text("The figures either agree, or they are held.", portrait ? 0.46 : 0.52, { max });
  motto.position.y = portrait ? -1.9 : -2.2;
  const small = text("Synthetic demonstration. No real loan, no funds released.", 0.22, { color: 0x8c8f93, max });
  small.position.y = portrait ? -3.4 : -3.25;
  finale = { node: group(mark, motto, small), mark, motto, small };
  world.add(finale.node);
}

/* ── controls, in the world and fixed to the camera ──────────────────────── */
const hud = group();
camera.add(hud);
function button(label, action, { w = 1.1, primary = false } = {}) {
  const face = box(w, 0.34, 0.08, primary ? metal(GOLD, { emissive: GOLD, emissiveIntensity: 0.25 }) : metal(0x171c21, { roughness: 0.45 }), 0.04);
  const t = text(label, 0.13, { font: serifBold, color: primary ? INK : IVORY, emissive: primary ? 0 : 0.5, depth: 0.02 });
  t.position.z = 0.06;
  const g = group(face, t);
  g.userData = { action, face, label };
  face.userData.button = g;
  return g;
}
let playing = !reduced, soundOn = false, now = 0;
const skip = button("SKIP", () => seek(FINAL + 6));
const pause = button("PAUSE", () => setPlaying(!playing));
const play = button("PLAY", () => setPlaying(!playing));
const nextStill = button("NEXT", () => seek(STILLS.find((s) => s > now + 0.1) ?? END));
const sound = button("SOUND", () => toggleSound(), { w: 1.25 });
const soundMark = new THREE.Mesh(new THREE.SphereGeometry(0.04, 12, 12), glow(GREEN, 2));
soundMark.position.set(0.5, 0, 0.09);
sound.add(soundMark);
const enter = button("ENTER THE WORKSPACE", () => location.assign("../signin.html"), { w: 2.5, primary: true });
const replay = button("REPLAY", () => { seek(0); setPlaying(!reduced); });
const progress = box(1, 0.018, 0.02, glow(GOLD, 1.2), 0.008);
hud.add(skip, pause, play, nextStill, sound, enter, replay, progress);

const HUD_Z = 8;
let view = { w: 1, h: 1 };
function layoutHud() {
  view.h = 2 * HUD_Z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  view.w = view.h * camera.aspect;
  const s = portrait ? Math.min(view.w / 4.6, view.h / 9) : view.h / 6.4;
  hud.position.z = -HUD_Z;
  for (const b of [skip, pause, play, nextStill, sound, enter, replay]) b.scale.setScalar(s);
  const y = -view.h / 2 + 0.34 * s;
  skip.position.set(view.w / 2 - 0.72 * s, y, 0);
  pause.position.set(-view.w / 2 + 0.72 * s, y, 0);
  play.position.copy(pause.position);
  nextStill.position.copy(pause.position);
  sound.position.set(-view.w / 2 + 2.02 * s, y, 0);
  enter.position.set(0, y + 1.05 * s, 0);
  replay.position.set(0, y + 0.55 * s, 0);
  progress.position.set(0, -view.h / 2 + 0.06 * s, 0);
}

const buttons = () => hud.children.filter((c) => c.userData.action && c.visible);
const ray = new THREE.Raycaster(), pointer = new THREE.Vector2(9, 9);
function pick(event) {
  pointer.set((event.clientX / canvas.clientWidth) * 2 - 1, -(event.clientY / canvas.clientHeight) * 2 + 1);
  scene.updateMatrixWorld();
  ray.setFromCamera(pointer, camera);
  return ray.intersectObjects(buttons().map((b) => b.userData.face), false)[0]?.object.userData.button;
}
canvas.addEventListener("pointermove", (e) => { canvas.style.cursor = pick(e) ? "pointer" : "default"; });
canvas.addEventListener("pointerup", (e) => pick(e)?.userData.action());
let focus = -1;
canvas.addEventListener("keydown", (e) => {
  if (e.key === " ") { e.preventDefault(); if (reduced) nextStill.userData.action(); else setPlaying(!playing); }
  else if (e.key === "Escape") skip.userData.action();
  else if (e.key === "ArrowRight") nextStill.userData.action();
  else if (e.key === "ArrowLeft") seek([...STILLS].reverse().find((s) => s < now - 0.5) ?? 0);
  else if (e.key === "Tab") {
    const list = buttons();
    const next = focus + (e.shiftKey ? -1 : 1);
    if (next < 0 || next >= list.length) { focus = -1; return; }
    e.preventDefault();
    focus = next;
    storyNode.textContent = `${list[focus].userData.label} button. Press Enter.`;
  } else if (e.key === "Enter") (buttons()[focus] || (now >= FINAL ? enter : null))?.userData.action();
});
canvas.focus();

/* ── sound: synthesised, off until asked for ─────────────────────────────── */
let audio, master, lastChapter = -1;
function toggleSound() {
  soundOn = !soundOn;
  if (!audio) {
    audio = new AudioContext();
    master = audio.createGain();
    master.gain.value = 0;
    master.connect(audio.destination);
    for (const [f, g] of [[55, 0.5], [82.4, 0.25], [110.3, 0.12]]) {
      const o = audio.createOscillator(), v = audio.createGain();
      o.frequency.value = f; v.gain.value = g;
      o.connect(v).connect(master); o.start();
    }
  }
  audio.resume();
  master.gain.linearRampToValueAtTime(soundOn ? 0.16 : 0, audio.currentTime + 0.6);
}
function strike(chapter) {
  if (!soundOn || !audio) return;
  const o = audio.createOscillator(), v = audio.createGain();
  o.type = "triangle";
  o.frequency.value = [220, 247, 155, 110, 294, 330, 370, 440, 440][chapter];
  v.gain.setValueAtTime(0.22, audio.currentTime);
  v.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 2.6);
  o.connect(v).connect(audio.destination);
  o.start(); o.stop(audio.currentTime + 2.7);
}

/* ── time → picture ──────────────────────────────────────────────────────── */
/* Camera shots: centre of interest, the width and height that must stay in frame, and an orbit. */
const shot = (x, y, w, h, yaw = 0, pitch = 0) => ({ x, y, w, h, yaw, pitch });
const SHOTS = () => portrait ? [
  shot(0, 0.4, 9.6, 19, -0.3, 0.05), shot(0, 0.4, 8.6, 18, 0.06), shot(0, 0.5, 8.6, 20, 0.2),
  shot(0, 0, 10, 21, 0), shot(0, 0, 9, 19, -0.12), shot(0, 0, 9, 17, 0.1),
  shot(0, 0, 9, 17, -0.15), shot(0, 0.2, 9.6, 19, 0), shot(0, -0.3, 9.4, 14, 0),
] : [
  shot(0, 0.5, 17, 11.5, -0.42, 0.1), shot(0, 0.5, 13.5, 10.6, 0.05), shot(0.8, 0.1, 12.5, 9.8, 0.3, -0.02),
  shot(0, 0.2, 17.5, 14, 0, 0.03), shot(0, 0.3, 20, 11.5, -0.18, 0.05), shot(0, 0.2, 13, 10, 0.14),
  shot(0, 0.3, 14, 10, -0.22, 0.12), shot(0, 0.2, 14.5, 12.4, 0.04), shot(0, -0.4, 14, 9, 0),
];

const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
function update(t) {
  const c = CHAPTERS.findLastIndex((ch) => t >= ch.at);
  const local = t - CHAPTERS[c].at;

  /* camera */
  const shots = SHOTS(), a = shots[Math.max(0, c - 1)], b = shots[c];
  const m = reduced ? 1 : ease(ramp(local, 0, 3.2));
  const s = Object.fromEntries(Object.keys(b).map((k) => [k, lerp(a[k], b[k], m)]));
  const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const dist = Math.max(s.h / 2 / tan, s.w / 2 / (tan * camera.aspect));
  const yaw = s.yaw + (reduced ? 0 : Math.sin(t * 0.21) * 0.035);
  camera.position.set(s.x + Math.sin(yaw) * dist, s.y + s.pitch * dist, Math.cos(yaw) * dist);
  camera.lookAt(s.x, s.y, 0);
  scene.fog.density = 0.2 / dist;
  dust.rotation.y = reduced ? 0 : t * 0.012;

  /* documents */
  const rise = out(ramp(t, 0.3, 5));
  const aside = ease(ramp(t, 32.6, 34.6)) - ease(ramp(t, 70, 73));   // they step back while others act
  const gone = ease(ramp(t, FINAL - 0.6, FINAL + 1.6));
  const home = portrait ? [v3(0, 3.25, 0), v3(0, -3.0, 0)] : [v3(-3.35, -0.2, 0), v3(3.35, -0.2, 0)];
  [estimate, disclosure].forEach((doc, i) => {
    const side = i ? 1 : -1;
    doc.position.copy(home[i]);
    doc.position.y -= (1 - rise) * 13;
    doc.position.x += side * aside * (portrait ? 14 : 16);
    doc.position.z = -aside * 9 - gone * 70;
    doc.rotation.y = -side * ((1 - rise) * 1.4 + 0.07 + aside * 0.25);
    doc.scale.setScalar(portrait ? 0.95 : 1);
    doc.visible = gone < 0.98 && aside < 0.96;
    doc.userData.rows.forEach((row, r) => {
      const k = out(ramp(t, 3.6 + r * 0.55 + i * 0.25, 5.4 + r * 0.55 + i * 0.25));
      row.position.z = 0.18 + (1 - k) * 5;
      row.visible = k > 0.01;
      row.scale.setScalar(Math.max(0.001, k));
    });
  });
  world.updateMatrixWorld(true);

  beams.forEach((beam, r) => {
    const k = out(ramp(t, 12 + r * 0.9, 13.4 + r * 0.9)) * (1 - ramp(t, 39, 40)) + ramp(t, 75 + r * 0.3, 76 + r * 0.3) * (1 - gone);
    const from = estimate.localToWorld(v3(portrait ? 2.05 : 2.0, 1.45 - r * 1.02, 0.25));
    const to = disclosure.localToWorld(v3(portrait ? 2.05 : -2.0, 1.45 - r * 1.02, 0.25));
    if (portrait) { from.x += 0.1 + r * 0.12; to.x += 0.1 + r * 0.12; }
    span(beam, from, to, clamp(k) * (1 - clamp(aside * 4)));
  });

  /* the unpromised line leaves the page and demands attention */
  const emerge = back(ramp(t, 18.6, 21.2));
  const slot = disclosure.localToWorld(v3(0, 1.45 - 3 * 1.02, 0.45));
  const spot = portrait ? v3(0, -7.0, 2.2) : v3(2.6, -2.1, 3.2);
  const rest = portrait ? v3(0, -7.0, 1) : v3(2.2, -3.6, 1.6);
  stray.position.lerpVectors(slot, spot, emerge);
  stray.position.lerp(rest, ease(ramp(t, 28, 31)));
  stray.visible = t > 18.6 && t < 76 && (t < 42 || t > 70.3);
  stray.scale.setScalar(1 + 0.12 * Math.max(0, emerge - 0.5) + (reduced ? 0 : Math.sin(t * 5) * 0.012 * ramp(t, 21, 22) * (1 - ramp(t, 70, 72))));
  disclosure.userData.rows[3].visible = t > 3.6 + 3 * 0.55 && (t < 18.6 || t > 74);
  const made = ramp(t, 74, 75.5);
  const fixed = disclosure.userData.rows[3].userData.bar.material;
  fixed.color.set(0x1b2229).lerp(new THREE.Color(0x4a3a1c), made);

  const second = back(ramp(t, 29.4, 31.4));
  excess.visible = t > 29.4 && t < 76 && (t < 42 || t > 70.3);
  excess.position.lerpVectors(v3(portrait ? 0 : 8, portrait ? -12 : -3.6, 1.6), portrait ? v3(0, -8.35, 1) : v3(-2.0, -3.6, 1.6), second);
  if (!portrait && t > 28) stray.position.x = lerp(stray.position.x, 2.2, ease(ramp(t, 28, 31)));
  const away = ease(ramp(t, 40, 42.5)) - ease(ramp(t, 70, 72));
  [stray, excess].forEach((o) => { o.position.y -= away * 1.6; o.position.z -= away * 6; });
  const absorbed = ease(ramp(t, 73.6, 75.4));
  stray.position.lerp(slot, absorbed);
  excess.position.lerp(slot, absorbed);
  if (absorbed > 0.9) { stray.visible = false; excess.visible = false; }

  /* the hold closes, stays, then opens */
  const shut = out(ramp(t, 31, 33.2)), release = ease(ramp(t, 75.5, 79));
  hold.visible = t > 31 && release < 0.99;
  hold.scale.setScalar(0.9 * (lerp(2.6, 1, shut) + release * 2.2));
  if (portrait) hold.scale.y *= 1.35;
  hold.position.set(0, -0.2, -0.9 - aside * 9);
  teeth.rotation.z = reduced ? 0 : (shut - 1) * 1.6 + t * 0.03;
  ringB.rotation.z = -teeth.rotation.z;
  ringMaterial.emissive.set(RED).lerp(new THREE.Color(GOLD), made);
  ringMaterial.color.set(0x3a0f0b).lerp(new THREE.Color(0x6a5528), made);
  alarm.intensity = 40 * ramp(t, 19, 21) * (1 - made);
  alarm.position.set(stray.position.x, stray.position.y + 0.5, stray.position.z + 1.5);

  const sum = back(ramp(t, 33, 34.6)) * (1 - ramp(t, 39, 40));
  total.visible = sum > 0.01;
  total.scale.setScalar(Math.max(0.001, sum) * 0.85);
  total.position.set(0, portrait ? 0.5 : 0.35, 2.4);
  /* witness */
  const w = out(ramp(t, 40.3, 42.8)) * (1 - ease(ramp(t, 49.4, 50.6)));
  witness.visible = w > 0.01;
  witness.position.set(portrait ? 0 : lerp(16, 6.2, w), portrait ? lerp(14, 3, w) : 0.4, 0);
  crystal.rotation.set(t * 0.4, t * 0.55, 0);
  halo.rotation.x = Math.PI / 2.3 + Math.sin(t) * 0.12;
  const dock = portrait ? v3(0, -2.4, 0.8) : v3(-2.6, 0.3, 0.8);
  const source = witness.position.clone().add(v3(portrait ? 0 : -1.3, portrait ? -2.7 : 0, 0));
  const reach = out(ramp(t, 43, 44.6)) * (1 - ramp(t, 49, 49.8));
  span(wire, source, dock, reach);
  const travel = ease(ramp(t, 44.4, 47.4));
  binder.visible = t > 44.4 && t < 50.4;
  binder.position.lerpVectors(source, dock, travel);
  binder.rotation.y = (1 - travel) * Math.PI * 2;
  binder.scale.setScalar(Math.max(0.001, (1 + 0.25 * back(ramp(t, 47.4, 48.4))) * (1 - ramp(t, 49.4, 50.4))));

  /* two keys */
  const kin = out(ramp(t, 50.3, 52.3)) * (1 - ease(ramp(t, 60.2, 61.4)));
  [closer, approver].forEach((k, i) => {
    const side = i ? 1 : -1;
    k.visible = kin > 0.01;
    k.position.set(portrait ? 0 : side * lerp(14, 3, kin), portrait ? side * -lerp(14, 2.9, kin) : 0.1, 1);
    const turn = ease(ramp(t, 52.6 + i * 3, 54.2 + i * 3));
    k.userData.turning.rotation.z = (1 - turn) * side * 2.2;
    k.userData.turning.rotation.y = reduced ? 0 : Math.sin(t * 0.8 + i) * 0.18;
    k.userData.ring.material.emissiveIntensity = 0.06 + 0.55 * turn;
  });

  /* chain */
  chain.visible = t > 61 && t < 71.5;
  const leave = ease(ramp(t, 70, 71.5));
  links.forEach(({ link, label }, i) => {
    const k = back(ramp(t, 61.4 + i * 0.85, 62.6 + i * 0.85));
    const u = i - (links.length - 1) / 2;
    const pos = portrait ? v3(-0.6, -u * 1.45, 1) : v3(u * 1.5, -0.2 + Math.cos(u * 0.6) * 0.5, 1 - Math.abs(u) * 0.3);
    link.position.copy(pos).add(v3(0, (1 - k) * 6 - leave * 14, 0));
    link.scale.set(1.35 * Math.max(0.001, k), Math.max(0.001, k), Math.max(0.001, k));
    link.rotation.z = portrait ? Math.PI / 2 : 0;
    link.rotation.y = reduced ? 0 : Math.sin(t * 0.9 + i) * 0.12;
    label.position.copy(link.position).add(portrait ? v3(2.1, 0, 0) : v3(0, i % 2 ? 1.25 : -1.25, 0));
    label.fade(clamp(k) * (1 - leave));
  });

  /* the credit arrives and fills the gap */
  const fly = ease(ramp(t, 71.5, 74));
  credit.visible = t > 71.5 && t < 74.6;
  credit.position.lerpVectors(portrait ? v3(0, 12, 4) : v3(-9, 6, 4), slot, fly);
  credit.rotation.y = (1 - fly) * 1.8;

  /* words */
  const k = portrait ? Math.min(view.w / 9.4, view.h / 19) : Math.min(view.w / 20, view.h / 11.25);
  captions.forEach((cap, i) => {
    const start = CHAPTERS[i].at, end = CHAPTERS[i + 1].at;
    const inK = out(ramp(t, start + 0.5, start + 1.9)), outK = ramp(t, end - 0.7, end);
    const alpha = t >= start && t < end ? inK * (1 - outK) : 0;
    cap.line.fade(alpha);
    cap.note.fade(alpha * ramp(t, start + 1.6, start + 2.6));
    cap.line.scale.setScalar(k);
    cap.note.scale.setScalar(k);
    const top = view.h / 2 - 0.45 * k;
    cap.line.position.set(0, top - cap.line.userData.height * k / 2 - (1 - inK) * 0.3 * k, 0);
    cap.note.position.set(0, top - (cap.line.userData.height + cap.note.userData.height / 2 + 0.12) * k, 0);
    cap.line.rotation.x = (1 - inK) * -0.9;
  });
  const f = ramp(t, FINAL, FINAL + 2.2);
  finale.node.visible = f > 0;
  finale.node.position.set(0, portrait ? 1.4 : 0.9, 0);
  finale.mark.position.z = (1 - out(f)) * -40;
  finale.mark.rotation.y = reduced ? 0 : Math.sin(t * 0.35) * 0.09;
  finale.mark.fade(f);
  finale.motto.fade(ramp(t, FINAL + 1.8, FINAL + 3));
  finale.small.fade(ramp(t, FINAL + 3, FINAL + 4));

  /* controls */
  const done = t >= FINAL + 3;
  enter.visible = replay.visible = done;
  skip.visible = t < FINAL;
  pause.visible = !reduced && !done && playing;
  play.visible = !reduced && !done && !playing;
  nextStill.visible = reduced && !done;
  soundMark.visible = soundOn;
  progress.scale.x = Math.max(0.001, (view.w * 0.96) * clamp(t / END));
  progress.position.x = -view.w * 0.48 + progress.scale.x / 2;
  const list = buttons();
  for (const bt of [skip, pause, play, nextStill, sound, enter, replay]) bt.position.z = list[focus] === bt ? 0.25 : 0;

  if (c !== lastChapter) {
    lastChapter = c;
    strike(c);
    storyNode.textContent = c < CHAPTERS.length - 1
      ? `${CHAPTERS[c].line} ${CHAPTERS[c].note}`
      : "Verdict. The figures either agree, or they are held. Synthetic demonstration. Press Enter for the workspace.";
  }
  document.body.dataset.chapter = String(c);
}

/* ── loop ────────────────────────────────────────────────────────────────── */
function render() { update(now); composer.render(); }
function seek(t) { now = clamp(t, 0, END); focus = -1; render(); }
function setPlaying(value) { playing = value; render(); }

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(w, h);
  const wasPortrait = portrait;
  portrait = w / h < 0.85;
  if (!captions.length || wasPortrait !== portrait) buildCaptions();
  layoutHud();
  render();
}
addEventListener("resize", resize);

const asked = Number(params.get("t"));
now = params.has("t") && Number.isFinite(asked) ? clamp(asked, 0, END) : reduced ? STILLS[0] : 0;
if (params.has("t")) playing = false;
resize();
document.body.dataset.ready = "1";

let last = performance.now();
renderer.setAnimationLoop((stamp) => {
  const dt = Math.min(0.25, Math.max(0, (stamp - last) / 1000));
  last = stamp;
  if (!playing || document.hidden) return;
  now = Math.min(END, now + dt);
  render();
});
