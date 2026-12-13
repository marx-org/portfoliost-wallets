import { afterEach, describe, expect, it, vi } from "vitest"
import { makeHarness, insertPosition } from "../routes/test-utils.js"
import { labels, portfolios, portfolioTransactions, positionLabels } from "../db/schema.js"
import { Hono } from "hono"
import { createPortfolioRoutes } from "../routes/portfolios.js"
import { computeSnapshotBatch, recalcPortfolioHistory } from "./backfill.js"
import { snapshotPortfolioValue, __resetQuoteCachesForTests } from "./quotes.js"
import { buildTwr } from "../returns/index.js"
import { virtualCapitalBasis, virtualTradeFlows } from "./virtualFlows.js"

process.env.INSTRUMENTS_URL = "http://instruments:3000"

afterEach(() => {
  vi.unstubAllGlobals()
  __resetQuoteCachesForTests()
})

function stubBars(series: Record<string, { dates: string[]; closes: number[] }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const sym = decodeURIComponent(url.match(/\/instruments\/([^/]+)\/price-bars/)?.[1] ?? "")
      const data = series[sym]
      if (!data) return new Response("nope", { status: 404 })
      return new Response(JSON.stringify({ symbol: sym, ...data, currency: "USD", stale: false }), { status: 200 })
    }),
  )
}

type H = Awaited<ReturnType<typeof makeHarness>>

/** A real USD portfolio holding AAA, and a virtual USD portfolio labelled onto that position. */
async function seedVirtual(h: H) {
  const { db, user } = h
  const [source] = await db.insert(portfolios).values({ userId: user.id, name: "Source", baseCurrency: "USD" }).returning()
  const [label] = await db.insert(labels).values({ userId: user.id, name: "Dividends", color: "#000000" }).returning()
  const [virtual] = await db
    .insert(portfolios)
    .values({ userId: user.id, name: "V", baseCurrency: "USD", isVirtual: true, labelId: label.id })
    .returning()
  const position = await insertPosition(db, {
    userId: user.id,
    portfolioId: source.id,
    symbol: "AAA",
    quantity: "6",
    averageCostBasis: "100",
    instrumentCurrency: "USD",
    isOpen: true,
  })
  await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })
  const tx = async (
    type: "BUY" | "SELL" | "DIVIDEND",
    date: string,
    quantity: number,
    price: number,
    extra: { fees?: number; total?: number } = {},
  ) =>
    db.insert(portfolioTransactions).values({
      userId: user.id,
      portfolioId: source.id,
      positionId: position.id,
      type,
      instrumentSymbol: "AAA",
      quantity: String(quantity),
      price: String(price),
      currency: "USD",
      instrumentCurrency: "USD",
      fees: extra.fees != null ? String(extra.fees) : null,
      convertedFees: extra.fees != null ? String(extra.fees) : null,
      totalAmount: String(extra.total ?? quantity * price),
      convertedTotalAmount: String(extra.total ?? quantity * price),
      executedAt: new Date(`${date}T12:00:00Z`),
    })
  // BUY 10 @100 + fee 5; dividend 20 paid; the dividend reinvested in 1 share; SELL 5 @120 - fee 2.
  await tx("BUY", "2026-07-01", 10, 100, { fees: 5 })
  await tx("DIVIDEND", "2026-07-02", 0, 0, { total: 20 })
  await tx("BUY", "2026-07-03", 1, 110)
  await tx("SELL", "2026-07-04", 5, 120, { fees: 2 })
  stubBars({ AAA: { dates: ["2026-07-01", "2026-07-02", "2026-07-03", "2026-07-04", "2026-07-05"], closes: [100, 110, 110, 120, 120] } })
  return { source, virtual }
}

describe("virtual portfolio flows from member trades (#151)", () => {
  it("separates capital (BUY − SELL, fees in) from the return flow (that minus dividends)", async () => {
    const h = await makeHarness("virt-flows")
    const { virtual } = await seedVirtual(h)
    const f = await virtualTradeFlows(h.db, "Bearer t", virtual.id, "0000-01-01", "9999-12-31", "USD", { strict: true })
    expect(Object.fromEntries(f.invested)).toEqual({
      "2026-07-01": 1005,
      "2026-07-03": 110,
      "2026-07-04": -598,
    })
    expect(Object.fromEntries(f.income)).toEqual({ "2026-07-02": 20 })
    expect(Object.fromEntries(f.netFlow)).toEqual({
      "2026-07-01": 1005,
      "2026-07-02": -20,
      "2026-07-03": 110,
      "2026-07-04": -598,
    })
    expect(await virtualCapitalBasis(h.db, "Bearer t", virtual.id, "USD", { strict: true })).toBe(517)
  })

  it("writes invested and net_flow into the snapshot rows, and the return counts the dividend without a phantom value", async () => {
    const h = await makeHarness("virt-snap")
    const { virtual } = await seedVirtual(h)
    const batch = await computeSnapshotBatch(h.db, virtual.id, "Bearer t", new Date("2026-07-06T00:00:00Z"))
    const rows = Object.fromEntries(batch.rows.map((r) => [r.snapshotDate, r]))
    expect(Number(rows["2026-07-01"].invested)).toBe(1005)
    expect(Number(rows["2026-07-02"].invested)).toBe(1005) // a dividend does not touch the basis
    expect(Number(rows["2026-07-03"].invested)).toBe(1115)
    expect(Number(rows["2026-07-04"].invested)).toBe(517)
    expect(Number(rows["2026-07-02"].netFlow)).toBe(-20)
    expect(Number(rows["2026-07-03"].netFlow)).toBe(110)
    // value is the positions only: 10 @110 on 07-02, no dividend pool in it.
    expect(Number(rows["2026-07-02"].value)).toBe(1100)
    expect(Number(rows["2026-07-03"].value)).toBe(1210)

    const values = batch.rows.map((r) => Number(r.value))
    const flows = batch.rows.map((r) => Number(r.netFlow))
    const twr = buildTwr(values, flows)
    // 07-02: price +10 % and the 20 dividend on a base of 980 → about +12.2 %.
    expect(twr[1]).toBeGreaterThan(112)
    expect(twr[1]).toBeLessThan(112.5)
    // 07-03: the dividend is reinvested at the same price. Two honest events, no gain.
    expect(twr[2]).toBe(twr[1])
  })

  it("the live snapshot agrees with the backfilled row on invested and net_flow", async () => {
    const h = await makeHarness("virt-live")
    const { virtual } = await seedVirtual(h)
    const batch = await computeSnapshotBatch(h.db, virtual.id, "Bearer t", new Date("2026-07-06T00:00:00Z"))
    const last = batch.rows.at(-1)!
    const live = await snapshotPortfolioValue(
      h.db,
      "Bearer t",
      virtual.id,
      [{ symbol: "AAA", marketValue: "720", averageCostBasis: "100", quantity: "6", instrumentCurrency: "USD", quoteCurrency: "USD" }],
      new Date(`${last.snapshotDate}T12:00:00Z`),
    )
    expect(Number(live.invested)).toBeCloseTo(Number(last.invested), 6)
    expect(Number(live.netFlow)).toBeCloseTo(Number(last.netFlow), 6)
  })

  it("/analytics reports income, capital and non-withheld returns for the virtual portfolio", async () => {
    const h = await makeHarness("virt-route")
    const { virtual } = await seedVirtual(h)
    await recalcPortfolioHistory(h.db, virtual.id, "Bearer t", new Date("2026-07-06T00:00:00Z"))
    const a = new Hono()
    a.route("/api/portfolios", createPortfolioRoutes(h.db))
    const res = await a.request(`/api/portfolios/${virtual.id}/analytics?timeframe=ALL`, { headers: h.headers })
    expect(res.status).toBe(200)
    const p = (await res.json()).performance
    expect(p.income).toBe(20)
    expect(p.capitalBasis).toBe(517)
    expect(p.annualizedReturnWithheldReason).not.toBe("no_capital")
    expect(p.timeWeightedReturn).not.toBeNull()
    expect(p.timeWeightedReturn).toBeGreaterThan(0)
    const series = p.timeSeries as Array<{ cumulativeTwr?: number }>
    expect(series.every((r) => r.cumulativeTwr !== undefined)).toBe(true)
  })

  it("keeps the day a position is sold out, so its flow is not lost (-70 % artefact)", async () => {
    const h = await makeHarness("virt-empty-day")
    const { db, user } = h
    const [source] = await db.insert(portfolios).values({ userId: user.id, name: "Source", baseCurrency: "USD" }).returning()
    const [label] = await db.insert(labels).values({ userId: user.id, name: "L", color: "#000000" }).returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "V", baseCurrency: "USD", isVirtual: true, labelId: label.id })
      .returning()
    const position = await insertPosition(db, {
      userId: user.id, portfolioId: source.id, symbol: "AAA", quantity: "10", averageCostBasis: "100", instrumentCurrency: "USD", isOpen: true,
    })
    await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })
    const trade = (type: "BUY" | "SELL", date: string, quantity: number, price: number) =>
      db.insert(portfolioTransactions).values({
        userId: user.id, portfolioId: source.id, positionId: position.id, type, instrumentSymbol: "AAA",
        quantity: String(quantity), price: String(price), currency: "USD", instrumentCurrency: "USD",
        totalAmount: String(quantity * price), convertedTotalAmount: String(quantity * price),
        executedAt: new Date(`${date}T12:00:00Z`),
      })
    await trade("BUY", "2026-07-01", 10, 100)
    await trade("SELL", "2026-07-03", 10, 110) // emptied: value 0, proceeds 1100
    await trade("BUY", "2026-07-05", 4, 100)
    stubBars({ AAA: { dates: ["2026-07-01", "2026-07-02", "2026-07-03", "2026-07-04", "2026-07-05", "2026-07-06"], closes: [100, 105, 110, 110, 100, 100] } })
    const batch = await computeSnapshotBatch(db, virtual.id, "Bearer t", new Date("2026-07-07T00:00:00Z"))
    const byDay = Object.fromEntries(batch.rows.map((r) => [r.snapshotDate, r]))
    expect(Number(byDay["2026-07-03"].value)).toBe(0)
    expect(Number(byDay["2026-07-03"].netFlow)).toBe(-1100)
    expect(byDay["2026-07-04"]).toBeUndefined() // nothing held, nothing moved: still no row
    const twr = buildTwr(batch.rows.map((r) => Number(r.value)), batch.rows.map((r) => Number(r.netFlow)))
    for (const v of twr) expect(v).toBeGreaterThan(90)
    expect(twr.at(-1)).toBeGreaterThan(100)
  })

  it("a symbol with no price series is valued from its own trade prices, not 0 (#164)", async () => {
    const h = await makeHarness("virt-unpriced")
    const { db, user } = h
    const [source] = await db.insert(portfolios).values({ userId: user.id, name: "Source", baseCurrency: "USD" }).returning()
    const [label] = await db.insert(labels).values({ userId: user.id, name: "Bonds", color: "#000000" }).returning()
    const [virtual] = await db
      .insert(portfolios)
      .values({ userId: user.id, name: "V", baseCurrency: "USD", isVirtual: true, labelId: label.id })
      .returning()
    const position = await insertPosition(db, {
      userId: user.id, portfolioId: source.id, symbol: "BOND", quantity: "10", averageCostBasis: "100", instrumentCurrency: "USD", isOpen: false,
    })
    await db.insert(positionLabels).values({ positionId: position.id, labelId: label.id })
    const trade = (type: "BUY" | "SELL", date: string, price: number) =>
      db.insert(portfolioTransactions).values({
        userId: user.id, portfolioId: source.id, positionId: position.id, type, instrumentSymbol: "BOND",
        quantity: "10", price: String(price), currency: "USD", instrumentCurrency: "USD",
        totalAmount: String(10 * price), convertedTotalAmount: String(10 * price),
        executedAt: new Date(`${date}T12:00:00Z`),
      })
    await trade("BUY", "2026-07-01", 100)
    await trade("SELL", "2026-07-05", 108)
    stubBars({}) // BOND has no series: instruments answers 404
    const batch = await computeSnapshotBatch(db, virtual.id, "Bearer t", new Date("2026-07-07T00:00:00Z"))
    const row = Object.fromEntries(batch.rows.map((r) => [r.snapshotDate, r]))
    expect(Number(row["2026-07-01"].value)).toBe(1000)
    expect(Number(row["2026-07-03"].value)).toBeCloseTo(1040, 6) // 100 -> 108 over four days
    expect(Number(row["2026-07-04"].value)).toBeCloseTo(1060, 6)
    // still reported as unpriced, at cost, so the gap banner is not hidden
    expect(Number(row["2026-07-03"].unpricedValue)).toBe(1000)
    expect(batch.gapSymbols).toContain("BOND")
    const twr = buildTwr(batch.rows.map((r) => Number(r.value)), batch.rows.map((r) => Number(r.netFlow)))
    for (const v of twr) expect(v).toBeGreaterThan(99)
  })
})
