// Rendimento do saldo parado: pure rules (no network), so they can be tested.
// Owner rule (dez/2026): keep 50% of the free USDC ready for the robot; the rest earns interest in Jupiter Lend.

export interface EarnPlan {
  action: "deposit" | "withdraw" | null;
  amount: number;
}

/**
 * What to move so that `available` ≈ reservePct of (available + earning).
 * Hysteresis keeps it from moving money back and forth on small changes (each move pays a network fee).
 */
export function planEarn(available: number, earning: number, reservePct: number): EarnPlan {
  const total = Math.max(0, available) + Math.max(0, earning);
  if (total < 2) return { action: null, amount: 0 };
  const target = total * reservePct;
  const band = Math.max(1, total * 0.1);
  const excess = available - target;
  if (excess >= band + 1 && excess >= 2) return { action: "deposit", amount: floor2(excess) };
  const shortfall = target - available;
  if (shortfall >= band && earning > 0.01) return { action: "withdraw", amount: floor2(Math.min(shortfall, earning)) };
  return { action: null, amount: 0 };
}

/** How much to pull out so `need` USDC is free right now (small margin for rounding), capped by what is earning. */
export function shortfallFor(need: number, available: number, earning: number): number {
  if (available >= need) return 0;
  return Math.min(ceil2(need - available + 0.05), floor2(Math.max(0, earning)));
}

/** Jupiter Lend rates come with 1e4 decimals: 432 → 4.32 %. */
export function ratePct(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isFinite(n) ? n / 100 : null;
}

export const floor2 = (v: number) => Math.floor(v * 100) / 100;
export const ceil2 = (v: number) => Math.ceil(v * 100) / 100;
