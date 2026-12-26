// What this page lets other sites do. site.js applies it to the booted runtime. The insurer's and
// title company's sites carry the same file.

/**
 * Partner sites may only be read, and every contact needs a fresh answer from the visitor.
 *
 * A partner's bridge also shares its submit action. It is never registered here, so no agent on
 * this page can call it. The runtime's card offers "Always allow"; this removes that choice.
 *
 * :param engine: The booted runtime engine.
 * :param pageOrigin: This page's exact origin.
 * :param root: The element that holds the chat.
 */
export function limitPartners(engine, pageOrigin, root) {
  const register = engine.actions.register.bind(engine.actions);
  engine.actions.register = (scope, definition, execute) =>
    new URL(scope.base).origin !== pageOrigin && definition.effect !== "read"
      ? undefined
      : register(scope, definition, execute);
  const ask = engine.onConsent;
  engine.onConsent = async (info) => {
    const answer = ask(info);
    // runtime/ui.js truncates .ns-consent-req to 140 chars; restore the full text on the new card only.
    const cards = root.querySelectorAll(".ns-consent:not(.ns-action-window)");
    const req = cards[cards.length - 1]?.querySelector?.(".ns-consent-req");
    if (req && info?.requestText) {
      req.textContent = `\u201c${info.requestText}\u201d`;
      if (req.style) {
        req.style.overflowWrap = "anywhere";
        req.style.maxHeight = "12em";
        req.style.overflowY = "auto";
      }
      if (req.scrollHeight > req.clientHeight) req.tabIndex = 0;
      cards[cards.length - 1].scrollIntoView?.({ block: "nearest" }); // it grew after the chat had scrolled
    }
    root.querySelectorAll('.ns-consent [data-d="always"]').forEach((button) => button.remove());
    return (await answer) === "allow" ? "allow" : "decline";
  };
}
