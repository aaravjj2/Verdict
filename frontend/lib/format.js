// Money and dates are formatted from integer minor units — never from float maths.
export const toMinor = (value) => {
  const text = String(value ?? "").replace(/[^0-9.-]/g, "");
  if (!text) return 0;
  return Math.round(Number(text) * 100);
};

export const fromMinor = (minor) => {
  const value = Number(minor || 0);
  if (!Number.isSafeInteger(value)) return (value / 100).toFixed(2);
  const digits = String(Math.abs(value)).padStart(3, "0");
  return `${value < 0 ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

export function money(minor, currency = "USD") {
  const value = Number(minor || 0);
  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  });
  if (!Number.isSafeInteger(value)) return formatter.format(value / 100);
  const [whole, cents] = fromMinor(value).split(".");
  return formatter.formatToParts(Number(whole))
    .map((part) => part.type === "fraction" ? cents : part.value).join("");
}

export function dollarsInput(minor) {
  return minor == null || minor === "" ? "" : fromMinor(minor);
}

// Percentages are printed exactly as the server recorded them: rounding here would contradict the
// four-decimal APR, delta and tolerance the server computed and stored.
export function percent(value) {
  if (value == null || value === "") return "—";
  return `${value}%`;
}

export function shortDate(iso) {
  if (!iso) return "—";
  const date = new Date(iso.length <= 10 ? `${iso}T12:00:00Z` : iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function dateTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export function ago(iso) {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "—";
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function titleCase(value) {
  return String(value || "")
    .toLowerCase()
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

export function initials(name) {
  return String(name || "?")
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() || "")
    .join("");
}

export function readinessLabel(readiness) {
  return {
    COLLECTING: "Collecting documents",
    EVALUATING: "Checking documents",
    HELD: "Needs correction",
    REVIEW_READY: "Awaiting independent confirmation",
    READY_FOR_EXTERNAL_REVIEW: "Ready for external review",
    IN_REVIEW: "In review",
    INCOMPLETE: "Incomplete",
    UNKNOWN: "Not yet checked",
  }[readiness] || titleCase(readiness || "Not yet checked");
}
