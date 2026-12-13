/**
 * mergedAnalytics.ts — combined all-portfolios value series (§46, plan §41
 * follow-up 1; aggregate returns §83).
 *
 * Each portfolio's `value_snapshots` rows are denominated in that portfolio's
 * `base_currency`. The merged series sums every portfolio's value/invested on
 * each snapshot date into a SINGLE target currency (the aggregate base
 * /total-metrics reports).
 *
 * Rates are resolved upstream via instruments' fx_rates (plan §48.3) and
 * handed in as a from→target cross-rate callback. A row whose rate is
 * unavailable is skipped — never fabricate a 1:1 rate for an unknown currency.
 *
 * §83.2 — the aggregate's RETURN columns are not a sum of the per-portfolio
 * columns, because a sum of indices is meaningless. They are derived from the
 * summed value series and the summed `net_flow`, through the same
 * `returnColumns.ts` builders the per-portfolio path uses:
 *
 *     HPR_t = (ΣV)ₜ / ((ΣV)ₜ₋₁ + ΣFₜ) − 1
 *
 * which is the aggregate's own daily return. No per-portfolio weighting is
 * applied, because none is needed: the aggregate IS the sum, and the flow that
 * moved it is the sum of the flows that moved its parts.
 *
 * #211 — two properties of a merged series break that basis, and both are
 * fixed here rather than in the SPA:
 *   - the return columns are anchored on the FIRST day the fleet has capital
 *     (`value > 0 && invested > 0`). An unfunded or negative-net-worth opening
 *     has no money to annualise, so differencing across it produces roots that
 *     the XIRR solver rejects; days before the anchor carry the flat 100.
 *   - a portfolio whose snapshot history starts mid-series brings value in with
 *     no flow recorded anywhere. That value is booked as an entry leg
 *     (`entryFlow`) on the day it appears. Entry legs stay separate from
 *     `netFlow`, which remains the external-money basis — the same split the
 *     internal transfer legs use in `transferFlows.ts`.
 */

import {
  buildDailyReturns,
  buildMwr,
  buildMonthlyReturns,
  buildSimple,
  buildTwr,
  moneyWeightedRate,
} from "./returnColumns.js"
import {
  annualizedReturn,
  annualizedReturnWithheldReason,
  computeRiskMetrics,
} from "./riskMetrics.js"

export interface SnapshotRow {
  /** Present when the caller groups per portfolio (forward-fill); the naive
   * per-date sum ignores it. */
  portfolioId?: string
  baseCurrency: string | null
  snapshotDate: string
  value: number
  invested: number
  /**
   * §83.2 — cumulative net money-in on this day, same currency as `value`.
   * Required for a return at all: without it a deposit reads as a gain.
   */
  netFlow?: number | null
  /**
   * §83.2 — the §78.5 / §72.31 withheld amounts. `null` means "not measured"
   * (a row predating the column) and is carried through as unknown, never
   * coerced to 0.
   */
  unpricedValue?: number | null
  carriedValue?: number | null
}

export interface MergedPoint {
  date: string
  value: number
  invested: number
  /** Σ net flow on THIS date — a date with no row contributes 0, which is what
   * makes a carried-forward portfolio's slice of that day's return 0. */
  netFlow: number
  /**
   * portfoliost#211 — the capital a portfolio brings with it when its snapshot
   * history begins *inside* the series (its first row is on this date and this
   * date is not the series start). Its value jumps by that amount while no
   * external flow was recorded, so a return builder that sees only `netFlow`
   * reads the arrival as a gain: on the compose fleet, `Top10` entering on
   * 2026-10-15 with 149k of pre-window capital put the aggregate TWR index at
   * 63 159 and made `xirr` converge to 925 (rejected by §53.1's sanity guard,
   * so the XIRR tile dashed).
   *
   * It is deliberately kept apart from `netFlow` — the same separation
   * `transferFlows.ts` enforces for TRANSFER legs: `netFlow` is the money basis
   * and must stay external-only, this is the neutralising leg the return
   * denominator needs.
   */
  entryFlow: number
  /** Σ withheld amounts, or `null` when any contributor did not measure them. */
  unpricedValue: number | null
  carriedValue: number | null
}

/**
 * The entry leg for a portfolio whose snapshot history starts part-way into the
 * series: everything it holds at its first row, minus the external flow already
 * recorded on that row. A portfolio whose coverage starts at the series start
 * needs no leg — the series' opening value already carries it.
 */
function entryLegByPortfolio(
  firstDateOf: Map<string, string>,
  arrival: Map<string, { value: number; netFlow: number }>,
  seriesStart: string,
): Map<string, number> {
  const legs = new Map<string, number>()
  for (const [portfolioId, first] of firstDateOf) {
    if (first <= seriesStart) continue
    const a = arrival.get(`${portfolioId}|${first}`)
    if (!a) continue
    legs.set(first, (legs.get(first) ?? 0) + a.value - a.netFlow)
  }
  return legs
}

function base(row: SnapshotRow): { date: string; value: number; invested: number } {
  return { date: row.snapshotDate, value: Number(row.value), invested: Number(row.invested) }
}

/**
 * §83.2 — the two withheld amounts sum only when EVERY contributor measured
 * them. A row written before the columns existed reports `null`, and the column
 * default is 0, so summing it as 0 would claim "nothing withheld" on exactly the
 * portfolios that most need the warning — the same argument
 * `portfolios.ts:1277` makes for a single portfolio.
 */
function addWithheld(
  acc: number | null,
  row: SnapshotRow,
  pick: (r: SnapshotRow) => number | null | undefined,
): number | null {
  const v = pick(row)
  if (v == null) return null
  return (acc ?? 0) + Number(v)
}

/**
 * Group snapshot rows by date, convert each row from its portfolio's base
 * currency into `target`, and sum value/invested. `rateFor(from)` returns the
 * from→target cross rate (resolved upstream, D27) or null; the identity
 * (from === target) needs no rate. Rows that cannot be converted are skipped.
 * Ascending by date.
 */
export function sumSnapshotsByDate(
  rows: SnapshotRow[],
  rateFor: (from: string) => number | null,
  target: string,
): MergedPoint[] {
  const to = target.toUpperCase()
  const byDate = new Map<string, MergedPoint>()
  const firstDateOf = new Map<string, string>()
  const arrival = new Map<string, { value: number; netFlow: number }>()
  for (const row of rows) {
    const from = (row.baseCurrency ?? to).toUpperCase()
    const rate = from === to ? 1 : rateFor(from)
    if (rate == null) continue
    const value = Number(row.value) * rate
    const invested = Number(row.invested) * rate
    const flow = Number(row.netFlow ?? 0) * rate
    const acc = byDate.get(row.snapshotDate) ?? {
      date: row.snapshotDate,
      value: 0,
      invested: 0,
      netFlow: 0,
      entryFlow: 0,
      unpricedValue: null,
      carriedValue: null,
    }
    acc.value += value
    acc.invested += invested
    // Net flow is only ever counted on the date it happened; see MergedPoint.
    acc.netFlow += flow
    acc.unpricedValue = addWithheld(acc.unpricedValue, row, (r) => r.unpricedValue)
    acc.carriedValue = addWithheld(acc.carriedValue, row, (r) => r.carriedValue)
    byDate.set(row.snapshotDate, acc)

    const pf = row.portfolioId ?? ""
    const seen = firstDateOf.get(pf)
    if (!seen || row.snapshotDate < seen) firstDateOf.set(pf, row.snapshotDate)
    const a = arrival.get(`${pf}|${row.snapshotDate}`) ?? { value: 0, netFlow: 0 }
    a.value += value
    a.netFlow += flow
    arrival.set(`${pf}|${row.snapshotDate}`, a)
  }

  const out = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  const legs = entryLegByPortfolio(firstDateOf, arrival, out[0]?.date ?? "")
  for (const p of out) p.entryFlow = legs.get(p.date) ?? 0
  return out
}

/**
 * Same as {@link sumSnapshotsByDate}, but each portfolio's value is
 * forward-filled: on a date where the portfolio has no snapshot, it carries
 * its latest earlier value instead of contributing 0.
 *
 * Why: today's snapshot is written lazily (snapshot-on-read / recompute), so
 * early in the day only the portfolios the user opened have a "today" row.
 * A naive per-date sum then collapses the combined total to just those
 * portfolios (the "sudden drop at the head of the composed chart"). A
 * portfolio's value is a step function — it does not vanish on days nobody
 * opened it — so the combined series sums each portfolio's last-known value
 * as of each date. Historical (complete) dates are unaffected: every
 * portfolio already has a row there, so forward-fill is a no-op.
 *
 * Portfolios whose first snapshot is *after* a given date contribute 0 on
 * that date (nothing to carry from the past — the combined total ramps up as
 * each portfolio's history begins, matching the naive sum).
 *
 * §83.2 — the carried row contributes its carried VALUE and INVESTED but **0
 * flow**: a portfolio nobody re-quoted today neither gained nor lost, so its
 * slice of the day's return is 0. That is correct arithmetic, not an omission,
 * and it is the reason a carried-forward portfolio cannot invent a return.
 */
export function sumSnapshotsByDateForwardFilled(
  rows: SnapshotRow[],
  rateFor: (from: string) => number | null,
  target: string,
): MergedPoint[] {
  const to = target.toUpperCase()
  const rateCache = new Map<string, number | null>()
  const rateOf = (from: string): number | null => {
    const f = (from ?? to).toUpperCase()
    if (f === to) return 1
    if (!rateCache.has(f)) rateCache.set(f, rateFor(f))
    return rateCache.get(f) ?? null
  }

  const sorted = [...rows].sort(
    (a, b) =>
      (a.portfolioId ?? "").localeCompare(b.portfolioId ?? "") ||
      a.snapshotDate.localeCompare(b.snapshotDate),
  )

  // Per-portfolio series (converted into `target`), kept sorted by date so
  // each date can walk its pointer forward.
  const perPfSeries = new Map<
    string,
    { date: string; value: number; invested: number; netFlow: number; unpricedValue: number | null; carriedValue: number | null }[]
  >()
  for (const row of sorted) {
    const rate = rateOf(row.baseCurrency ?? to)
    if (rate == null) continue
    const pf = row.portfolioId ?? ""
    const arr = perPfSeries.get(pf) ?? []
    perPfSeries.set(pf, arr)
    arr.push({
      ...base(row),
      value: Number(row.value) * rate,
      invested: Number(row.invested) * rate,
      netFlow: Number(row.netFlow ?? 0) * rate,
      unpricedValue: row.unpricedValue == null ? null : Number(row.unpricedValue) * rate,
      carriedValue: row.carriedValue == null ? null : Number(row.carriedValue) * rate,
    })
  }

  // Materialize: for each date in the union of snapshot dates, sum each
  // portfolio's latest value at or before that date (portfolios whose first
  // snapshot is later contribute 0 — nothing to carry from the past).
  const dates = [...new Set(rows.map((r) => r.snapshotDate))].sort()
  const idx = new Map<string, number>()
  for (const pf of perPfSeries.keys()) idx.set(pf, 0)

  const out: MergedPoint[] = []
  for (const date of dates) {
    let value = 0
    let invested = 0
    let netFlow = 0
    let entryFlow = 0
    let unpricedValue: number | null = null
    let carriedValue: number | null = null
    let any = false
    let withheldKnown = false
    for (const [pf, series] of perPfSeries) {
      let i = idx.get(pf)!
      while (i < series.length - 1 && series[i + 1].date <= date) i++
      idx.set(pf, i)
      const carried = series[i]
      if (carried.date > date) continue
      any = true
      value += carried.value
      invested += carried.invested
      // Flow counts only on its own date — see MergedPoint.
      if (carried.date === date) {
        netFlow += carried.netFlow
        // #211 — this portfolio's history begins here, so the aggregate acquires
        // `carried.value` on a day that recorded no external flow for it. Record
        // the arrival as an entry leg so the return builders neutralise it instead
        // of reading it as a gain. See MergedPoint.entryFlow.
        if (i === 0 && out.length > 0) entryFlow += carried.value - carried.netFlow
      }
      if (carried.unpricedValue != null && carried.carriedValue != null) {
        withheldKnown = true
        unpricedValue = (unpricedValue ?? 0) + carried.unpricedValue
        carriedValue = (carriedValue ?? 0) + carried.carriedValue
      }
    }
    if (any) {
      out.push({
        date,
        value,
        invested,
        netFlow,
        entryFlow,
        unpricedValue: withheldKnown ? unpricedValue : null,
        carriedValue: withheldKnown ? carriedValue : null,
      })
    }
  }
  return out
}

/**
 * §83.2 — build the `PortfolioAnalytics.performance` shape from the summed
 * series. The money totals are last-point based, exactly as `/merged` has
 * always done it; the RETURN columns are what §83.2 added, and they come from
 * the shared builders rather than from any stored column:
 *
 * - `cumulativeTwr` per point + `timeWeightedReturn` — `buildTwr` over the
 *   summed values and summed flows. The stored `cumulative_twr` column is
 *   per-portfolio and summing indices is meaningless, so it is not read.
 * - `moneyWeightedReturn` — `buildMwr` at request time, for the same reason:
 *   there is no aggregate `cumulative_mwr` to read.
 * - `simpleReturnPercent` — `buildSimple`.
 * - `annualizedReturn` + `annualizedReturnWithheldReason` — §82.1's two
 *   functions, so the aggregate tile withholds on exactly the predicate the
 *   per-portfolio tile uses and the two can never disagree about a window.
 * - `monthlyReturns` — the same `buildMonthlyReturns` `/:id/analytics` uses.
 * - `maxDrawdown` / `sharpeRatio` / `sortinoRatio` / `calmarRatio` /
 *   `volatility` / `winRate` — §83.4, straight off `computeRiskMetrics`, so the
 *   aggregate Drawdown card and the per-portfolio Risk tab read the same
 *   function and cannot drift. No `/merged/risk-metrics` route: the fields are
 *   already declared on `performance`.
 *
 * Units, deliberately split, because the contract field names do not disambiguate:
 * `annualizedReturn` is a PERCENT here (the analytics transport — `/:id/analytics`
 * ships percents, and §83.2's tile multiplies nothing), while the ratio fields
 * keep `/:id/risk-metrics`' form (fractions; the SPA multiplies `maxDrawdown` by
 * 100 on both routes). Shipping the risk-metrics form of `annualizedReturn` here
 * would put one contract field at two magnitudes on one response — the defect
 * §82.1's comment at the per-portfolio route already records.
 */
export function buildMergedPerformance(series: MergedPoint[], income = 0, realized = 0, unrealized = 0) {
  const last = series[series.length - 1]
  const totalValue = last?.value ?? 0
  const capitalBasis = last?.invested ?? 0
  // #146 — same rule as the per-portfolio route: with no capital recorded the
  // contract's non-nullable `totalReturn` can only honestly carry 0, not the
  // whole portfolio value as a return.
  const totalReturn = capitalBasis > 0 ? totalValue - capitalBasis : 0
  const totalReturnPercent = capitalBasis > 0 ? (totalReturn / capitalBasis) * 100 : 0

  // portfoliost#211 — a return series needs capital at its start.
  //
  // A portfolio created by trades with no cash seeded replays as a negative
  // balance (§62.4: BUY −(notional+fees), no deposit behind it), so the merged
  // series can open on days whose net worth is ≤ 0 while `invested` is still 0.
  // Anchoring the indices on such a day is not a measurement: `buildTwr` divides
  // by a non-positive base (one unfunded portfolio in compose put the aggregate
  // index at −3 851 167), and `xirrCashFlows` opens with `-values[0]`, which
  // flips the opening leg to a positive flow. With no deposit anywhere in the
  // window every leg then comes out the same sign and `xirr` throws — the tile
  // renders `—` for an aggregate that plainly has 138k of capital in it.
  //
  // So the money- and time-weighted series start on the first day the aggregate
  // actually holds capital. Earlier days stay on the series as levels (the money
  // totals are last-point based and unaffected); they simply claim no return.
  const capitalStart = series.findIndex((p) => p.value > 0 && p.invested > 0)
  const returns = capitalStart < 0 ? [] : series.slice(capitalStart)
  const values = returns.map((p) => p.value)
  // The return denominator sees both legs: external money that arrived, and the
  // capital a portfolio brought with it when its history began mid-series. See
  // MergedPoint.entryFlow — without the second, a joining portfolio is booked as
  // a gain and XIRR solves on a series that never received the money.
  const flows = returns.map((p) => p.netFlow + p.entryFlow)
  const dates = returns.map((p) => p.date)

  // One point is a level, not a return: there is no prior day to difference, so
  // no return is claimed. The old code hard-nulled these unconditionally, which
  // is right for "not implemented" and wrong now that they ARE implemented.
  const hasReturn = returns.length >= 2
  const twrIndex = buildTwr(values, flows)
  const twrLast = twrIndex[twrIndex.length - 1]
  const mwrIndex = hasReturn ? buildMwr(values, flows, dates) : null
  const simpleIndex = buildSimple(values)

  const annualizedWithheld = annualizedReturnWithheldReason(twrIndex, dates)
  const xirrRate = hasReturn ? moneyWeightedRate(values, flows, dates) : null

  // §83.4 — §81.1 made `computeRiskMetrics` pure: it takes the daily
  // flow-neutral returns and the dates, and this function already holds both. So
  // the aggregate risk fields are a CALL, not a new route and not SPA-side
  // arithmetic — the per-portfolio Risk tab and this Drawdown card read the same
  // numbers because they read the same function.
  const risk = computeRiskMetrics(buildDailyReturns(values, flows), dates)

  return {
    timeSeries: series.map((p, i) => ({
      date: p.date,
      value: p.value,
      invested: p.invested,
      // 100-based, like the stored per-portfolio column the SPA's Yearly view
      // differences. Absent rather than null on index 0 only if the builder
      // produced no index at all. Days before the aggregate has capital carry the
      // flat baseline: the index cannot be differenced across a stretch with no
      // capital in it, and reporting `undefined` there would delete the Yearly
      // view's base point and turn a working table into "no yearly data".
      cumulativeTwr: capitalStart < 0 ? undefined : twrIndex[i - capitalStart] ?? 100,
      // Absent means "not measured" (see SnapshotRow.unpricedValue) — the chart
      // chip must be able to say "unknown", not "nothing withheld".
      unpricedValue: p.unpricedValue ?? undefined,
      carriedValue: p.carriedValue ?? undefined,
    })),
    totalValue,
    capitalBasis,
    totalReturn,
    totalReturnPercent,
    monthlyReturns: buildMonthlyReturns(
      returns.map((p, i) => ({ date: p.date, cumulativeTwr: twrIndex[i] ?? null })),
    ),
    timeWeightedReturn: hasReturn && twrLast !== undefined
      ? Math.round((twrLast - 100) * 100) / 100
      : null,
    // §82.1 recorded `moneyWeightedReturnWithheldReason: null` on `/:id/analytics`
    // because `buildMwr` silently falls back to `buildSimple` when XIRR has no
    // sign change. The aggregate keeps that contract rather than inventing a
    // reason the per-portfolio route does not send — a value with a null reason
    // is not proof of an XIRR, and both routes now say it the same way.
    // #153 — `buildMwr` returns null when XIRR cannot be solved; the aggregate then
    // withholds the figure instead of reporting a cash-flow-naive index.
    moneyWeightedReturn:
      mwrIndex && mwrIndex.length > 0 ? Math.round((mwrIndex[mwrIndex.length - 1] - 100) * 100) / 100 : null,
    simpleReturnPercent: hasReturn && capitalBasis > 0
      ? Math.round((simpleIndex[simpleIndex.length - 1] - 100) * 100) / 100
      : undefined,
    annualizedReturn:
      annualizedWithheld === null
        ? Math.round(annualizedReturn(twrIndex, dates) * 10000) / 100
        : null,
    annualizedReturnWithheldReason: annualizedWithheld,
    // §284/§286 — annualised money-weighted rate, distinct from the period MWR
    // above; withheld when the aggregate flows cannot be solved. The reason now
    // says which: no capital anywhere in the window (nothing to weight) versus
    // flows the solver cannot handle (§53.1 rejects an absurd root).
    xirr: xirrRate === null ? null : Math.round(xirrRate * 10000) / 100,
    xirrWithheldReason:
      xirrRate === null ? (capitalStart < 0 ? "no_capital" : hasReturn ? "insufficient_history" : null) : null,
    // §286 — dividends + interest over the window, summed across portfolios.
    income,
    realizedGains: realized,
    unrealizedGains: unrealized,
    // §83.4 — the Risk tab's numbers, on the analytics transport. `annualizedReturn`
    // is deliberately NOT copied from here: `computeRiskMetrics` returns a
    // FRACTION and the field above is the analytics PERCENT, both written from the
    // same index by §82.1's function. One answer, one field, one unit.
    maxDrawdown: risk.maxDrawdown,
    sharpeRatio: risk.sharpeRatio,
    sortinoRatio: risk.sortinoRatio,
    calmarRatio: risk.calmarRatio,
    volatility: risk.volatility,
    winRate: risk.winRate,
  }
}
