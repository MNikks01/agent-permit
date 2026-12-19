const TIME: Intl.DateTimeFormatOptions = {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
};

/** Indian time with seconds, e.g. "19 Dec, 11:00:05 am". */
export const when = (iso: string) => new Date(iso).toLocaleString("en-IN", TIME);

/** pending_approval becomes "pending approval". */
export const label = (s: string) => s.replaceAll("_", " ");

/** Time left until `iso`, e.g. "42 min". */
export const left = (iso: string, now = Date.now()) => {
  const minutes = Math.ceil((Date.parse(iso) - now) / 60_000);
  return minutes <= 0 ? "expired" : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** Audit data on one line: 'call: 7, effect: "approve"'. */
export const details = (data: Record<string, unknown>) =>
  Object.entries(data)
    .filter(([, v]) => v !== null && v !== "")
    .map(([k, v]) => `${k}: ${k === "argsHash" ? `${String(v).slice(0, 12)}…` : typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");
