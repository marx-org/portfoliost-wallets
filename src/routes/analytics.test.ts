/** analytics.test.ts (D48/D50) — benchmark overlay on GET /:id/analytics */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { createPortfolioRoutes, timeframeCutoff } from "./portfolios.js"
import { insertPosition, makeHarness } from "./test-utils.js"
import {
  portfolios,
  portfolioTransactions,
  valueSnapshots,
  portfolioCashTransactions,
  portfolioBackfillMetadata,
  labels,
  positionLabels,
} from "../db/schema.js"
import { calendarDays } from "../services/backfill.js"

function app(db: Parameters<typeof createPortfolioRoutes>[0]) {
  const a = new Hono()
  a.route("/api/portfolios", createPortfolioRoutes(db))
  return a
}

async function seedPortfolio(db: Awaited<ReturnType<typeof makeHarness>>["db"], userId: string) {
  const [pf] = await db
    .insert(portfolios)
    .values({ userId, name: "Analytics PF", baseCurrency: "USD" })
    .returning()
  return pf
}

async function seedSnapshots(
  db: Awaited<ReturnType<typeof makeHarness>>["db"],
  portfolioId: string,
  dates: string[],
) {
  for (const d of dates) {
    await db.insert(valueSnapshots).values({
      portfolioId,
      snapshotDate: d,
      value: "1000",
      invested: "900",
      netFlow: "0",
    })
  }
}

async function seedBuy(
  db: Awaited<ReturnType<typeof makeHarness>>["db"],
  userId: string,
  portfolioId: string,
  qty: number,
  price: number,
  date: string,
  totalAmount?: number,
) {
  await db.insert(portfolioTransactions).values({
    userId,
    portfolioId,
    type: "BUY",
    instrumentSymbol: "SPY",
    quantity: String(qty),
    price: String(price),
    currency: "USD",
    instrumentCurrency: "USD",
    totalAmount: String(totalAmount ?? qty * price),
    executedAt: new Date(`${date}T12:00:00Z`),
  })
  // §62.4 — pair a funding DEPOSIT (same magnitude/date) so the position's
  // cash nets to 0 and the benchmark overlay mirrors the capital deployment
  // as an external flow (D50 now mirrors dailyExternalFlows, not trades).
  await db.insert(portfolioCashTransactions).values({
    userId,
    portfolioId,
    type: "DEPOSIT",
    amount: String(totalAmount ?? qty * price),
    currency: "USD",
    transactionDate: date,
  })
}

function mockPriceBars(series: Record<string, { dates: string[]; closes: number[] }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string, init?: { headers?: Record<string, string> }) => {
      const sym = decodeURIComponent(String(url).match(/\/instruments\/([^/]+)\/price-bars/)?.[1] ?? "")
      void init
      const data = series[sym]
      // §63.10 — 404 is the documented "no data for this key" answer, so an
      // unresolvable benchmark ticker is dropped rather than aborting the request.
      if (!data) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ symbol: sym, dates: data.dates, closes: data.closes, stale: false }),
      })
    }),
  )
}

describe("GET /:id/analytics — benchmarks (D46/D48)", () => {
  beforeEach(() => { process.env.INSTRUMENTS_URL = "http://instruments:3000" })
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.INSTRUMENTS_URL })

  it("returns benchmarks: [] when no benchmarks param", async () => {
    const { db, user, headers } = await makeHarness("abe-no-param")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    await seedSnapshots(db, pf.id, calendarDays("2026-07-01", "2026-07-03"))

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.benchmarks).toEqual([])
  })

  it("normalizes a requested benchmark to an indexed line starting at 100", async () => {
    const { db, user, headers } = await makeHarness("abe-spy")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-05")
    await seedSnapshots(db, pf.id, days)
    mockPriceBars({ SPY: { dates: days, closes: days.map((_, i) => 100 + i * 10) } }) // 100..140

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.benchmarks).toHaveLength(1)
    const b = body.benchmarks[0]
    expect(b.symbol).toBe("SPY")
    expect(b.timeSeries[0].value).toBe(100)               // normalized start
    expect(b.timeSeries[b.timeSeries.length - 1].value).toBe(140) // 140/100×100
    expect(b.absoluteTimeSeries.map((p: { value: number }) => p.value)).toEqual([1000, 1100, 1200, 1300, 1400])
    expect(b.returnPercent).toBe(40)                       // (140/100−1)×100
    expect(b.timeSeries).toHaveLength(5)
  })

  it("mirrors the benchmark from the capital anchor, not an unfunded prefix (#146)", async () => {
    const { db, user, headers } = await makeHarness("abe-anchor")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const prefix = calendarDays("2026-01-01", "2026-01-31")
    const funded = calendarDays("2026-02-01", "2026-02-05")
    for (const d of prefix) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id, snapshotDate: d, value: "1000", invested: "0", netFlow: "0",
      })
    }
    for (const d of funded) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id, snapshotDate: d, value: "1200", invested: "900", netFlow: "0",
      })
    }
    mockPriceBars({ SPY: { dates: funded, closes: funded.map((_, i) => 100 + i * 10) } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    const b = (await res.json()).benchmarks[0]
    // The mirror starts on the day the portfolio's own return series starts, and
    // is seeded with that day's value: 1200 at a 100 close is 12 units, so the
    // second day (close 110) is 1320.
    expect(b.timeSeries).toHaveLength(funded.length)
    expect(b.absoluteTimeSeries[0].value).toBe(1200)
    expect(b.absoluteTimeSeries[1].value).toBeCloseTo(1320, 2)
  })

  it("returns no benchmarks when the window has no capital to mirror (#146)", async () => {
    const { db, user, headers } = await makeHarness("abe-no-capital")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-01-01", "2026-01-10")
    for (const d of days) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id, snapshotDate: d, value: "1000", invested: "0", netFlow: "0",
      })
    }
    mockPriceBars({ SPY: { dates: days, closes: days.map((_, i) => 100 + i * 10) } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    const body = await res.json()
    expect(body.benchmarks).toEqual([])
  })

  it("returns the absolute mirror with a visible mid-period deposit step", async () => {
    const { db, user, headers } = await makeHarness("abe-absolute-deposit")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await db.insert(portfolioCashTransactions).values({
      userId: user.id,
      portfolioId: pf.id,
      type: "DEPOSIT",
      amount: "1000",
      currency: "USD",
      transactionDate: days[1],
    })
    mockPriceBars({ SPY: { dates: days, closes: [100, 100, 100] } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const b = (await res.json()).benchmarks[0]

    // TWR correctly stays flat because the price is flat, while the absolute
    // synthetic investment visibly receives the deposit on the second day.
    expect(b.timeSeries.map((p: { value: number }) => p.value)).toEqual([100, 100, 100])
    expect(b.absoluteTimeSeries.map((p: { value: number }) => p.value)).toEqual([1000, 2000, 2000])
  })

  it("keeps the benchmark line moving over a multi-year ALL window", async () => {
    // pfire-docs#137 — ALL is the window the user saw flat. The backend must
    // return a moving index across the whole history, not a degenerate one.
    const { db, user, headers } = await makeHarness("abe-all")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2022-07-01", "2026-10-10")
    await seedSnapshots(db, pf.id, days)
    mockPriceBars({ SPY: { dates: days, closes: days.map((_, i) => 100 + i * 0.05) } }) // 100..~179

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.benchmarks).toHaveLength(1)
    const b = body.benchmarks[0]
    expect(b.timeSeries).toHaveLength(days.length)
    expect(b.timeSeries[0].value).toBeCloseTo(100, 1)
    expect(b.timeSeries[b.timeSeries.length - 1].value).toBeGreaterThan(130)
  })

  it("falls back to the raw indexed benchmark after a withdrawal exhausts the mirror", async () => {
    const { db, user, headers } = await makeHarness("abe-withdrawal")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-05")
    await seedSnapshots(db, pf.id, days)
    await db.insert(portfolioCashTransactions).values({
      userId: user.id,
      portfolioId: pf.id,
      type: "WITHDRAWAL",
      amount: "-2000",
      currency: "USD",
      transactionDate: days[2],
    })
    mockPriceBars({ SPY: { dates: days, closes: days.map((_, i) => 100 + i * 10) } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const b = (await res.json()).benchmarks[0]
    expect(b.timeSeries.map((p: { value: number }) => p.value)).toEqual([100, 110, 120, 130, 140])
    expect(b.absoluteTimeSeries.map((p: { value: number }) => p.value)).toEqual([1000, 1100, 0, 0, 0])
    expect(b.returnPercent).toBe(40)
  })

  /**
   * #175 — a VIRTUAL portfolio is a label view over positions another portfolio
   * owns. It has no cash ledger (PROD `V: Spółki dywidendowe`: 0 rows in
   * `portfolio_cash_transactions`), so the D50 mirror's flow map was empty and
   * the overlay degenerated to `seed × priceRatio`: on the ALL window the SPY
   * line ran 5,639.60 → 9,457.81 PLN (1.6771 = SPY 727.025/433.518) while the
   * portfolio itself ran 5,639.60 → 318,919.77. The mirror must use the same
   * flows the snapshots store (#151): the member trades.
   */
  it("mirrors a virtual portfolio's trade flows, not its empty cash ledger (#175)", async () => {
    const { db, user, headers } = await makeHarness("abe-virtual-mirror")
    const a = app(db)
    const [source] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "Source", baseCurrency: "USD" })
      .returning()
    const [label] = await db
      .insert(labels)
      .values({ userId: user.id, name: "Dividends", color: "#000000" })
      .returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "V", baseCurrency: "USD", isVirtual: true, labelId: label.id })
      .returning()
    const position = await insertPosition(db, {
      userId: user.id,
      portfolioId: source.id,
      symbol: "SPY",
      quantity: "10",
      averageCostBasis: "100",
      instrumentCurrency: "USD",
      isOpen: true,
    })
    await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })

    const buy = (date: string, qty: number, price: number) =>
      db.insert(portfolioTransactions).values({
        userId: user.id,
        portfolioId: source.id,
        positionId: position.id,
        type: "BUY",
        instrumentSymbol: "SPY",
        quantity: String(qty),
        price: String(price),
        currency: "USD",
        instrumentCurrency: "USD",
        totalAmount: String(qty * price),
        convertedTotalAmount: String(qty * price),
        executedAt: new Date(`${date}T12:00:00Z`),
      })
    await buy("2022-01-04", 10, 100) // 1,000 deployed
    await buy("2024-01-02", 20, 100) // 2,000 more

    const days = calendarDays("2022-01-04", "2024-01-05")
    for (const d of days) {
      const funded = d >= "2024-01-02"
      await db.insert(valueSnapshots).values({
        portfolioId: virtual.id,
        snapshotDate: d,
        value: funded ? "3000" : "1000",
        invested: funded ? "3000" : "1000",
        netFlow: d === "2022-01-04" ? "1000" : funded && d === "2024-01-02" ? "2000" : "0",
      })
    }
    // Flat benchmark price: every movement in the mirror must come from a flow.
    mockPriceBars({ SPY: { dates: days, closes: days.map(() => 100) } })

    const res = await a.request(`/api/portfolios/${virtual.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const b = (await res.json()).benchmarks[0]
    const values = b.absoluteTimeSeries.map((p: { value: number }) => p.value)

    expect(values[0]).toBe(1000)
    const i = days.indexOf("2024-01-02")
    expect(values[i - 1]).toBe(1000)
    expect(values[i]).toBe(3000)
    expect(values.at(-1)).toBe(3000)
    // The shape the bug produced: seed, never topped up.
    expect(values).not.toEqual(days.map(() => 1000))
  })

  it("treats a virtual portfolio's dividend as a dated distribution in the mirror (#175)", async () => {
    // Same window as above plus a dividend on 2023-06-15. #151 makes a dividend
    // a negative flow for the return engine (net_flow = BUY − SELL − DIV), and
    // the mirror is neutral to exactly those flows, so the benchmark position
    // shrinks by the payout rather than ignoring it.
    const { db, user, headers } = await makeHarness("abe-virtual-dividend")
    const a = app(db)
    const [source] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "Source", baseCurrency: "USD" })
      .returning()
    const [label] = await db
      .insert(labels)
      .values({ userId: user.id, name: "Dividends", color: "#000000" })
      .returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "V", baseCurrency: "USD", isVirtual: true, labelId: label.id })
      .returning()
    const position = await insertPosition(db, {
      userId: user.id,
      portfolioId: source.id,
      symbol: "SPY",
      quantity: "10",
      averageCostBasis: "100",
      instrumentCurrency: "USD",
      isOpen: true,
    })
    await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })
    await db.insert(portfolioTransactions).values({
      userId: user.id,
      portfolioId: source.id,
      positionId: position.id,
      type: "BUY",
      instrumentSymbol: "SPY",
      quantity: "10",
      price: "100",
      currency: "USD",
      instrumentCurrency: "USD",
      totalAmount: "1000",
      convertedTotalAmount: "1000",
      executedAt: new Date("2022-01-04T12:00:00Z"),
    })
    await db.insert(portfolioTransactions).values({
      userId: user.id,
      portfolioId: source.id,
      positionId: position.id,
      type: "DIVIDEND",
      instrumentSymbol: "SPY",
      quantity: "10",
      price: "20",
      currency: "USD",
      instrumentCurrency: "USD",
      totalAmount: "200",
      convertedTotalAmount: "200",
      executedAt: new Date("2023-06-15T12:00:00Z"),
    })

    const days = calendarDays("2022-01-04", "2023-06-16")
    for (const d of days) {
      await db.insert(valueSnapshots).values({
        portfolioId: virtual.id,
        snapshotDate: d,
        value: "1000",
        invested: "1000",
        netFlow: d === "2022-01-04" ? "1000" : d === "2023-06-15" ? "-200" : "0",
      })
    }
    mockPriceBars({ SPY: { dates: days, closes: days.map(() => 100) } })

    const res = await a.request(`/api/portfolios/${virtual.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    const b = (await res.json()).benchmarks[0]
    const values = b.absoluteTimeSeries.map((p: { value: number }) => p.value)
    expect(values[days.indexOf("2023-06-14")]).toBe(1000)
    expect(values.at(-1)).toBe(800)
    // `returnPercent` is still the market's own return: the mirror's TWR with a
    // flat price is 0 regardless of how the flows move the position size.
    expect(b.returnPercent).toBe(0)
  })

  it("mirrors a virtual portfolio from its stored net_flow when the label no longer resolves a trade (#175)", async () => {
    // PROD `V: Portfel TT`: its snapshots carry net_flow (30 flow days, 36,453 PLN
    // total) but the label now matches no transaction, so a mirror that re-reads
    // member trades would still be flat. The flow map must come from the series
    // the mirror is drawn against.
    const { db, user, headers } = await makeHarness("abe-virtual-stored-flow")
    const a = app(db)
    const [label] = await db
      .insert(labels)
      .values({ userId: user.id, name: "TT", color: "#000000" })
      .returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "V: TT", baseCurrency: "PLN", isVirtual: true, labelId: label.id })
      .returning()

    const days = calendarDays("2022-03-18", "2022-03-22")
    const net: Record<string, number> = { "2022-03-18": 206.41, "2022-03-20": 1000 }
    for (const d of days) {
      const funded = d >= "2022-03-20"
      await db.insert(valueSnapshots).values({
        portfolioId: virtual.id,
        snapshotDate: d,
        value: String(funded ? 1210.37 : 210.37),
        invested: String(funded ? 1206.41 : 206.41),
        netFlow: String(net[d] ?? 0),
      })
    }
    mockPriceBars({ SPY: { dates: days, closes: days.map(() => 100) } })

    const res = await a.request(`/api/portfolios/${virtual.id}/analytics?timeframe=ALL&benchmarks=SPY`, { headers })
    const b = (await res.json()).benchmarks[0]
    const values = b.absoluteTimeSeries.map((p: { value: number }) => p.value)
    expect(values[0]).toBeCloseTo(210.37, 2)
    expect(values[1]).toBeCloseTo(210.37, 2)
    expect(values[2]).toBeCloseTo(1210.37, 2)
    expect(values.at(-1)).toBeCloseTo(1210.37, 2)
  })

  it("leaves a regular portfolio's benchmark mirror on the cash ledger (#175)", async () => {
    // The fix is virtual-only. A regular portfolio's flows are its deposits, and
    // reading them from the member trades instead would double-count, since a
    // BUY is funded by a DEPOSIT row that already reaches the mirror.
    const { db, user, headers } = await makeHarness("abe-regular-mirror")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await seedBuy(db, user.id, pf.id, 10, 100, days[1]) // DEPOSIT 1000 + BUY 10 @100
    mockPriceBars({ SPY: { dates: days, closes: [100, 100, 100] } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y&benchmarks=SPY`, { headers })
    const b = (await res.json()).benchmarks[0]
    expect(b.absoluteTimeSeries.map((p: { value: number }) => p.value)).toEqual([1000, 2000, 2000])
  })

  it("drops unknown tickers and still returns portfolio series", async () => {
    const { db, user, headers } = await makeHarness("abe-unknown")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-02")
    await seedSnapshots(db, pf.id, days)
    mockPriceBars({}) // no ticker resolvable

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?benchmarks=NOPE`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.benchmarks).toEqual([])
    expect(body.performance.timeSeries.length).toBe(2)
    // the "invested" line (cumulative net money-in) rides along per point
    expect(body.performance.timeSeries[0].invested).toBe(900)
  })

  it("surfaces gapSymbols when a held symbol had no price bar (§63.8)", async () => {
    const { db, user, headers } = await makeHarness("gap-api")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    // a held symbol the last backfill pass couldn't price → the value is partial
    await db.insert(portfolioBackfillMetadata).values({
      portfolioId: pf.id,
      status: "complete",
      gapSymbols: ["BBB"],
    })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.gapSymbols).toEqual(["BBB"])
  })

  it("omits gapSymbols (null) when every held symbol is priced", async () => {
    const { db, user, headers } = await makeHarness("gap-api-clean")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await db.insert(portfolioBackfillMetadata).values({ portfolioId: pf.id, status: "complete", gapSymbols: null })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    const body = await res.json()
    expect(body.gapSymbols).toBeNull()
    expect(body.heldGapSymbols).toBeNull()
  })

  /**
   * §72.30 — the API must return BOTH claims, because they are different. This is
   * the shape PROD was in on 2026-10-01 and the reason a UI built on
   * `gapSymbols` alone told the user their value was short when it was complete:
   * a window-wide list of symbols that had all been sold by the last day.
   */
  it("separates the window-wide history gap from the still-held current gap (§72.30)", async () => {
    const { db, user, headers } = await makeHarness("gap-api-split")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await db.insert(portfolioBackfillMetadata).values({
      portfolioId: pf.id,
      status: "complete",
      // SOLD was held earlier and closed; HELD is still held. Only HELD makes
      // the CURRENT value a partial sum.
      gapSymbols: ["SOLD", "HELD"],
      heldGapSymbols: ["HELD"],
    })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    const body = await res.json()
    expect(body.gapSymbols).toEqual(["SOLD", "HELD"])
    expect(body.heldGapSymbols).toEqual(["HELD"])
  })

  it("does not report a current gap for a row written before the split existed", async () => {
    // A pre-migration row has gapSymbols and no heldGapSymbols. Falling back to
    // the full list would re-introduce exactly the false warning the split
    // removed, so an unknown subset must read as "no confirmed current gap".
    const { db, user, headers } = await makeHarness("gap-api-legacy")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await db
      .insert(portfolioBackfillMetadata)
      .values({ portfolioId: pf.id, status: "complete", gapSymbols: ["OLD"], heldGapSymbols: null })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    const body = await res.json()
    expect(body.gapSymbols).toEqual(["OLD"])
    expect(body.heldGapSymbols).toBeNull()
  })

  /**
   * §72.21 — the THIRD coverage claim, and the only one about steps in the middle
   * of a series. `gapSymbols` catches a prefix hole and reads as "no history";
   * `heldGapSymbols` catches "today is short". A symbol priced every day but a
   * few is neither, is not flagged by either, and renders as a fake return —
   * which is the shape §72.17's damage took.
   */
  it("surfaces fxCoverageHoles alongside the other two, as counts (§72.21)", async () => {
    const { db, user, headers } = await makeHarness("fxholes-api")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    // AAA: a prefix hole, so it is BOTH a gapSymbol and an FX hole — the overlap
    // is allowed and the two mean different things by each. BBB: scattered only.
    await db.insert(portfolioBackfillMetadata).values({
      portfolioId: pf.id,
      status: "complete",
      gapSymbols: ["AAA"],
      heldGapSymbols: ["AAA"],
      fxCoverageHoles: { AAA: 12, BBB: 2 },
    })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.fxCoverageHoles).toEqual({ AAA: 12, BBB: 2 })
    expect(body.gapSymbols).toEqual(["AAA"])
    expect(body.heldGapSymbols).toEqual(["AAA"])
  })

  it("reports fxCoverageHoles null for a portfolio with no holes, and for a legacy row", async () => {
    // Two different absences that must not look alike to a consumer: "measured,
    // clean" and "not measured". Both null here, which is why the contract says
    // absent rather than {} — a UI cannot claim clean history on an unmeasured row.
    const { db, user, headers } = await makeHarness("fxholes-api-null")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    await db
      .insert(portfolioBackfillMetadata)
      .values({ portfolioId: pf.id, status: "complete", gapSymbols: null, fxCoverageHoles: null })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    const body = await res.json()
    expect(body.fxCoverageHoles).toBeNull()
  })

  it("accepts benchmarkCalcType param without error", async () => {
    const { db, user, headers } = await makeHarness("abe-calc")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-03")
    await seedSnapshots(db, pf.id, days)
    mockPriceBars({ QQQ: { dates: days, closes: days.map((_, i) => 200 - i * 10) } })

    const res = await a.request(
      `/api/portfolios/${pf.id}/analytics?benchmarks=QQQ&benchmarkCalcType=moneyWeighted`,
      { headers },
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.benchmarks).toHaveLength(1)
    expect(body.benchmarks[0].symbol).toBe("QQQ")
  })

  it("mirrors a mid-window BUY into the benchmark (D50)", async () => {
    const { db, user, headers } = await makeHarness("abe-mirror")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-05")
    await seedSnapshots(db, pf.id, days)
    // A $1500 BUY on 2026-07-04 (SPY close 130) — the visible portfolio value
    // starts at 1000 while invested capital is 900, proving the benchmark uses
    // the chart's common starting value rather than the invested line.
    await seedBuy(db, user.id, pf.id, 10, 150, "2026-07-04", 1500)
    mockPriceBars({ SPY: { dates: days, closes: days.map((_, i) => 100 + i * 10) } }) // 100..140

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y&benchmarks=SPY`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()

    // Pure price index would be 140; mirroring the $1500 BUY dilutes the
    // indexed TWR line because capital was deployed at 130, not at 100.
    const b = body.benchmarks[0]
    expect(b.timeSeries[0].value).toBe(100)
    expect(b.timeSeries[b.timeSeries.length - 1].value).toBeCloseTo(134.02, 1)
    expect(b.absoluteTimeSeries[3].value).toBeCloseTo(2800, 4)
    expect(b.absoluteTimeSeries[4].value).toBeCloseTo(3015.38, 2)
    expect(b.returnPercent).toBeCloseTo(34.02, 1)
  })

  it("returns portfolio series unaffected by benchmark mirroring", async () => {
    const { db, user, headers } = await makeHarness("abe-mirror2")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    const days = calendarDays("2026-07-01", "2026-07-04")
    await seedSnapshots(db, pf.id, days)
    await seedBuy(db, user.id, pf.id, 5, 100, "2026-07-02", 500)
    mockPriceBars({ GOOGL: { dates: days, closes: days.map((_, i) => 100 + i * 5) } })

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y&benchmarks=GOOGL&benchmarkCalcType=simple`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.timeSeries).toHaveLength(4)
    expect(body.benchmarks).toHaveLength(1)
  })

  it("reports pending rather than a flat placeholder while virtual history is being built", async () => {
    const { db, user, headers } = await makeHarness("analytics-virtual-pending")
    const a = app(db)
    const source = await seedPortfolio(db, user.id)
    const [label] = await db
      .insert(labels)
      .values({ userId: user.id, name: "Pending history", color: "#000000" })
      .returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "Virtual pending", baseCurrency: "USD", isVirtual: true, labelId: label.id })
      .returning()
    const position = await insertPosition(db, {
      userId: user.id,
      portfolioId: source.id,
      symbol: "SPY",
      quantity: "2",
      averageCostBasis: "100",
      instrumentCurrency: "USD",
      isOpen: true,
    })
    await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })
    const executedAt = new Date()
    executedAt.setUTCDate(executedAt.getUTCDate() - 3)
    await db.insert(portfolioTransactions).values({
      userId: user.id,
      portfolioId: source.id,
      positionId: position.id,
      type: "BUY",
      instrumentSymbol: "SPY",
      quantity: "2",
      price: "100",
      currency: "USD",
      instrumentCurrency: "USD",
      totalAmount: "200",
      executedAt,
    })
    await db.insert(portfolioBackfillMetadata).values({ portfolioId: virtual.id, status: "pending" })

    const res = await a.request(`/api/portfolios/${virtual.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.backfillStatus).toBe("pending")
    expect(body.performance.timeSeries).toEqual([])
  })

  it("computes monthly returns as flow-adjusted TWR month-over-month (D50)", async () => {
    const { db, user, headers } = await makeHarness("abe-monthly-twrs")
    const a = app(db)
    const pf = await seedPortfolio(db, user.id)
    // July: 100 -> 102 (+2%). August starts flat (twr 102) while a $50k
    // deposit balloons the raw value to 52000; the twr stays flat (102) and
    // only the final move (+2%) shows in August.
    const rows = [
      { d: "2026-07-01", value: "1000", twr: "100" },
      { d: "2026-07-31", value: "1020", twr: "102" },
      { d: "2026-08-15", value: "52000", twr: "102" },
      { d: "2026-08-31", value: "53040", twr: "104.04" },
    ]
    for (const r of rows) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id,
        snapshotDate: r.d,
        value: r.value,
        invested: "1000",
        netFlow: "0",
        cumulativeTwr: r.twr,
      })
    }
    await seedBuy(db, user.id, pf.id, 1, 50000, "2026-08-02", 50000)

    const res = await a.request(`/api/portfolios/${pf.id}/analytics?timeframe=1Y`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.monthlyReturns).toEqual([
      { month: "2026-07", returnPercent: 2 },
      { month: "2026-08", returnPercent: 2 },
    ])
  })
})

/**
 * §82.1 — the flow-neutral TWR p.a. on `performance.annualizedReturn`, the
 * number the Performance tab's "TWR p.a." tile reads. Declared in the contract
 * since D86 and computed by `/risk-metrics`, but never returned here.
 */
describe("GET /:id/analytics — performance.annualizedReturn (§82.1)", () => {
  /** n consecutive calendar days from `from`, so elapsed days = n − 1. */
  function daysFrom(from: string, n: number): string[] {
    return calendarDays(from, new Date(Date.parse(`${from}T00:00:00Z`) + (n - 1) * 86400000).toISOString().slice(0, 10))
  }

  /** A TWR index rising linearly from `from` to `to`, one point per day. */
  async function seedTwr(
    db: Awaited<ReturnType<typeof makeHarness>>["db"],
    portfolioId: string,
    dates: string[],
    from: number,
    to: number,
  ) {
    for (let i = 0; i < dates.length; i++) {
      await db.insert(valueSnapshots).values({
        portfolioId,
        snapshotDate: dates[i],
        value: "1000",
        invested: "900",
        netFlow: "0",
        cumulativeTwr: String(from + ((to - from) * i) / (dates.length - 1)),
      })
    }
  }

  async function annualizedFor(dates: string[], from: number, to: number) {
    const { db, user, headers } = await makeHarness(`ann-${dates.length}-${from}-${to}`)
    const pf = await seedPortfolio(db, user.id)
    await seedTwr(db, pf.id, dates, from, to)
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    return body.performance as {
      annualizedReturn: number | null
      annualizedReturnWithheldReason: string | null
    }
  }

  it("annualises the flow-neutral index over ELAPSED CALENDAR DAYS", async () => {
    // 366 points = 365 elapsed days, index 100 → 110. Exponent 365/365 = 1, so
    // the answer is the period return itself: exactly 10%. This is the §81.2
    // exponent pinned through the route rather than through riskMetrics.test.ts.
    const p = await annualizedFor(daysFrom("2025-01-01", 366), 100, 110)
    expect(p.annualizedReturn).toBe(10)
    expect(p.annualizedReturnWithheldReason).toBeNull()
  })

  it("reports a percent, not a fraction (unit split with /risk-metrics is deliberate)", async () => {
    const p = await annualizedFor(daysFrom("2025-01-01", 366), 100, 110)
    // A fraction would read 0.1 here; the siblings in `performance.*` are percents.
    expect(p.annualizedReturn).not.toBeCloseTo(0.1, 3)
    expect(p.annualizedReturn).toBe(10)
  })

  it("compounds the 365/364 exponent for a 365-POINT (364-day) span", async () => {
    // The plan's original fixture said "365 points → 10". A point count is not a
    // day count: 365 daily points span 364 days, so the exponent is 365/364 and
    // the answer is slightly ABOVE the period return. Pinning it stops anyone
    // "simplifying" the exponent back to 1.
    const p = await annualizedFor(daysFrom("2025-01-01", 365), 100, 110)
    expect(p.annualizedReturn).toBeCloseTo((1.1 ** (365 / 364) - 1) * 100, 2)
    expect(p.annualizedReturn).toBe(10.03)
  })

  it("withholds below 60 points, returning null and the reason rather than a bigger number", async () => {
    const p = await annualizedFor(daysFrom("2025-01-01", 59), 100, 110)
    expect(p.annualizedReturn).toBeNull()
    expect(p.annualizedReturnWithheldReason).toBe("insufficient_history")
  })

  it("withholds a ≥60-point series that spans under 90 calendar days", async () => {
    const p = await annualizedFor(daysFrom("2025-01-01", 80), 100, 110) // 79 days
    expect(p.annualizedReturn).toBeNull()
    expect(p.annualizedReturnWithheldReason).toBe("insufficient_history")
  })

  /**
   * A deliberate deviation from the plan's original wording, which wanted a
   * 91-point (one quarter) series withheld as "under a full year". §82.1 also
   * required reusing `annualizedReturnWithheldReason` verbatim so this tile and
   * the Risk tab can never disagree about the same window — and that predicate's
   * floor is 60 points AND 90 days, which a quarter clears. One source of truth
   * won: the tile annualises a quarter exactly as the Risk tab already does.
   */
  it("annualises a quarter (91 points, 90 days) — the shared predicate, not a full-year gate", async () => {
    const p = await annualizedFor(daysFrom("2025-01-01", 91), 100, 110)
    expect(p.annualizedReturnWithheldReason).toBeNull()
    expect(p.annualizedReturn).toBeCloseTo((1.1 ** (365 / 90) - 1) * 100, 2)
    expect(p.annualizedReturn).toBeGreaterThan(10) // annualising a quarter exceeds it
  })

  it("withholds a series whose cumulative_twr is absent (a null is a gap, not a −100% day)", async () => {
    const { db, user, headers } = await makeHarness("ann-null-twr")
    const pf = await seedPortfolio(db, user.id)
    await seedSnapshots(db, pf.id, daysFrom("2025-01-01", 200)) // no cumulative_twr at all
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    const body = await res.json()
    expect(body.performance.annualizedReturn).toBeNull()
    expect(body.performance.annualizedReturnWithheldReason).toBe("insufficient_history")
  })

  it("leaves timeWeightedReturn untouched — the two read different columns", async () => {
    // `timeWeightedReturn` is the WHOLE window's period return (index − 100);
    // `annualizedReturn` rescales that same window to a year. They are equal
    // only when the window is exactly a year, so collapsing them would be a
    // silent 4x error on a 3M view.
    const p = await (async () => {
      const { db, user, headers } = await makeHarness("ann-vs-twr")
      const pf = await seedPortfolio(db, user.id)
      await seedTwr(db, pf.id, daysFrom("2025-01-01", 366), 100, 110)
      const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
      return (await res.json()).performance as { timeWeightedReturn: number; annualizedReturn: number }
    })()
    expect(p.timeWeightedReturn).toBe(10)
    expect(p.annualizedReturn).toBe(10) // equal only because the span IS a year
  })

  it("re-anchors a window that opens mid-history: the period return is last/first, not last−100 (#268)", async () => {
    // The stored index is 100-based over ALL history, so a window that starts
    // later opens at some level L ≠ 100. Reading `last − 100` reported the
    // index level as a return (16 032,29 % where the period return was
    // 1 202,57 %). The response re-anchors on the window's first capital day.
    const p = await (async () => {
      const { db, user, headers } = await makeHarness("ann-reanchor")
      const pf = await seedPortfolio(db, user.id)
      await seedTwr(db, pf.id, daysFrom("2025-01-01", 366), 1238.5, 16132.29)
      const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
      return (await res.json()).performance as {
        timeWeightedReturn: number
        annualizedReturn: number
        timeSeries: Array<{ cumulativeTwr?: number }>
      }
    })()
    expect(p.timeWeightedReturn).toBeCloseTo(1202.57, 2)
    expect(p.annualizedReturn).toBeCloseTo(1202.57, 2)
    // 100 at the window's opening capital day, not 1238.5.
    expect(p.timeSeries[0].cumulativeTwr).toBe(100)
  })

  it("withholds every return when the window has no capital at all (#268)", async () => {
    // PROD f7f11a97… ("V: Portfel TT"): a virtual portfolio whose trades have
    // no cash behind them. `invested` is 0 on every day while `value` climbs
    // with each purchase, so `buildTwr` books the acquisitions as gains and
    // the tile read `TWR p.a. +1202,57 %` for a portfolio down 12,8 %.
    const { db, user, headers } = await makeHarness("ann-no-capital")
    const pf = await seedPortfolio(db, user.id)
    const dates = daysFrom("2025-01-01", 366)
    for (let i = 0; i < dates.length; i++) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id,
        snapshotDate: dates[i],
        value: String(1000 + i * 90), // purchases inflate the value
        invested: "0", // …with no money behind them
        netFlow: "0",
        cumulativeTwr: String(1238.5 + i * 40),
        cumulativeMwr: String(1238.5 + i * 40),
        cumulativeSimple: String(1238.5 + i * 40),
      })
    }
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.annualizedReturn).toBeNull()
    expect(body.performance.annualizedReturnWithheldReason).toBe("no_capital")
    expect(body.performance.timeWeightedReturn).toBeNull()
    expect(body.performance.moneyWeightedReturn).toBeNull()
    expect(body.performance.simpleReturnPercent).toBeUndefined()
    expect(body.performance.xirr).toBeNull()
    expect(body.performance.xirrWithheldReason).toBe("no_capital")
    // #146 — with a zero capital basis the money line cannot claim the whole
    // value as a return either.
    expect(body.performance.capitalBasis).toBe(0)
    expect(body.performance.totalReturn).toBe(0)
    expect(body.performance.totalReturnPercent).toBe(0)
    // No return is claimed on any day, but the levels stay on the series.
    expect(body.performance.timeSeries.every((p: { cumulativeTwr?: number }) => p.cumulativeTwr === undefined)).toBe(true)
    expect(body.performance.timeSeries[0].value).toBe(1000)
  })

  it("carries pre-capital days as levels on a flat 100 baseline and measures from the anchor (#146)", async () => {
    const { db, user, headers } = await makeHarness("ann-prefix")
    const pf = await seedPortfolio(db, user.id)
    const prefix = daysFrom("2025-01-01", 31)
    const funded = daysFrom("2025-02-01", 120)
    for (const d of prefix) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id,
        snapshotDate: d,
        value: "1000",
        invested: "0",
        netFlow: "0",
        cumulativeTwr: "1238.5",
        cumulativeMwr: "1238.5",
        cumulativeSimple: "1238.5",
      })
    }
    for (let i = 0; i < funded.length; i++) {
      const idx = 1238.5 + ((16132.29 - 1238.5) * i) / (funded.length - 1)
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id,
        snapshotDate: funded[i],
        value: "1200",
        invested: "900",
        netFlow: "0",
        cumulativeTwr: String(idx),
        cumulativeMwr: String(idx),
        cumulativeSimple: String(idx),
      })
    }
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    const perf = (await res.json()).performance as {
      timeSeries: Array<{ date: string; value: number; cumulativeTwr?: number }>
      timeWeightedReturn: number
      monthlyReturns: Array<{ month: string; returnPercent: number }>
    }
    // The levels are still on the series, but they carry the baseline, not the
    // stored all-history index level.
    expect(perf.timeSeries[0].value).toBe(1000)
    expect(perf.timeSeries[0].cumulativeTwr).toBe(100)
    expect(perf.timeWeightedReturn).toBeCloseTo(1202.57, 2)
    // Months before the anchor have no return to report, so they are not rows —
    // the same shape `mergedAnalytics` produces.
    expect(perf.monthlyReturns[0].month).toBe("2025-02")
  })
})

describe("timeframeCutoff (1W/1M/3M windowing)", () => {
  const now = new Date("2026-09-05T12:00:00Z")

  it("maps 1W to 7 calendar days back", () => {
    expect(timeframeCutoff("1W", now)).toBe("2026-08-29")
  })

  it("maps 1M/3M/6M/1Y/2Y by calendar month", () => {
    expect(timeframeCutoff("1M", now)).toBe("2026-08-05")
    expect(timeframeCutoff("3M", now)).toBe("2026-06-05")
    expect(timeframeCutoff("6M", now)).toBe("2026-03-05")
    expect(timeframeCutoff("1Y", now)).toBe("2025-09-05")
    expect(timeframeCutoff("2Y", now)).toBe("2024-09-05")
  })

  it("accepts lower-case and falls back to ALL for unknown/ALL", () => {
    expect(timeframeCutoff("1w", now)).toBe("2026-08-29")
    expect(timeframeCutoff("ALL", now)).toBeNull()
    expect(timeframeCutoff("YTD", now)).toBeNull()
    expect(timeframeCutoff("", now)).toBeNull()
  })
})

/**
 * §284 — the annualised money-weighted rate (`performance.xirr`) and its
 * withheld reason. Distinct from `moneyWeightedReturn` (the period MWR index),
 * which the "XIRR" tile used to show, producing an impossible 183% annual rate.
 */
describe("GET /:id/analytics — performance.xirr (§284)", () => {
  function daysFrom(from: string, n: number): string[] {
    return calendarDays(from, new Date(Date.parse(`${from}T00:00:00Z`) + (n - 1) * 86400000).toISOString().slice(0, 10))
  }

  async function seedLinear(
    db: Awaited<ReturnType<typeof makeHarness>>["db"],
    portfolioId: string,
    dates: string[],
    from: number,
    to: number,
  ) {
    for (let i = 0; i < dates.length; i++) {
      const value = from + ((to - from) * i) / (dates.length - 1)
      await db.insert(valueSnapshots).values({
        portfolioId,
        snapshotDate: dates[i],
        value: String(value),
        invested: String(from),
        netFlow: "0",
      })
    }
  }

  async function xirrFor(dates: string[], from: number, to: number) {
    const { db, user, headers } = await makeHarness(`xirr-${dates.length}-${from}-${to}`)
    const pf = await seedPortfolio(db, user.id)
    await seedLinear(db, pf.id, dates, from, to)
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    return body.performance as {
      moneyWeightedReturn: number | null
      xirr: number | null
      xirrWithheldReason: string | null
    }
  }

  it("annualises a one-year +10% history to ~10%, not the period index", async () => {
    const p = await xirrFor(daysFrom("2025-01-01", 366), 1000, 1100)
    expect(p.xirr).not.toBeNull()
    expect(p.xirr!).toBeCloseTo(10, 1)
    expect(p.xirrWithheldReason).toBeNull()
  })

  it("withholds an absurd near-total-gain history instead of a garbage rate", async () => {
    // 1 → 20,000,001 in a year is a ~2e7 annualised rate; the sane-rate guard
    // must withhold it (the shape behind the old 183% blow-up).
    const p = await xirrFor(daysFrom("2025-01-01", 366), 1, 20_000_001)
    expect(p.xirr).toBeNull()
    expect(p.xirrWithheldReason).toBe("insufficient_history")
  })
})

/**
 * §286 — income (dividends + interest) on the analytics payloads. A flow, not a
 * snapshot: summed from DIVIDEND + INTEREST transactions over the window.
 */
describe("GET analytics — performance.income (§286)", () => {
  async function seedIncome(
    db: Awaited<ReturnType<typeof makeHarness>>["db"],
    userId: string,
    portfolioId: string,
    type: string,
    totalAmount: number,
    date: string,
    convertedTotalAmount?: number,
  ) {
    await db.insert(portfolioTransactions).values({
      userId,
      portfolioId,
      type,
      instrumentSymbol: "SPY",
      quantity: "1",
      price: "0",
      currency: "USD",
      instrumentCurrency: "USD",
      totalAmount: String(totalAmount),
      convertedTotalAmount: convertedTotalAmount != null ? String(convertedTotalAmount) : null,
      executedAt: new Date(`${date}T12:00:00Z`),
    })
  }

  it("sums net dividends + interest over the window, per portfolio", async () => {
    const { db, user, headers } = await makeHarness("income-per-portfolio")
    const pf = await seedPortfolio(db, user.id)
    await seedSnapshots(db, pf.id, ["2025-01-01", "2025-06-01", "2025-12-31"])
    await seedIncome(db, user.id, pf.id, "DIVIDEND", 50, "2025-03-01")
    await seedIncome(db, user.id, pf.id, "DIVIDEND", 20, "2025-09-01")
    await seedIncome(db, user.id, pf.id, "BUY", 999, "2025-05-01") // not income

    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.income).toBe(70)
  })

  it("sums income across portfolios on /merged", async () => {
    const { db, user, headers } = await makeHarness("income-merged")
    const a = await seedPortfolio(db, user.id)
    const [b] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "Analytics PF B", baseCurrency: "USD" })
      .returning()
    await seedSnapshots(db, a.id, ["2025-01-01", "2025-12-31"])
    await seedSnapshots(db, b.id, ["2025-01-01", "2025-12-31"])
    await seedIncome(db, user.id, a.id, "DIVIDEND", 30, "2025-02-01")
    await seedIncome(db, user.id, b.id, "DIVIDEND", 12, "2025-08-01")

    const res = await app(db).request(`/api/portfolios/merged?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.income).toBe(42)
  })
})

/** §286 — realized/unrealized P/L on the analytics payload (was always empty). */
describe("GET analytics — performance realized/unrealized gains (§286)", () => {
  it("sums open-position unrealized and SELL realized P/L", async () => {
    const { db, user, headers } = await makeHarness("gains-per-portfolio")
    const pf = await seedPortfolio(db, user.id)
    await seedSnapshots(db, pf.id, ["2025-01-01", "2025-12-31"])
    await insertPosition(db, {
      userId: user.id,
      portfolioId: pf.id,
      symbol: "SPY",
      quantity: "2",
      averageCostBasis: "100",
      instrumentCurrency: "USD",
      isOpen: true,
      unrealizedGainLoss: "150",
    })
    await db.insert(portfolioTransactions).values({
      userId: user.id,
      portfolioId: pf.id,
      type: "SELL",
      instrumentSymbol: "AAPL",
      quantity: "1",
      price: "200",
      currency: "USD",
      instrumentCurrency: "USD",
      totalAmount: "200",
      realizedGainLoss: "75",
      executedAt: new Date("2025-06-01T12:00:00Z"),
    })

    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.performance.unrealizedGains).toBe(150)
    expect(body.performance.realizedGains).toBe(75)
  })
})

describe("GET /:id/analytics — withheld MWR and simple return (#153)", () => {
  async function seedWith(invested: string, mwr: string | null, tag: string) {
    const { db, user, headers } = await makeHarness(`mwr153-${tag}`)
    const pf = await seedPortfolio(db, user.id)
    const dates = calendarDays("2025-01-01", "2025-03-31")
    for (let i = 0; i < dates.length; i++) {
      await db.insert(valueSnapshots).values({
        portfolioId: pf.id,
        snapshotDate: dates[i],
        value: i === 0 ? "895" : "12",
        invested,
        netFlow: "0",
        cumulativeTwr: String(100 + i / 10),
        cumulativeMwr: mwr === null ? null : mwr,
        cumulativeSimple: i === 0 ? "100" : "1.34",
      })
    }
    const res = await app(db).request(`/api/portfolios/${pf.id}/analytics?timeframe=ALL`, { headers })
    expect(res.status).toBe(200)
    return (await res.json()).performance as { moneyWeightedReturn: number | null; simpleReturnPercent?: number }
  }

  it("reports a null MWR, not the simple index, when the stored MWR column is null", async () => {
    const p = await seedWith("500", null, "null-mwr")
    expect(p.moneyWeightedReturn).toBeNull()
  })

  it("omits simpleReturnPercent when more was taken out than put in (capitalBasis ≤ 0)", async () => {
    const p = await seedWith("-233", null, "neg-basis")
    expect(p.simpleReturnPercent).toBeUndefined()
  })

  it("keeps simpleReturnPercent for a portfolio with positive capital", async () => {
    const p = await seedWith("500", "110", "pos-basis")
    expect(p.simpleReturnPercent).toBeCloseTo(-98.66, 1)
    expect(p.moneyWeightedReturn).toBe(0)
  })
})
