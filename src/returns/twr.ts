/**
 * TWR — daily chain-linked sub-period returns.
 *
 * §81.1 — the daily flow-neutral sub-period return series (HPR):
 *
 *   HPR_t = V_t / (V_{t-1} + netFlow_t) − 1
 *
 * `netFlow_t` is removed from the denominator so an external cash flow never
 * books as a market return. The sub-period returns are computed by the
 * `@railpath/finance-toolkit` TWR engine; `buildTwr` chains them, and the risk
 * metrics consume the same series, so the chart and the Risk tab cannot drift
 * apart.
 *
 * #152 — GUARD DAYS. On a day when almost the whole portfolio leaves (a full or
 * near-full liquidation), `V_{t-1} + F_t` is a small remainder of two large
 * numbers and any valuation-vs-trade mismatch is divided by that remainder: XTB
 * read +193 % on a +12 % life, Equate+ crossed below zero. A day is a guard day
 * when `V_{t-1} > 0` and `V_{t-1} + F_t ≤ GUARD_K · V_{t-1}`, or when nothing was
 * held (`V_{t-1} ≤ 0`) and `V_{t-1} + F_t < 0`. Only those days use a different
 * denominator; every other day keeps the formula above, bit for bit.
 *
 * Length is `values.length − 1` — index 0 has no prior day, hence no return.
 */
import { calculateTimeWeightedReturn } from "@railpath/finance-toolkit"
import { DAYS_PER_YEAR } from "./dates.js"

/**
 * A day is a guard day when at least `1 − GUARD_K` of the previous value leaves in
 * one day. 0.3 is the smallest tested value that catches both XTB liquidation days
 * (ratios 0.03 and 0.21) and leaves every other prod portfolio with no guard day;
 * 0.2 misses the first, 0.5 touches a healthy portfolio (#152).
 */
export const GUARD_K = 0.3

/** The HPR can never reach −100 %, so the chained index can never reach or cross zero. */
const MIN_HPR = -1 + 1e-6

/** Indices (into the returns array, i.e. day `i + 1`) of the days that use the guard. */
export function guardDays(values: number[], flows: number[]): number[] {
  const out: number[] = []
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1]
    const denom = prev + (flows[i] ?? 0)
    if (prev > 0 ? denom <= GUARD_K * prev : denom < 0) out.push(i - 1)
  }
  return out
}

/** Guard-day HPR: same numerator, flow weighted at mid-day when it is an outflow. */
function guardReturn(prev: number, value: number, flow: number): number {
  if (prev <= 0) return 0
  const numerator = value - prev - flow
  let denom = prev + 0.5 * Math.min(flow, 0)
  if (denom <= 0) denom = prev
  return numerator / denom
}

export function buildDailyReturns(values: number[], flows: number[]): number[] {
  let returns: number[]
  try {
    returns = calculateTimeWeightedReturn({
      portfolioValues: values,
      cashFlows: flows,
      annualizationFactor: DAYS_PER_YEAR,
    }).periodReturns
  } catch {
    // The library rejects a non-positive denominator (nothing invested and
    // nothing to lose); that day contributes 0 rather than blanking the series.
    returns = buildDailyReturnsFallback(values, flows)
  }
  returns = returns.slice()
  for (const i of guardDays(values, flows)) {
    returns[i] = guardReturn(values[i], values[i + 1], flows[i + 1] ?? 0)
  }
  return returns.map((r) => (r < MIN_HPR ? MIN_HPR : r))
}

/** In-house HPR, used only when the library rejects a degenerate denominator. */
function buildDailyReturnsFallback(values: number[], flows: number[]): number[] {
  const out: number[] = []
  for (let i = 1; i < values.length; i++) {
    const denom = values[i - 1] + (flows[i] ?? 0)
    out.push(denom !== 0 ? values[i] / denom - 1 : 0)
  }
  return out
}

/** Chain sub-period returns into a flow-neutral index starting at 1. */
export function chainReturns(returns: number[]): number[] {
  const index: number[] = [1]
  let cum = 1
  for (const r of returns) {
    cum *= 1 + r
    index.push(cum)
  }
  return index
}

/** Flow-neutral TWR index (starts at 100), one point per input value. */
export function buildTwr(values: number[], flows: number[]): number[] {
  if (values.length === 0) return []
  return chainReturns(buildDailyReturns(values, flows)).map((v) => Math.round(v * 10000) / 100)
}