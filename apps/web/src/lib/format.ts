// Display helpers. Null always renders as "—", never as 0.

export function usd(v: number | null | undefined, compact = true) {
  if (v == null || !Number.isFinite(v)) return "—";
  if (compact && Math.abs(v) >= 1000) {
    return "$" + Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
  }
  return "$" + Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(v);
}

/** Memecoin prices can be 0.00000123: show significant digits instead of rounding to zero. */
export function price(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return "—";
  if (v >= 1) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return "$" + v.toPrecision(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function pct(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(Math.abs(v) >= 100 ? 0 : 1)}%`;
}

export function pctTone(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v) || v === 0) return "text-muted";
  return v > 0 ? "text-[#1fd17a]" : "text-[#ff6b7a]";
}

export function age(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return "—";
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} d`;
}

export function buyRatio(buys: number | null | undefined, sells: number | null | undefined) {
  if (buys == null || sells == null) return null;
  const total = buys + sells;
  return total === 0 ? null : buys / total;
}
