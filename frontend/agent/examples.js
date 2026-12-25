// The questions above the chat. They are the sample questions this site's agent file publishes.

/**
 * Show one button for each sample question.
 *
 * One click asks the question. Without a key, or while the agent is still answering, it only puts the
 * question in the box and says why.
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
    if (blocked) {
      note.textContent = busy
        ? "The agent is still answering. Your question is in the box; send it next."
        : "Your question is in the box. Connect an AI provider under AI model settings, then select Send.";
      return;
    }
    document.querySelector("#ns-send").click();
  };
  document.querySelector("#example-buttons").append(...questions.map((question) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = question;
    button.addEventListener("click", () => ask(question));
    return button;
  }));
  // Once something is asked, the note is out of date.
  new MutationObserver(() => { note.textContent = ""; }).observe(document.querySelector("#ns-msgs"), { childList: true });
  box.hidden = false;
}
