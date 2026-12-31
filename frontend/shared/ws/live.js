/* Live case events.
 *
 * The server's stream is authoritative and cursor-based: every loan read
 * carries `event_cursor`, and the stream takes that cursor so a client that
 * paints a row and then subscribes neither misses a commit nor replays one.
 *
 * Reconnection is handled here rather than left to EventSource. The browser's
 * own retry reuses the URL it opened, which would replay from the original
 * cursor; this closes the source on error and reopens it at the last event id,
 * with jittered backoff. After a successful resume the screen re-reads the case,
 * because an event gap is a reason to refetch, not to trust the last view.
 */
import { api, sessionEnded } from "../../lib/api.js";

/* Named SSE events do not reach `onmessage`, so each published type is bound. */
const EVENT_TYPES = [
  "loan.created", "loan.draft_updated", "finding.created", "evidence.received", "evidence.requeued", "evidence.claim_reviewed",
  "artifact.quarantined", "artifact.requeued", "artifact.set_aside", "artifact.field_confirmed", "document.received", "discrepancy.linked",
  "question.created", "question.status_changed", "explanation.received", "explanation.assessed", "offer.received", "offer.selected",
  "evaluation.completed", "proposal.created", "proposal.stale", "proposal.expired",
  "decision.recorded", "commit.applied", "delivery.uncertain", "task.created",
  "task.invited", "task.submitted", "task.validated", "task.rejected", "task.expired",
  "task.access_invited", "task.access_revoked", "policy.blocked", "readiness.changed",
  "boarding.closing_confirmed", "servicing.relationship_activated", "servicing.account_activated",
];
/* The server ends every stream after 25 seconds. One that is still open later has lost its line without being told. */
const SILENT_AFTER = 33000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createLiveStream(loanId, { cursor = null, onStatus, onEvent, onResume } = {}) {
  let source = null;
  let lastCursor = cursor == null ? null : Number(cursor);
  let attempt = 0;
  let stopped = false;
  let timer = null;
  let silence = null;
  let state = "connecting";
  let hasOpened = false;
  let pending = Promise.resolve();
  let asking = false;

  function status(next, note) {
    if (state === next && note === undefined) return;
    state = next;
    onStatus?.({ state: next, cursor: lastCursor, note, attempt });
  }

  function attach(node) {
    for (const type of EVENT_TYPES) node.addEventListener(type, receive);
  }

  function receive(event) {
    attempt = 0;
    const id = Number(event.lastEventId);
    if (Number.isFinite(id) && (lastCursor == null || id > lastCursor)) lastCursor = id;
    let data = null;
    try { data = JSON.parse(event.data); } catch { data = null; }
    // One refresh at a time: an intake burst should not stack six reads.
    pending = pending.then(() => onEvent?.({ type: event.type, data, cursor: lastCursor })).catch(() => {});
  }

  function teardown() {
    clearTimeout(silence);
    if (!source) return;
    source.onopen = null;
    source.onerror = null;
    source.close();
    source = null;
  }

  function schedule() {
    if (stopped) return;
    attempt += 1;
    const base = attempt === 1 ? 300 : Math.min(30000, 1000 * 2 ** Math.min(attempt - 2, 5));
    const delay = base + Math.floor(Math.random() * 300);
    status(attempt === 1 ? "reconnecting" : "offline", attempt > 1 ? `Retry ${attempt} in ${Math.round(delay / 1000)}s` : "Reconnecting");
    clearTimeout(timer);
    timer = setTimeout(connect, delay);
    // EventSource hides why it failed. An ended session never comes back by retrying, so ask from the second attempt on.
    if (attempt >= 2 && !asking) {
      asking = true;
      api.sessionStatus().then(({ signed_in }) => {
        asking = false;
        if (signed_in || stopped) return;
        stop();
        sessionEnded();
      }).catch(() => { asking = false; });
    }
  }

  function connect() {
    if (stopped) return;
    clearTimeout(timer);
    teardown();
    status(hasOpened ? "reconnecting" : "connecting");
    try {
      source = new EventSource(api.eventsUrl(loanId, lastCursor), { withCredentials: true });
    } catch {
      schedule();
      return;
    }
    attach(source);
    silence = setTimeout(lost, SILENT_AFTER);
    source.onopen = () => {
      const resumed = hasOpened && attempt > 0;
      attempt = 0;
      hasOpened = true;
      status("live");
      if (resumed) onResume?.({ cursor: lastCursor });
    };
    // Close deliberately: reopening ourselves at the latest cursor is the
    // only way to guarantee no replay and no missed commit.
    source.onerror = lost;
  }

  function lost() {
    if (stopped) return;
    teardown();
    schedule();
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    globalThis.removeEventListener?.("offline", lost);
    globalThis.removeEventListener?.("online", connect);
    teardown();
    state = "stopped";
    onStatus?.({ state: "stopped", cursor: lastCursor });
  }

  globalThis.addEventListener?.("offline", lost);
  globalThis.addEventListener?.("online", connect);
  connect();

  return {
    get cursor() { return lastCursor; },
    get state() { return state; },
    setCursor(next) {
      const value = next == null ? null : Number(next);
      if (value != null && Number.isFinite(value) && (lastCursor == null || value > lastCursor)) lastCursor = value;
    },
    stop,
    async settle() { await pending; },
  };
}

/* Poll a server state that is produced asynchronously (document intake) until
 * it reaches a terminal value or the budget ends. Never claims success early. */
export async function pollUntil(read, isDone, { attempts = 15, delay = 1200 } = {}) {
  for (let index = 1; index <= attempts; index += 1) {
    const value = await read(index);
    if (value !== undefined && isDone(value)) return { value, attempts: index };
    if (index < attempts) await sleep(delay);
  }
  return { value: undefined, attempts };
}
