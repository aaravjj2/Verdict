import { api, maybeSignedIn } from "./lib/api.js";
import "./lib/demo-link.js";

const film = document.getElementById("film");
const toggle = document.querySelector('[data-film="toggle"]');
const replay = document.querySelector('[data-film="replay"]');
const skip = document.querySelector('[data-film="skip"]');
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

let startup;
let visitorControlledFilm = false;

// The film hides the page while it plays, so it opens the visit once: not again on reload or Back.
const SEEN = "verdict.film-seen";
const seen = () => { try { return sessionStorage.getItem(SEEN) === "1"; } catch { return false; } };

function paint() {
  const playing = !film.paused && !film.ended;
  toggle.textContent = playing ? "Pause" : "Play";
  toggle.setAttribute("aria-pressed", String(playing));
}

function settle() {
  clearTimeout(startup);
  document.body.dataset.intro = "settled";
  try { sessionStorage.setItem(SEEN, "1"); } catch { /* storage may be off */ }
  film.pause();
  paint();
}

function play({ restart = false } = {}) {
  if (reduced.matches) return settle();
  if (restart) film.currentTime = 0;
  document.body.dataset.intro = "playing";
  if (restart) window.scrollTo({ top: 0, behavior: "instant" });
  clearTimeout(startup);
  startup = setTimeout(settle, 6000);
  film.play().catch(settle);
}

async function session() {
  try {
    const me = await api.me();
    if (!me?.principal_id) return;
    document.body.dataset.session = "live";
    document.querySelector("[data-enter]").textContent = "Continue to the workspace";
    document.querySelector("[data-session-note]").textContent =
      "Signed in as " + (me.display_name || "a member") + " · " + me.role.replace(/_/g, " ");
    if (!visitorControlledFilm) settle();
  } catch { /* The signed-out landing is available without an API session. */ }
}

film.addEventListener("playing", () => { clearTimeout(startup); paint(); });
film.addEventListener("pause", paint);
film.addEventListener("ended", settle);
film.addEventListener("error", settle);
toggle.addEventListener("click", () => {
  visitorControlledFilm = true;
  if (document.body.dataset.intro === "settled") play({ restart: true });
  else if (film.paused) play();
  else film.pause();
});
replay.addEventListener("click", () => { visitorControlledFilm = true; play({ restart: true }); });
skip.addEventListener("click", () => { visitorControlledFilm = true; settle(); });
document.querySelector(".skip").addEventListener("click", () => { visitorControlledFilm = true; settle(); });
document.addEventListener("keydown", (event) => { if (event.key === "Escape") settle(); });
reduced.addEventListener?.("change", () => { if (reduced.matches) settle(); });

if (matchMedia("(max-width: 700px)").matches) film.poster = "dossier/assets/film/mobile-start.jpg";
if (location.hash || reduced.matches || seen()) settle();
else play();
if (maybeSignedIn()) session();
