import { api, apiOrigin, maybeSignedIn } from "./lib/api.js";
import { buildCaseCheck } from "./lib/case-check.js";
import "./lib/demo-link.js";

const CASE_REF = "SYN-DEMO-0001";
const CASE_CHECK_URL = `${apiOrigin}/v1/public/cases/${CASE_REF}/explain_tolerance_findings`;

const film = document.getElementById("film");
const filmWrap = document.querySelector(".hero__film");
const controls = document.querySelector(".hero__controls");
const watchBtn = document.querySelector('[data-film="open"]');
const toggle = document.querySelector('[data-film="toggle"]');
const replay = document.querySelector('[data-film="replay"]');
const skip = document.querySelector('[data-film="skip"]');
const checkBtn = document.querySelector("[data-check-case]");
const caseResult = document.getElementById("case-result");
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

// The film hides the page while it plays, so it opens a visit once: not again on reload or Back.
const SEEN = "verdict.film-seen";
const seen = () => { try { return sessionStorage.getItem(SEEN) === "1"; } catch { return false; } };

let frozen;
let openedByVisitor = false;
let checking = false;
let checked = false;

const isFilmOpen = () => document.body.dataset.intro === "playing";

function paint() {
  const playing = !film.paused && !film.ended;
  toggle.textContent = playing ? "Pause" : "Play";
}

let leaving = false;
function closeFilm() {
  if (!isFilmOpen()) return;
  clearTimeout(frozen);
  film.pause();
  if (leaving) return; // a second Skip, or "ended" arriving while the fade is being set up
  leaving = true;
  const showPage = () => {
    leaving = false;
    const onControls = controls.contains(document.activeElement); // hiding them would drop the keyboard's place
    delete document.body.dataset.intro;
    controls.hidden = true;
    filmWrap.setAttribute("aria-hidden", "true");
    paint();
    if (openedByVisitor || onControls) watchBtn.focus();
    checkOnArrival();
  };
  // Where the browser can, the film fades to the background and the page fades in from it (landing.css).
  if (document.startViewTransition) document.startViewTransition(showPage);
  else showPage();
}

// The sample case is checked once, after the film, so the request never competes with playback.
function checkOnArrival() {
  if (!checked) void checkSampleCase();
}

// A film that does not start, or stops moving part way, must not keep the page hidden.
function expectProgress() {
  clearTimeout(frozen);
  if (!film.paused) frozen = setTimeout(closeFilm, 6000);
}

function play({ restart = false } = {}) {
  if (restart && film.readyState > 0) film.currentTime = 0;
  // Pausing before the film has started also ends up here, and must not close it.
  film.play().catch((error) => { if (error.name !== "AbortError") closeFilm(); });
  expectProgress();
}

function openFilm({ byVisitor }) {
  openedByVisitor = byVisitor;
  try { sessionStorage.setItem(SEEN, "1"); } catch { /* storage may be off */ }
  if (film.readyState === 0) { // the first time, or after a download that failed
    // Safari downloads a film even with preload="none", so the page names the files only now.
    for (const source of film.querySelectorAll("source")) source.src = source.dataset.src;
    film.load();
    film.poster = matchMedia("(max-width: 700px)").matches
      ? "media/film/mobile-start.jpg"
      : "media/film/desktop-start.jpg";
  }
  document.body.dataset.intro = "playing";
  controls.hidden = false;
  filmWrap.setAttribute("aria-hidden", "false");
  window.scrollTo({ top: 0, behavior: "instant" });
  if (byVisitor) skip.focus();
  play({ restart: true });
}

function renderCaseResult(result) {
  const wrap = document.createElement("div");

  if (result.rows.length > 0) {
    const dl = document.createElement("dl");
    for (const row of result.rows) {
      const item = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = row.label;
      const dd = document.createElement("dd");
      dd.textContent = row.value;
      item.append(dt, dd);
      dl.append(item);
    }
    wrap.append(dl);
  }

  const note = document.createElement("p");
  note.className = "hero__case-note";
  if (result.state === "held") note.classList.add("hero__case-note--held");
  else if (result.state === "agreed") note.classList.add("hero__case-note--agreed");
  note.textContent = result.note;
  wrap.append(note);

  if (result.link) {
    const link = document.createElement("a");
    link.className = "text-link hero__case-link";
    link.href = result.link.href;
    link.textContent = result.link.label;
    wrap.append(link);
  }

  caseResult.replaceChildren(wrap);
}

async function checkSampleCase() {
  if (checking) return;
  checking = true;
  checked = true;
  checkBtn.setAttribute("aria-disabled", "true"); // not "disabled": that would drop the keyboard focus
  checkBtn.textContent = "Checking the final bill…";

  try {
    const response = await fetch(CASE_CHECK_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    renderCaseResult(buildCaseCheck(payload));
  } catch {
    renderCaseResult(buildCaseCheck(null));
  } finally {
    checking = false;
    checkBtn.removeAttribute("aria-disabled");
    checkBtn.textContent = "Check the final bill";
  }
}

async function session() {
  try {
    const me = await api.me();
    if (!me?.principal_id) return;
    document.body.dataset.session = "live";
    document.querySelector("[data-enter]").textContent = "Continue to the workspace";
    document.querySelector("[data-session-note]").textContent =
      "Signed in as " + (me.display_name || "a member") + " · " + me.role.replace(/_/g, " ");
  } catch { /* The signed-out landing is available without an API session. */ }
}

film.addEventListener("playing", paint);
film.addEventListener("timeupdate", expectProgress);
film.addEventListener("pause", () => { clearTimeout(frozen); paint(); });
film.addEventListener("ended", closeFilm);
film.addEventListener("error", closeFilm);
film.querySelector("source:last-of-type").addEventListener("error", closeFilm); // none of the files loaded
watchBtn.addEventListener("click", () => openFilm({ byVisitor: true }));
toggle.addEventListener("click", () => {
  if (film.paused) play();
  else film.pause();
});
replay.addEventListener("click", () => play({ restart: true }));
skip.addEventListener("click", closeFilm);
checkBtn.addEventListener("click", checkSampleCase);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && isFilmOpen()) closeFilm();
});
reduced.addEventListener?.("change", () => { if (reduced.matches) closeFilm(); });

if (location.hash || reduced.matches || seen() || maybeSignedIn()) delete document.body.dataset.intro;
else openFilm({ byVisitor: false });
if (!isFilmOpen()) checkOnArrival();
if (maybeSignedIn()) session();
