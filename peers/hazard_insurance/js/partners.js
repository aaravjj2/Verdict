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
    root.querySelectorAll('.ns-consent [data-d="always"]').forEach((button) => button.remove());
    return (await answer) === "allow" ? "allow" : "decline";
  };
}
