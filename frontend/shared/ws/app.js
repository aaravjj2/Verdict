/* Entry point for both candidates. The HTML sets data-composition and this
 * module mounts the same functional workspace with that composition. */
import { loadSession, store, mountShell, setRoute, focusView, focusScreen, paint, loading, errorNotice, wireRetry, isPeer, sheet, esc } from "./core.js";
import { openScreenReads, leaveScreenReads } from "../../lib/api.js";
import { mountDemoGuide } from "./demo-guide.js";

// Each screen is fetched when it is first needed; most visits use two or three of the nine.
const files = { overview: "overview", loans: "portfolio", loan: "investigation", newloan: "newloan", tasks: "tasks", task: "tasks",
  approvals: "approvals", activity: "activity", settings: "settings", verify: "verify" };
const screen = (name) => import(`./screens/${files[name]}.js`);
let leaveCase = null; // set once the case screen has been opened

function parse() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (!parts.length) return { name: "overview", parts };
  if (parts[0] === "loans" && parts[1] === "new") return { name: "newloan", parts };
  if (parts[0] === "loans" && parts[1] && parts[2] === "estimate") return { name: "newloan", id: parts[1], parts };
  if (parts[0] === "loans" && parts[1]) return { name: "loan", id: parts[1], tab: parts[2] || "examine", parts };
  if (parts[0] === "task") return { name: "task", id: parts[1] || null, parts };
  if (parts[0] === "verify") return { name: "verify", step: parts[1] || "1", parts };
  if (["overview", "loans", "tasks", "approvals", "activity", "settings"].includes(parts[0])) {
    return { name: parts[0], parts };
  }
  return { name: "overview", parts };
}

let routing = false;

async function open(current, requestedHash) {
  let view;
  try {
    view = await screen(isPeer() ? "task" : current.name);
  } catch (error) { // the connection dropped; a browser may remember the failure until the page is loaded again
    console.error(error);
    if (location.hash !== requestedHash) return; // the visitor moved on while it downloaded; the next pass opens that screen
    paint(`<div class="page">${errorNotice({ status: 0 }, { retry: "Reload" })}</div>`);
    wireRetry(() => location.reload());
    return;
  }
  if (location.hash !== requestedHash) return; // the visitor moved on while it downloaded; the next pass opens that screen
  if (isPeer()) {
    await view.viewTask(current.id);
    return;
  }
  switch (current.name) {
    case "loans": await view.viewPortfolio(); break;
    case "loan": leaveCase = view.leaveInvestigation; await view.viewInvestigation(current.id, current.tab, current.parts[3]); break;
    case "newloan": await view.viewNewLoan(current.id); break;
    case "tasks": await view.viewTasks(); break;
    case "task": await view.viewTask(current.id); break;
    case "approvals": await view.viewApprovals(current.parts[1]); break;
    case "activity": await view.viewActivity(); break;
    case "settings": await view.viewSettings(); break;
    case "verify": await view.viewVerify(current.step); break;
    default: await view.viewOverview();
  }
}

async function route() {
  if (routing) return;
  routing = true;
  const requestedHash = location.hash;
  const from = document.activeElement;
  // No screen keeps a live subscription once another route is painted.
  leaveCase?.();
  if (isPeer() && !/^#\/task(?:\/[^/]+)?$/.test(location.hash)) history.replaceState(null, "", "#/task");
  const current = parse();
  setRoute(current.name, current.tab);
  const reads = openScreenReads();
  try {
    // The screen may never finish once the person has left it, so the next one does not wait for it.
    await Promise.race([open(current, requestedHash), reads.left]);
  } catch (error) {
    console.error(error);
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => route());
  } finally {
    reads.end();
    routing = false;
    if (location.hash === requestedHash) focusScreen(from);
    // A hash change during an in-flight render still needs its own render.
    if (location.hash !== requestedHash) await route();
  }
}

async function boot() {
  paint(`<div class="page">${loading("Opening the workspace")}</div>`);
  screen(parse().name).catch(() => {}); // fetched beside the session; route() reports a failure
  const session = await loadSession();
  if (!session) {
    if (store.mode === "signed-out") {
      location.replace(`signin.html?next=${encodeURIComponent(location.hash || "#/overview")}`);
      return;
    }
    paint(`<div class="page">${errorNotice(store.lastError, { retry: "Reload" })}</div>`);
    wireRetry(() => location.reload());
    return;
  }
  mountShell();
  if (!location.hash) history.replaceState(null, "", "#/overview");
  window.addEventListener("hashchange", () => { leaveScreenReads(); route(); });
  await route();
  focusView();
  document.documentElement.dataset.wsReady = "1";
  mountDemoGuide(); // a local synthetic demonstration only; absent everywhere else
}

boot();
