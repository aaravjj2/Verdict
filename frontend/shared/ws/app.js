/* Entry point for both candidates. The HTML sets data-composition and this
 * module mounts the same functional workspace with that composition. */
import { loadSession, store, mountShell, setRoute, focusView, paint, loading, errorNotice, wireRetry, isPeer, sheet, esc } from "./core.js";
import { viewOverview } from "./screens/overview.js";
import { viewPortfolio } from "./screens/portfolio.js";
import { viewInvestigation, leaveInvestigation } from "./screens/investigation.js";
import { viewApprovals } from "./screens/approvals.js";
import { viewSettings } from "./screens/settings.js";
import { viewActivity } from "./screens/activity.js";
import { viewTasks, viewTask } from "./screens/tasks.js";
import { viewNewLoan } from "./screens/newloan.js";
import { viewVerify } from "./screens/verify.js";
import { mountDemoGuide } from "./demo-guide.js";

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

async function route() {
  if (routing) return;
  routing = true;
  const requestedHash = location.hash;
  // No screen keeps a live subscription once another route is painted.
  leaveInvestigation();
  const current = parse();
  setRoute(current.name);
  try {
    if (isPeer()) {
      await viewTask(current.id);
      return;
    }
    switch (current.name) {
      case "overview": await viewOverview(); break;
      case "loans": await viewPortfolio(); break;
      case "loan": await viewInvestigation(current.id, current.tab, current.parts[3]); break;
      case "newloan": await viewNewLoan(current.id); break;
      case "tasks": await viewTasks(); break;
      case "task": await viewTask(current.id); break;
      case "approvals": await viewApprovals(current.parts[1]); break;
      case "activity": await viewActivity(); break;
      case "settings": await viewSettings(); break;
      case "verify": await viewVerify(current.step); break;
      default: await viewOverview();
    }
  } catch (error) {
    console.error(error);
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => route());
  } finally {
    routing = false;
    // A hash change during an in-flight render still needs its own render.
    if (location.hash !== requestedHash) await route();
  }
}

async function boot() {
  paint(`<div class="page">${loading("Opening the workspace")}</div>`);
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
  if (session.peer && !location.hash.startsWith("#/task")) history.replaceState(null, "", "#/task");
  window.addEventListener("hashchange", route);
  await route();
  focusView();
  document.documentElement.dataset.wsReady = "1";
  mountDemoGuide(); // a local synthetic demonstration only; absent everywhere else
}

boot();
