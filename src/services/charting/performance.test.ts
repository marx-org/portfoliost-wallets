import { describe, expect, it, beforeEach } from "vitest"
import { createTestDb } from "../../db/test-db.js"
import {
  chartEventFacts,
  chartPositionDaily,
  labels,
  portfolios,
  positionLabels,
  positions,
  portfolioTransactions,
  valueSnapshots,
} from "../../db/schema.js"
import type { DB } from "../../db/index.js"
import { getScopedPerformance, quarterlyReturns } from "./performance.js"

let db: DB

const pub = (portfolioId: string, generation = 1) => ({ portfolioId, generation })

async function addPortfolio(name: string) {
  const [row] = await db.insert(portfolios).values({ userId: "user-1", name, baseCurrency: "USD" }).returning({ id: portfolios.id })
  return row.id
}

async function addPosition(portfolioId: string, symbol: string) {
  const [row] = await db
    .insert(positions)
    .values({ userId: "user-1", symbol, assetType: "STOCK", instrumentCurrency: "USD" })
    .returning({ id: positions.id })
  return row.id
}

async function addFact(portfolioId: string, positionId: string, day: string, value: string, remainingBasis: string) {
  await db.insert(chartPositionDaily).values({
    generation: 1,
    portfolioId,
    positionId,
    day,
    value,
    remainingBasis,
    quantity: "1",
  })
}

async function addEvent(
  portfolioId: string,
  date: string,
  receiptKind: string,
  amount: string,
  positionId: string | null = null,
  generation = 1,
) {
  await db.insert(chartEventFacts).values({
    generation,
    portfolioId,
    positionId,
    eventDate: date,
    receiptKind,
    amountBase: amount,
    amountOriginal: amount,
    originalCurrency: "USD",
  })
}

beforeEach(async () => {
  ;({ db } = await createTestDb())
})

describe("getScopedPerformance", () => {
  it("reports value, capital basis, invested and cumulative income/options", async () => {
    const pf = await addPortfolio("A")
    const pos = await addPosition(pf, "AAPL")
    await addFact(pf, pos, "2026-01-01", "1000", "800")
    await addFact(pf, pos, "2026-01-02", "1100", "800")
    await addEvent(pf, "2026-01-01", "dividend", "100", pos)
    await addEvent(pf, "2026-01-02", "interest", "50", pos)
    await addEvent(pf, "2026-01-01", "option", "40", pos)
    await addEvent(pf, "2026-01-01", "contribution", "1000")
    await addEvent(pf, "2026-01-02", "withdrawal", "200")

    const out = await getScopedPerformance(db, [pub(pf)])
    expect(out.points).toEqual([
      { date: "2026-01-01", value: 1000, capitalBasis: 800, invested: 1000, cumulativeIncome: 100, cumulativeOptions: 40 },
      { date: "2026-01-02", value: 1100, capitalBasis: 800, invested: 800, cumulativeIncome: 150, cumulativeOptions: 40 },
    ])
  })

  it("reflects an event on a non-fact day on the next point", async () => {
    const pf = await addPortfolio("A")
    const pos = await addPosition(pf, "AAPL")
    await addFact(pf, pos, "2026-01-01", "100", "100")
    await addFact(pf, pos, "2026-01-03", "120", "100")
    await addEvent(pf, "2026-01-02", "dividend", "50", pos)

    const out = await getScopedPerformance(db, [pub(pf)])
    expect(out.points[0].cumulativeIncome).toBe(0)
    expect(out.points[1].cumulativeIncome).toBe(50)
  })

  it("narrows income to positions carrying any selected label (OR)", async () => {
    const pf = await addPortfolio("A")
    const aapl = await addPosition(pf, "AAPL")
    const msft = await addPosition(pf, "MSFT")
    const [label] = await db
      .insert(labels)
      .values({ userId: "user-1", name: "Core", color: "#112233" })
      .returning({ id: labels.id })
    await db.insert(positionLabels).values({ positionId: aapl, labelId: label.id })
    await addFact(pf, aapl, "2026-01-01", "60", "60")
    await addFact(pf, msft, "2026-01-01", "40", "40")
    await addEvent(pf, "2026-01-01", "dividend", "60", aapl)
    await addEvent(pf, "2026-01-01", "dividend", "40", msft)

    const out = await getScopedPerformance(db, [pub(pf)], { labelIds: [label.id] })
    // Both value and income are label-scoped (a filtered series, not a clipped
    // all-account total).
    expect(out.points[0].value).toBe(60)
    expect(out.points[0].cumulativeIncome).toBe(60)
  })

  it("returns nothing for an empty scope", async () => {
    const out = await getScopedPerformance(db, [])
    expect(out.points).toEqual([])
  })
})

describe("getScopedPerformance — returns use the analytics definition (#156)", () => {
  const snap = (portfolioId: string, date: string, value: string, invested: string, netFlow: string) =>
    db.insert(valueSnapshots).values({ portfolioId, snapshotDate: date, value, invested, netFlow })

  it("whole accounts read value (cash included) and net_flow from the snapshots, not positions-only facts", async () => {
    const pf = await addPortfolio("A")
    const pos = await addPosition(pf, "AAPL")
    // Day 1: 1 000 deposited and still in cash, so the position facts say 0.
    await addFact(pf, pos, "2026-01-01", "0", "0")
    await addFact(pf, pos, "2026-01-02", "900", "900")
    await addEvent(pf, "2026-01-01", "contribution", "1000")
    await snap(pf, "2026-01-01", "1000", "1000", "1000")
    await snap(pf, "2026-01-02", "1000", "1000", "0")

    const out = await getScopedPerformance(db, [pub(pf)])
    expect(out.points.map((p) => [p.date, p.value, p.invested, p.netFlow])).toEqual([
      ["2026-01-01", 1000, 1000, 1000],
      ["2026-01-02", 1000, 1000, 0],
    ])
    // Moving cash into a position is not a return: the old positions-only series read +∞ here.
    const q = quarterlyReturns(out.points, new Date("2026-06-01"))
    expect(q[0].twr).toBe(0)
  })

  it("an in-kind transfer is neutralised by net_flow instead of reading as a gain", async () => {
    const pf = await addPortfolio("A")
    const pos = await addPosition(pf, "AAPL")
    await addFact(pf, pos, "2026-01-01", "100", "100")
    await addFact(pf, pos, "2026-01-02", "100", "100")
    await addFact(pf, pos, "2026-01-03", "600", "600")
    await snap(pf, "2026-01-01", "100", "100", "100")
    await snap(pf, "2026-01-02", "100", "100", "0")
    await snap(pf, "2026-01-03", "600", "600", "500") // 500 of shares arrive in kind
    const out = await getScopedPerformance(db, [pub(pf)])
    const q = quarterlyReturns(out.points, new Date("2026-06-01"))
    expect(q[0].twr).toBe(0)
  })

  it("a label scope uses the labelled positions and BUY - SELL - DIVIDEND as flows", async () => {
    const pf = await addPortfolio("A")
    const pos = await addPosition(pf, "AAPL")
    const [label] = await db.insert(labels).values({ userId: "user-1", name: "L", color: "#112233" }).returning({ id: labels.id })
    await db.insert(positionLabels).values({ positionId: pos, labelId: label.id })
    const tx = async (type: string, date: string, total: string, fee: string | null) => {
      const [row] = await db
        .insert(portfolioTransactions)
        .values({
          userId: "user-1",
          portfolioId: pf,
          positionId: pos,
          type,
          instrumentSymbol: "AAPL",
          quantity: "1",
          price: total,
          currency: "USD",
          totalAmount: total,
          convertedFees: fee,
          executedAt: new Date(`${date}T12:00:00Z`),
        })
        .returning({ id: portfolioTransactions.id })
      return row.id
    }
    const ev = async (id: string, date: string, kind: string, amount: string) =>
      db.insert(chartEventFacts).values({
        generation: 1, portfolioId: pf, positionId: pos, eventDate: date, receiptKind: kind,
        amountBase: amount, amountOriginal: amount, originalCurrency: "USD", sourceTransactionId: id,
      })
    await addFact(pf, pos, "2026-01-01", "100", "100")
    await addFact(pf, pos, "2026-01-02", "110", "100")
    await addFact(pf, pos, "2026-01-03", "170", "150")
    await addFact(pf, pos, "2026-01-04", "120", "100")
    await ev(await tx("BUY", "2026-01-01", "100", "2"), "2026-01-01", "trade", "100")
    await ev(await tx("DIVIDEND", "2026-01-02", "5", null), "2026-01-02", "dividend", "5")
    await ev(await tx("BUY", "2026-01-03", "50", null), "2026-01-03", "trade", "50")
    await ev(await tx("SELL", "2026-01-04", "60", "1"), "2026-01-04", "trade", "60")

    const out = await getScopedPerformance(db, [pub(pf)], { labelIds: [label.id] })
    expect(out.points.map((p) => [p.date, p.invested, p.netFlow])).toEqual([
      ["2026-01-01", 102, 0],
      ["2026-01-02", 102, -5],
      ["2026-01-03", 152, 50],
      ["2026-01-04", 93, -59],
    ])
  })
})

describe("quarterlyReturns", () => {
  const point = (date: string, value: number, invested: number) => ({
    date,
    value,
    capitalBasis: invested,
    invested,
    cumulativeIncome: 0,
    cumulativeOptions: 0,
  })

  it("gives a deposit-only increase zero investment TWR", () => {
    const out = quarterlyReturns(
      [point("2026-01-01", 100, 100), point("2026-02-01", 200, 200)],
      new Date("2026-03-15T00:00:00Z"),
    )
    const q1 = out.find((p) => p.quarter === "2026-Q1")!
    expect(q1.twr).toBe(0)
    expect(q1.netGainChange).toBe(0)
  })

  it("computes net-gain change as 20% for 100/100 -> 150/120, not 50%", () => {
    const out = quarterlyReturns(
      [point("2026-01-01", 100, 100), point("2026-03-31", 100, 100), point("2026-06-30", 150, 120)],
      new Date("2026-07-15T00:00:00Z"),
    )
    const q2 = out.find((p) => p.quarter === "2026-Q2")!
    expect(q2.netGainChange).toBe(20)
    // Flow-neutral TWR: 150 / (100 + 20) − 1 = 25%.
    expect(q2.twr).toBe(25)
  })

  it("chains quarterly TWR into the annual index, not a sum of percentages", () => {
    const out = quarterlyReturns(
      [point("2026-01-01", 100, 100), point("2026-03-31", 110, 100), point("2026-06-30", 132, 100)],
      new Date("2026-07-15T00:00:00Z"),
    )
    const q1 = out.find((p) => p.quarter === "2026-Q1")!
    const q2 = out.find((p) => p.quarter === "2026-Q2")!
    expect(q1.twr).toBe(10)
    expect(q2.twr).toBe(20)
    const chained = ((1 + q1.twr! / 100) * (1 + q2.twr! / 100) - 1) * 100
    expect(chained).toBeCloseTo(32, 6)
  })

  it("leaves net-gain change undefined when the ending value is zero", () => {
    const out = quarterlyReturns(
      [point("2026-01-01", 100, 100), point("2026-03-31", 100, 100), point("2026-06-30", 0, 100)],
      new Date("2026-07-15T00:00:00Z"),
    )
    const q2 = out.find((p) => p.quarter === "2026-Q2")!
    expect(q2.netGainChange).toBeNull()
  })

  it("marks the current quarter partial", () => {
    const now = new Date()
    const q = `Q${Math.floor(now.getUTCMonth() / 3) + 1}`
    const out = quarterlyReturns(
      [point(`${now.getUTCFullYear()}-01-01`, 100, 100), point(`${now.toISOString().slice(0, 10)}`, 110, 100)],
      now,
    )
    const current = out.find((p) => p.quarter.endsWith(q) && p.quarter.startsWith(String(now.getUTCFullYear())))
    expect(current?.partial).toBe(true)
  })

  it("marks a first quarter that starts mid-quarter partial", () => {
    const out = quarterlyReturns(
      [point("2026-02-15", 100, 100), point("2026-03-31", 110, 100)],
      new Date("2026-04-15T00:00:00Z"),
    )
    const q1 = out.find((p) => p.quarter === "2026-Q1")!
    expect(q1.partial).toBe(true)
  })
})