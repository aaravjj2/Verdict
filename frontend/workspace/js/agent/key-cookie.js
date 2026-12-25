// On loopback hosts the runtime mirrors saved AI-provider setups, keys included, into a host
// cookie. Cookies ignore ports, so every page on this host name could read it and every request
// to the host would carry it. Install before the runtime loads: the runtime then cannot write
// that cookie, and cannot read one another app on this host left behind.

const KEY_COOKIE = "nsweb_byok_profiles_v1";

/** Returns true when another app on this host has already left the key cookie here. */
export function guardKeyCookie() {
  const native = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
  const isKeyCookie = (text) => String(text).trimStart().startsWith(`${KEY_COOKIE}=`);
  const planted = native.get.call(document).split("; ").some(isKeyCookie);
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get() { return native.get.call(document).split("; ").filter((c) => !isKeyCookie(c)).join("; "); },
    set(value) { if (!isKeyCookie(value)) native.set.call(document, value); },
  });
  return planted;
}
