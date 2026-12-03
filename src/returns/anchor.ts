/**
 * #268 / #145 — anchoring a return series on capital.
 *
 * A return needs something to be a return *on*. The stored `cumulative_twr`,
 * `cumulative_mwr` and `cumulative_simple` columns are 100-based over ALL
 * history, and a virtual portfolio whose trades have no cash legs behind them
 * replays with `invested = 0` on every day while `value` climbs with each
 * purchase: `buildTwr` divides by `V_{t-1} + netFlow_t`, so an acquisition with
 * no recorded funding books as a market gain.
 *
 * Two rules, shared by every route that renders a return:
 *
 *  1. `firstCapitalIndex` finds the first day the portfolio actually holds
 *     capital — the same predicate `mergedAnalytics` has used since #211.
 *  2. `reanchor` re-bases the window by RATIO so the anchor day reads 100. The
 *     shape of the stored series is preserved; recomputing the index from
 *     `value`/`netFlow` here would discard the authoritative pre-computed
 *     series and produce a different number.
 *
 * Days before the anchor stay on the series as levels and carry a flat `100`
 * index: no capital, no return to claim, and the Yearly view keeps its base
 * point (see the note in `mergedAnalytics`).
 */

/** Rows as they come out of `valueSnapshots`: numerics arrive as strings or null. */
export interface AnchorableRow {
  value: number | string | null
  invested: number | string | null
}

/** Index of the first row with capital in it, or -1 when the window has none. */
export function firstCapitalIndex(rows: AnchorableRow[]): number {
  return rows.findIndex((r) => Number(r.value ?? 0) > 0 && Number(r.invested ?? 0) > 0)
}

/**
 * Re-base a 100-based index that has already been sliced from its anchor day:
 * `index[0]` becomes 100. A base of 0 or null means the window cannot be
 * anchored at all, so no point in it supports a return.
 */
export function reanchor(index: Array<number | null>): Array<number | null> {
  const base = index[0]
  if (base === null || base === undefined || base <= 0) return index.map(() => null)
  return index.map((v) => (v === null || v === undefined ? null : Math.round((v / base) * 10000) / 100))
}

/**
 * Pair each index point with its date. A null index point is dropped together
 * with its date: annualising `index[0]` against `dates[0]` when the two come
 * from different rows measures the wrong span.
 */
export function indexPoints(
  index: Array<number | null>,
  dates: string[],
): Array<{ index: number; date: string }> {
  return index.flatMap((v, i) => (v === null || v === undefined ? [] : [{ index: v, date: dates[i] }]))
}
