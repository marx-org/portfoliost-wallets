/**
 * Monthly returns — month-over-month growth of the TWR index.
 *
 * §83.2 — moved here from `routes/portfolios.ts`, which is where it was born
 * for `/:id/analytics`. `/merged` needs the same derivation over its aggregate
 * index, and two copies of one month-boundary rule is how the per-portfolio
 * and the cumulative bars end up disagreeing about the same month.
 *
 * Month-over-month growth of the already flow-adjusted TWR index, so a deposit
 * inflating the raw value does not inflate the monthly return. A point with no
 * index is skipped rather than read as 0 — 0 in the index is a −100% day.
 *
 * #268 — the FIRST month in the series is measured from its own opening point,
 * not from a hardcoded 100. The index is 100-based over ALL history, so a
 * window that starts mid-history opens at some level L ≠ 100; seeding the
 * accumulator with 100 reported `(L_last / 100 − 1)` — the index LEVEL read as
 * a return — which is how a portfolio that moved 2.86 % in December rendered
 * `1173,92 %` for that month. Every later month was already correct, because
 * there the base is the previous month's last index.
 */
export function buildMonthlyReturns(
  series: Array<{ date: string; cumulativeTwr: number | null }>,
): Array<{ month: string; returnPercent: number }> {
  /** First and last index seen in each month — the first is the base for a
   * month that has no predecessor in the series. */
  const byMonth = new Map<string, { first: number; last: number }>()
  for (const { date, cumulativeTwr } of series) {
    if (cumulativeTwr == null) continue
    const month = date.slice(0, 7)
    const seen = byMonth.get(month)
    if (seen) seen.last = cumulativeTwr
    else byMonth.set(month, { first: cumulativeTwr, last: cumulativeTwr })
  }
  let prevTwr: number | null = null
  return [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, { first, last }]) => {
      const base = prevTwr ?? first
      const returnPercent = base > 0 ? Math.round((last / base - 1) * 100 * 100) / 100 : 0
      prevTwr = last
      return { month, returnPercent }
    })
}