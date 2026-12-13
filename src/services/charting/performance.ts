import { and, eq, gte, inArray, lte, sql } from "drizzle-orm"
import type { DB } from "../../db/index.js"
import {
  chartEventFacts,
  chartPositionDaily,
  portfolioTransactions,
  portfolios,
  positionLabels,
  valueSnapshots,
} from "../../db/schema.js"
import { getScopedDailySeries, publishedFactsCondition, type PublishedGeneration } from "./queries.js"
import { resolvedFxRate } from "../instruments-fx.js"
import { buildBenchmarkSeries } from "../backfill.js"
import { buildTwr } from "../returnColumns.js"
import { sumSnapshotsByDate } from "../mergedAnalytics.js"

/**
 * Scoped performance series (feature #253, sub-issue #272).
 *
 * One row per day with the absolute portfolio `value`, the remaining `capital
 * basis`, the cumulative external net contributions (`invested`) and the
 * cumulative received income (dividends + interest) and option receipts. The
 * income/capital overlays are informative components — they are NOT added to
 * `value`, which already includes them. This is the same scoped query the
 * Charting → Performance page and the portfolio Performance tab share; it reads
 * published facts and never replays trades or rebuilds prices.
 */

export interface ScopedPerformancePoint {
  date: string
  value: number
  capitalBasis: number
  /** Cumulative external net contributions (deposits − withdrawals). */
  invested: number
  /** Cumulative dividends + interest received. */
  cumulativeIncome: number
  /** Cumulative option receipts. */
  cumulativeOptions: number
  /**
   * The flow the return must be neutral to on this day (#156). Whole accounts: the
   * snapshots' `net_flow` (external cash + transfer neutralisation, plus an entry leg
   * for an account that joins mid-series). Label scopes: BUY − SELL − DIVIDEND of the
   * labelled positions. Absent on a legacy point, where the invested delta stands in.
   */
  netFlow?: number
}

export interface ScopedPerformance {
  generation: number
  points: ScopedPerformancePoint[]
}

function round(n: number): number {
  return Math.round(n * 1e8) / 1e8
}

interface DatedAmount {
  date: string
  amount: number
}

/**
 * For each point date, the sum of `events` dated on or before it that an earlier
 * point has not already taken. An event on a day with no point rolls into the next one.
 */
function sweep(pointDates: string[], events: DatedAmount[]): number[] {
  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date))
  const out: number[] = []
  let k = 0
  let acc = 0
  for (const d of pointDates) {
    while (k < sorted.length && sorted[k].date <= d) acc += sorted[k++].amount
    out.push(acc)
  }
  return out
}

/** A portfolio's day-by-day snapshots summed over the scoped accounts (value includes cash). */
async function accountSnapshotSeries(
  db: DB,
  published: PublishedGeneration[],
  from?: string | null,
  to?: string | null,
) {
  const ids = published.map((p) => p.portfolioId)
  const conds = [inArray(valueSnapshots.portfolioId, ids)]
  if (from) conds.push(gte(valueSnapshots.snapshotDate, from))
  if (to) conds.push(lte(valueSnapshots.snapshotDate, to))
  const rows = await db
    .select({
      portfolioId: valueSnapshots.portfolioId,
      baseCurrency: portfolios.baseCurrency,
      snapshotDate: valueSnapshots.snapshotDate,
      value: valueSnapshots.value,
      invested: valueSnapshots.invested,
      netFlow: valueSnapshots.netFlow,
    })
    .from(valueSnapshots)
    .innerJoin(portfolios, eq(portfolios.id, valueSnapshots.portfolioId))
    .where(and(...conds))
  if (rows.length === 0) return []
  // All scoped accounts share one base in practice (see ChartProjection.sourceCurrency);
  // a row in another base is skipped, not summed raw.
  const target = (rows[0].baseCurrency ?? "USD").toUpperCase()
  return sumSnapshotsByDate(
    rows.map((r) => ({ ...r, value: Number(r.value), invested: Number(r.invested), netFlow: Number(r.netFlow) })),
    () => null,
    target,
  )
}

export async function getScopedPerformance(
  db: DB,
  published: PublishedGeneration[],
  opts: { from?: string | null; to?: string | null; labelIds?: string[] } = {},
): Promise<ScopedPerformance> {
  const labelIds = opts.labelIds ?? []
  const daily = await getScopedDailySeries(db, published, opts.from, opts.to, labelIds)
  if (daily.points.length === 0) return { generation: daily.generation, points: [] }

  const conds = [publishedFactsCondition(chartEventFacts.portfolioId, chartEventFacts.generation, published)]
  if (opts.from) conds.push(gte(chartEventFacts.eventDate, opts.from))
  if (opts.to) conds.push(lte(chartEventFacts.eventDate, opts.to))
  if (labelIds.length > 0) {
    const labelled = db
      .select({ id: positionLabels.positionId })
      .from(positionLabels)
      .where(inArray(positionLabels.labelId, labelIds))
    conds.push(inArray(chartEventFacts.positionId, labelled))
  }

  const rows = await db
    .select({
      date: chartEventFacts.eventDate,
      kind: chartEventFacts.receiptKind,
      amount: chartEventFacts.amountBase,
      txType: portfolioTransactions.type,
      txFee: portfolioTransactions.convertedFees,
    })
    .from(chartEventFacts)
    .leftJoin(portfolioTransactions, eq(portfolioTransactions.id, chartEventFacts.sourceTransactionId))
    .where(and(...conds))

  const income: DatedAmount[] = []
  const options: DatedAmount[] = []
  const contributions: DatedAmount[] = [] // cash ledger, legacy fallback only
  const capital: DatedAmount[] = [] // BUY − SELL of the scoped positions (label scopes)
  const distributions: DatedAmount[] = [] // dividends of the scoped positions (label scopes)
  for (const r of rows) {
    const amount = Number(r.amount)
    if (!Number.isFinite(amount)) continue
    if (r.kind === "dividend" || r.kind === "interest") {
      income.push({ date: r.date, amount })
      if (r.kind === "dividend") distributions.push({ date: r.date, amount })
    } else if (r.kind === "option") options.push({ date: r.date, amount })
    else if (r.kind === "contribution") contributions.push({ date: r.date, amount: Math.abs(amount) })
    else if (r.kind === "withdrawal") contributions.push({ date: r.date, amount: -Math.abs(amount) })
    else if (r.kind === "trade" && (r.txType === "BUY" || r.txType === "SELL")) {
      const fee = Number(r.txFee ?? 0)
      capital.push({ date: r.date, amount: r.txType === "BUY" ? amount + fee : -(amount - fee) })
    }
  }

  // Whole accounts read the same snapshots as /analytics (value includes cash, flows are
  // net_flow). Label scopes have no cash and no per-label external flow, so they use the
  // labelled positions and their trades. No snapshots at all (an unbackfilled portfolio)
  // falls back to the cash-ledger facts.
  const snapshots = labelIds.length === 0 ? await accountSnapshotSeries(db, published, opts.from, opts.to) : []

  if (snapshots.length > 0) {
    const dates = snapshots.map((p) => p.date)
    const dailyByDate = new Map(daily.points.map((p) => [p.date, p]))
    let basis = 0
    const cumIncome = sweep(dates, income)
    const cumOptions = sweep(dates, options)
    return {
      generation: daily.generation,
      points: snapshots.map((p, i) => {
        basis = dailyByDate.get(p.date)?.remainingBasis ?? basis
        return {
          date: p.date,
          value: p.value,
          capitalBasis: basis,
          invested: round(p.invested),
          cumulativeIncome: round(cumIncome[i]),
          cumulativeOptions: round(cumOptions[i]),
          netFlow: round(p.netFlow + p.entryFlow),
        }
      }),
    }
  }

  const dates = daily.points.map((p) => p.date)
  const cumIncome = sweep(dates, income)
  const cumOptions = sweep(dates, options)
  const scopedByLabel = labelIds.length > 0
  const cumInvested = sweep(dates, scopedByLabel ? capital : contributions)
  const cumDistributions = sweep(dates, scopedByLabel ? distributions : [])

  return {
    generation: daily.generation,
    points: daily.points.map((p, i) => ({
      date: p.date,
      value: p.value,
      capitalBasis: p.remainingBasis,
      invested: round(cumInvested[i]),
      cumulativeIncome: round(cumIncome[i]),
      cumulativeOptions: round(cumOptions[i]),
      // A dividend leaves the scope (a distribution), so the label's flow is the
      // capital delta minus the dividend delta. First point: no prior day, no flow.
      netFlow: scopedByLabel
        ? round(
            i === 0 ? 0 : cumInvested[i] - cumInvested[i - 1] - (cumDistributions[i] - cumDistributions[i - 1]),
          )
        : undefined,
    })),
  }
}

/**
 * Flow-mirrored benchmark series for the scoped accounts (feature #253,
 * sub-issue #273).
 *
 * Reuses the SAME engine as the portfolio analytics overlay
 * (`buildBenchmarkSeries`): the scoped accounts' external cash flows are
 * aggregated per day, the scope's starting value seeds the mirror, and each
 * requested symbol is mirrored into that flow schedule. No new pricing source
 * and no second benchmark engine. A symbol with no price history is omitted
 * (a coverage gap), never a flat/zero line.
 */

export interface BenchmarkSeries {
  symbol: string
  name: string
  /** Flow-mirrored absolute values (same currency as the portfolio line). */
  absoluteTimeSeries: Array<{ date: string; value: number }>
  /** Indexed values (first point = 100). */
  timeSeries: Array<{ date: string; value: number }>
  returnPercent: number
  volatility: number
}

export async function getScopedBenchmarkSeries(
  db: DB,
  published: PublishedGeneration[],
  opts: {
    from: string
    to: string
    baseCurrency: string
    authToken: string | null
    symbols: string[]
    labelIds?: string[]
  },
): Promise<BenchmarkSeries[]> {
  if (published.length === 0 || opts.symbols.length === 0) return []
  const labelIds = opts.labelIds ?? []
  const base = opts.baseCurrency.toUpperCase()

  const convert = async (from: string, amount: number): Promise<number | null> => {
    const f = (from || "").toUpperCase()
    if (!f) return null
    if (f === base) return amount
    const r = await resolvedFxRate(opts.authToken, f, base)
    return r ? amount * r.rate : null
  }

  // #156 — the mirror is neutral to the SAME flows the portfolio return is (see
  // getScopedPerformance): `net_flow` for whole accounts, trade flows for labels, and
  // it is seeded with the scope's value on its first visible day. The series is in the
  // accounts' base currency; it is converted into the display currency once.
  const perf = await getScopedPerformance(db, published, { from: opts.from, to: opts.to, labelIds })
  const [firstPublished] = published
  const [pfBase] = await db
    .select({ baseCurrency: portfolios.baseCurrency })
    .from(portfolios)
    .where(eq(portfolios.id, firstPublished.portfolioId))
    .limit(1)
  const toDisplay = await convert((pfBase?.baseCurrency ?? base).toUpperCase(), 1)
  const flows = new Map<string, number>()
  let seedValue = 0
  if (toDisplay != null) {
    seedValue = (perf.points[0]?.value ?? 0) * toDisplay
    if (perf.points[0]?.netFlow !== undefined) {
      for (const p of perf.points) if (p.netFlow) flows.set(p.date, p.netFlow * toDisplay)
    } else {
      // Legacy scope (no snapshots yet): the cash-ledger events by their own date, as
      // before, so a flow dated past the last fact day is not lost.
      const flowRows = await db
        .select({ date: chartEventFacts.eventDate, kind: chartEventFacts.receiptKind, amount: chartEventFacts.amountBase })
        .from(chartEventFacts)
        .where(
          and(
            publishedFactsCondition(chartEventFacts.portfolioId, chartEventFacts.generation, published),
            gte(chartEventFacts.eventDate, opts.from),
            lte(chartEventFacts.eventDate, opts.to),
            inArray(chartEventFacts.receiptKind, ["contribution", "withdrawal"]),
          ),
        )
      for (const r of flowRows) {
        const amount = Number(r.amount)
        if (!Number.isFinite(amount)) continue
        const delta = (r.kind === "contribution" ? 1 : -1) * Math.abs(amount) * toDisplay
        flows.set(r.date, (flows.get(r.date) ?? 0) + delta)
      }
    }
  }

  const out: BenchmarkSeries[] = []
  for (const symbol of opts.symbols) {
    try {
      const series = await buildBenchmarkSeries(symbol, opts.from, opts.to, opts.authToken ?? "", symbol, {
        db,
        baseCurrency: base,
        flows,
        seedValue,
        calcType: "timeWeighted",
      })
      if (!series) continue
      out.push({
        symbol: series.symbol,
        name: series.name,
        absoluteTimeSeries: series.absoluteTimeSeries,
        timeSeries: series.timeSeries,
        returnPercent: series.returnPercent,
        volatility: series.volatility,
      })
    } catch {
      // No price history / instruments unavailable: a coverage gap, not a 500
      // and never a fabricated flat benchmark line.
    }
  }
  return out
}

/**
 * Quarterly returns (feature #253, sub-issue #274).
 *
 * Two modes on the SAME quarter boundaries, from the scoped value/capital series:
 *   - `twr`: index-chained time-weighted return between quarter boundaries
 *     (flow-neutral, so a deposit is not a market gain).
 *   - `netGainChange`: the sheet-style `100 * ((Vq − Cq) − (Vprev − Cprev)) / Vq`,
 *     where `C` is cumulative EXTERNAL NET CONTRIBUTIONS — not remaining cost
 *     basis. A zero/unknown denominator is `null`, never 0 or infinity.
 * The first quarter is measured from the first visible point (or flagged
 * partial), and the current calendar quarter is always partial.
 */

export interface QuarterlyReturnPoint {
  quarter: string
  endingValue: number
  cumulativeNetContributions: number
  twr: number | null
  netGainChange: number | null
  partial: boolean
}

function quarterOf(date: string): { key: string; year: number; q: number; start: string } {
  const year = Number(date.slice(0, 4))
  const month = Number(date.slice(5, 7))
  const q = Math.floor((month - 1) / 3) + 1
  return { key: `${year}-Q${q}`, year, q, start: `${year}-${String((q - 1) * 3 + 1).padStart(2, "0")}-01` }
}

export function quarterlyReturns(series: ScopedPerformancePoint[], now: Date = new Date()): QuarterlyReturnPoint[] {
  if (series.length === 0) return []

  // Flow-neutral index over the whole series. The flow is the point's `netFlow` (#156:
  // the same one /analytics is neutral to); a legacy point without it falls back to the
  // change in cumulative net contributions.
  const values = series.map((p) => p.value)
  const flows = series.map((p, i) => p.netFlow ?? (i === 0 ? 0 : p.invested - series[i - 1].invested))
  const twrIndex = buildTwr(values, flows)

  const groups = new Map<string, { endingValue: number; invested: number; twrIndex: number; partial: boolean }>()
  for (let i = 0; i < series.length; i++) {
    const p = series[i]
    const { key } = quarterOf(p.date)
    groups.set(key, {
      endingValue: p.value,
      invested: p.invested,
      twrIndex: twrIndex[i] ?? 1,
      partial: false,
    })
  }

  const quarters = [...groups.keys()].sort()
  const current = quarterOf(new Date().toISOString().slice(0, 10)).key
  const firstKey = quarters[0]
  const firstStart = quarterOf(series[0].date).start
  const firstPartial = series[0].date > firstStart

  return quarters.map((q, idx) => {
    const g = groups.get(q)!
    const prev = idx > 0 ? groups.get(quarters[idx - 1]) : undefined
    const prevValue = prev?.endingValue ?? series[0].value
    const prevInvested = prev?.invested ?? series[0].invested
    // buildTwr's index is in percent (first point = 100), so the first quarter's
    // base is the first index, not 1.
    const prevIndex = prev?.twrIndex ?? twrIndex[0] ?? 100

    const twr =
      Number.isFinite(g.twrIndex) && prevIndex !== 0 ? round((g.twrIndex / prevIndex - 1) * 100) : null
    const denominator = g.endingValue
    const netGainChange =
      denominator !== 0
        ? round(100 * ((g.endingValue - g.invested) - (prevValue - prevInvested)) / denominator)
        : null

    return {
      quarter: q,
      endingValue: round(g.endingValue),
      cumulativeNetContributions: round(g.invested),
      twr,
      netGainChange,
      partial: q === current || (q === firstKey && firstPartial),
    }
  })
}
