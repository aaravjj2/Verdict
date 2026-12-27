// The questions above the chat. They are the sample questions this site's agent file publishes.

/** Where the question in the box waits while the free chat reloads the page. */
export const DRAFT_KEY = "verdict-agent-question";

/**
 * Show one button for each sample question.
 *
 * One click asks the question. Without a key, or while the agent is still answering, it only puts the
 * question in the box and says why.
 *
 * A question kept from before a reload, or asked for by the link that brought the visitor here
 * (?ask=held), is put in the box and never sent.
 *
 * :param engine: The booted runtime engine.
 * :param needsKey: Function that says whether the visitor still has to connect an AI provider.
 */
export function offerExamples(engine, needsKey) {
  const questions = engine.top?.manifest?.networks?.[0]?.sample_queries || [];
  const box = document.querySelector("#examples");
  const note = document.querySelector("#examples-note");
  const input = document.querySelector("#ns-input");
  if (!questions.length || !box || !input) return;

  const connectFirst = () => {
    const free = document.querySelector("#free-chat");
    if (!free || free.hidden) {
      note.textContent = "Your question is in the box. Connect an AI provider under AI model settings, then select Send.";
      return;
    }
    note.textContent = "Your question is in the box. To send it, first choose the free chat or connect your AI provider under AI model settings. ";
    const go = document.createElement("button");
    go.type = "button";
    go.textContent = "Go to Chat free, no key";
    // Only goes there: the notice beside that button is read before it is used.
    go.addEventListener("click", () => {
      free.scrollIntoView({ block: "center" });
      free.querySelector("button").focus({ preventScroll: true });
    });
    note.append(go);
  };

  const ask = (question) => {
    const busy = document.querySelector(".ns-inputbar")?.dataset.turnActive === "true";
    const blocked = needsKey() || busy;
    const typed = String(input.value || "").trim();
    // Another sample may be replaced; the visitor's own words may not.
    if (typed && !questions.some((sample) => sample.trim() === typed)) {
      note.textContent = "Your text is still in the box, so this question was not added. Send or clear your text first.";
      return;
    }
    input.value = question;
    if (busy) {
      note.textContent = "The agent is still answering. Your question is in the box; send it next.";
      return;
    }
    if (blocked) {
      connectFirst();
      return;
    }
    document.querySelector("#ns-send").click();
  };
  const buttons = questions.map((question) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = question;
    button.addEventListener("click", () => ask(question));
    return button;
  });
  const list = document.querySelector("#example-buttons");
  list.append(...buttons.slice(0, 2));
  if (buttons.length > 2) {
    const more = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "More questions";
    more.append(summary, ...buttons.slice(2));
    list.append(more);
  }
  // Once something is asked, the note is out of date.
  new MutationObserver(() => { note.textContent = ""; }).observe(document.querySelector("#ns-msgs"), { childList: true });
  box.hidden = false;

  let kept = "";
  try {
    kept = sessionStorage.getItem(DRAFT_KEY) || "";
    sessionStorage.removeItem(DRAFT_KEY);
  } catch { /* blocked storage: nothing was kept */ }
  const url = new URL(globalThis.location?.href || "about:blank");
  const asked = url.searchParams.get("ask") === "held"
    && questions.find((question) => /SYN-DEMO-0001 on hold/.test(question));
  if (url.searchParams.has("ask")) {
    url.searchParams.delete("ask"); // a later reload must not fill the box again
    history.replaceState(history.state, "", url);
  }
  if (String(input.value || "").trim() || !(kept || asked)) return;
  input.value = kept || asked;
  if (needsKey()) connectFirst();
}
