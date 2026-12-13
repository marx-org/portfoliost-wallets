/**
 * returns.test.ts — known-value proof for the single returns engine.
 *
 * Every figure is checked against an independently known answer (a textbook
 * example, the `xirr` package's own published vectors, or a hand-computed
 * value), never against another function in this module. That is the point:
 * the engine is only trustworthy if it reproduces answers the world already
 * agrees on.
 */
import { describe, expect, it } from "vitest"
import { calculateTimeWeightedReturn } from "@railpath/finance-toolkit"
import {
  guardDays,
  GUARD_K,
  buildSimple,
  buildDailyReturns,
  chainReturns,
  buildTwr,
  xirr,
  moneyWeightedRate,
  buildMwr,
  annualizedReturn,
  periodReturnPercent,
  annualizedReturnWithheldReason,
  buildMonthlyReturns,
  firstCapitalIndex,
  reanchor,
  indexPoints,
} from "./index.js"

describe("buildSimple", () => {
  it("indexes from the first value (100 at t0)", () => {
    expect(buildSimple([50, 100, 75])).toEqual([100, 200, 150])
  })
  it("returns a flat 100 index when the first value is 0", () => {
    expect(buildSimple([0, 10])).toEqual([100, 100])
  })
})

describe("buildDailyReturns / buildTwr (TWR, library-backed)", () => {
  it("removes a mid-period deposit from the return (flow-neutral 25% then −20%)", () => {
    // 100 → 150 with a 20 deposit, then → 120. r1 = (150−100−20)/(100+20)=0.25,
    // r2 = (120−150)/150 = −0.20. Chained: 1.25 × 0.80 = 1.0 → 0% total.
    const values = [100, 150, 120]
    const flows = [0, 20, 0]
    const r = buildDailyReturns(values, flows)
    expect(r[0]).toBeCloseTo(0.25, 10)
    expect(r[1]).toBeCloseTo(-0.2, 10)
    const twr = buildTwr(values, flows)
    expect(twr[0]).toBe(100)
    expect(twr[2]).toBeCloseTo(100, 6)
  })

  it("a deposit-only rise is a 0% TWR (no market move)", () => {
    const twr = buildTwr([100, 150], [0, 50])
    expect(twr[1]).toBeCloseTo(100, 6)
  })

  it("chains sub-period returns into an index starting at 1", () => {
    expect(chainReturns([0.1, -0.5])).toEqual([1, 1.1, 0.55])
  })
})

describe("buildDailyReturns — guard days (#152)", () => {
  it("a series with no guard day is exactly what the library returns", () => {
    // Deterministic walk with deposits and withdrawals of at most ~15 % of the value.
    const values: number[] = [1000]
    const flows: number[] = [0]
    let seed = 7
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    for (let i = 1; i < 400; i++) {
      const prev = values[i - 1]
      const flow = rnd() < 0.1 ? (rnd() - 0.5) * 0.3 * prev : 0
      flows.push(flow)
      values.push((prev + flow) * (1 + (rnd() - 0.5) * 0.04))
    }
    expect(guardDays(values, flows)).toEqual([])
    const lib = calculateTimeWeightedReturn({ portfolioValues: values, cashFlows: flows, annualizationFactor: 365 }).periodReturns
    expect(buildDailyReturns(values, flows)).toEqual(lib)
  })

  it("XTB's liquidation days stay bounded instead of +60 % and +81 %", () => {
    // 2022-03-07 and 2022-03-08, prod: denominators 557.9 (21 % of V) and 22.8 (2.6 % of V).
    const values = [2599.6, 892.8, 41.3]
    const flows = [0, -2041.7, -870]
    expect(guardDays(values, flows)).toEqual([0, 1])
    const r = buildDailyReturns(values, flows)
    expect(Math.abs(r[1])).toBeLessThan(0.05)
    expect(Math.abs(r[0])).toBeLessThan(0.25)
    const index = buildTwr(values, flows)
    expect(index[2]).toBeGreaterThan(100)
    expect(index[2]).toBeLessThan(140)
  })

  it("an outflow larger than the value held never drives the index to or below zero", () => {
    // Equate+ 2022-10-14: V 47 194, net outflow 51 469 (denominator < 0).
    const values = [47194, 100, 80, 90]
    const flows = [0, -51469, 0, 0]
    expect(guardDays(values, flows)).toEqual([0])
    const index = buildTwr(values, flows)
    for (const v of index) expect(v).toBeGreaterThan(0)
  })

  it("a total loss is clamped above -100 % so the index stays positive", () => {
    const r = buildDailyReturns([100, 0, 50], [0, 0, 10])
    expect(r[0]).toBeGreaterThan(-1)
    expect(chainReturns(r).every((v) => v > 0)).toBe(true)
  })

  it("nothing held and a negative denominator is a 0 return, not a garbage ratio", () => {
    const r = buildDailyReturns([-10, 5, 6], [0, -40, 0])
    expect(r[0]).toBe(0)
  })

  it("guardDays flags a day exactly at the threshold and not one above it", () => {
    const at = guardDays([100, 50], [0, -(100 - GUARD_K * 100)])
    expect(at).toEqual([0])
    expect(guardDays([100, 50], [0, -(100 - GUARD_K * 100) + 1])).toEqual([])
  })
})

describe("xirr (library-backed) — published known vectors", () => {
  it("one-year +10% → 0.10", () => {
    const r = xirr([-1000, 1100], ["2021-01-01", "2022-01-01"])
    expect(r).not.toBeNull()
    expect(r!).toBeCloseTo(0.1, 4)
  })

  it("one-year −10% → −0.10", () => {
    const r = xirr([-1000, 900], ["2021-01-01", "2022-01-01"])
    expect(r!).toBeCloseTo(-0.1, 4)
  })

  it("one-year +200% → 2.0", () => {
    const r = xirr([-1000, 3000], ["2021-01-01", "2022-01-01"])
    expect(r!).toBeCloseTo(2.0, 4)
  })

  it("matches the popular-spreadsheet quarterly-deposit example → 0.121268", () => {
    const dates = ["2010-01-01", "2010-04-01", "2010-07-01", "2010-10-01", "2011-01-01"]
    const r = xirr([-1000, -1000, -1000, -1000, 4300], dates)
    expect(r!).toBeCloseTo(0.121268, 5)
  })

  it("returns null for one-sided flows (cannot solve)", () => {
    expect(xirr([-1000, -500], ["2021-01-01", "2022-01-01"])).toBeNull()
    expect(xirr([1000, 500], ["2021-01-01", "2022-01-01"])).toBeNull()
  })

  it("returns null when every flow is on one day", () => {
    expect(xirr([-1000, 1100], ["2021-01-01", "2021-01-01"])).toBeNull()
  })
})

describe("moneyWeightedRate — annualised XIRR", () => {
  it("one-year +10% → 0.10 (annualised, not the period index)", () => {
    const r = moneyWeightedRate([1000, 1100], [0, 0], ["2021-01-01", "2022-01-01"])
    expect(r!).toBeCloseTo(0.1, 4)
  })

  it("is withheld (null) on an absurd near-zero-capital history", () => {
    const dates = ["2024-01-01", "2024-04-01", "2024-07-01", "2025-01-01"]
    const values = [1, 1, 1, 20_000_001]
    const flows = [0, 0, 10_000, 0]
    expect(moneyWeightedRate(values, flows, dates)).toBeNull()
  })

  it("stays finite and plausible on a healthy multi-year history (no 183% style blow-up)", () => {
    // 100 → 300 over two years with a mid deposit: a believable annualised rate.
    const dates = ["2023-01-01", "2023-07-01", "2024-01-01", "2024-07-01", "2025-01-01"]
    const values = [100, 150, 200, 250, 300]
    const flows = [0, 0, 50, 0, 0]
    const r = moneyWeightedRate(values, flows, dates)
    expect(r).not.toBeNull()
    expect(Math.abs(r!)).toBeLessThan(2)
  })
})

describe("buildMwr — de-annualised index", () => {
  it("healthy mixed-flow history yields a real MWR (not the simple fallback)", () => {
    const dates = ["2024-01-01", "2024-04-01", "2024-07-01", "2024-10-01", "2025-01-01"]
    const values = [100, 105, 205, 210, 215]
    const flows = [0, 0, 100, 0, 0]
    const mwr = buildMwr(values, flows, dates)!
    expect(mwr[0]).toBe(100)
    expect(mwr[4]).toBeCloseTo(110.06, 0)
    expect(mwr[2]).toBeCloseTo(104.88, 0)
  })

  it("absurd near-zero-capital history is withheld, not replaced by the simple index", () => {
    const dates = ["2024-01-01", "2024-04-01", "2024-07-01", "2025-01-01"]
    const values = [1, 1, 1, 20_000_001]
    const flows = [0, 0, 10_000, 0]
    expect(buildMwr(values, flows, dates)).toBeNull()
  })

  it("XTB-shaped history (all money moves in 24 days, then flat for years) is withheld, not read as −98 %", () => {
    // 895 in, 1 748 deposited, 2 945 withdrawn, 12 left: XIRR does not converge and
    // V_last / V_0 would read −98.6 %.
    const dates = ["2022-02-11", "2022-02-24", "2022-03-03", "2022-03-08", "2026-12-13"]
    const values = [895.3, 1346.6, 2211.5, 41.3, 12.5]
    const flows = [0, 451.3, 865.9, -2911.7, 0]
    expect(buildMwr(values, flows, dates)).toBeNull()
    expect(buildSimple(values)[4]).toBeLessThan(2) // the number that used to be shown
  })
})

describe("annualizedReturn / withholding", () => {
  it("rescales a sub-year window to a year", () => {
    // 10% over 90 days → (1.1)^(365/90) − 1.
    const index = [1, 1.1]
    const dates = ["2024-01-01", "2024-03-31"] // 90 days
    expect(annualizedReturn(index, dates)).toBeCloseTo((1.1 ** (365 / 90) - 1), 6)
  })

  it("periodReturnPercent is the whole-window return", () => {
    expect(periodReturnPercent([1, 1.25])).toBeCloseTo(25, 6)
  })

  it("withholds on short history and invalid data", () => {
    expect(annualizedReturnWithheldReason([1, 1.1], ["2024-01-01", "2024-01-02"])).toBe(
      "insufficient_history",
    )
    expect(
      annualizedReturnWithheldReason(new Array(60).fill(1).concat([NaN]), new Array(61).fill("2024-01-01")),
    ).toBe("invalid_data")
    const longDates = Array.from({ length: 100 }, (_, i) => {
      const d = new Date(Date.UTC(2024, 0, 1 + i))
      return d.toISOString().slice(0, 10)
    })
    expect(annualizedReturnWithheldReason(new Array(100).fill(1), longDates)).toBeNull()
  })
})

describe("buildMonthlyReturns", () => {
  it("month-over-month growth of the TWR index", () => {
    const series = [
      { date: "2024-01-31", cumulativeTwr: 100 },
      { date: "2024-02-29", cumulativeTwr: 110 },
      { date: "2024-03-31", cumulativeTwr: 99 },
    ]
    const out = buildMonthlyReturns(series)
    expect(out[0]).toEqual({ month: "2024-01", returnPercent: 0 })
    expect(out[1]).toEqual({ month: "2024-02", returnPercent: 10 })
    expect(out[2].returnPercent).toBeCloseTo(-10, 6)
  })

  // #268 — the index is 100-based over ALL history, so a window that opens
  // mid-history starts at some level L ≠ 100. Seeding the accumulator with a
  // hardcoded 100 read the first month's index LEVEL as its return: a December
  // that moved 1238.5 → 1273.92 (+2.86 %) rendered as `1173,92 %`.
  it("measures the first month from its own opening point, not from 100", () => {
    const series = [
      { date: "2025-12-03", cumulativeTwr: 1238.5 },
      { date: "2025-12-31", cumulativeTwr: 1273.92 },
      { date: "2026-01-31", cumulativeTwr: 1282.86 },
    ]
    const out = buildMonthlyReturns(series)
    expect(out[0]).toEqual({ month: "2025-12", returnPercent: 2.86 })
    expect(out[1]).toEqual({ month: "2026-01", returnPercent: 0.7 })
  })
})
describe("capital anchor (#145/#146)", () => {
  it("finds the first day the portfolio actually holds capital", () => {
    const rows = [
      { value: "0", invested: "0" },
      { value: "500", invested: "0" }, // value with no money behind it
      { value: "1000", invested: "900" },
    ]
    expect(firstCapitalIndex(rows)).toBe(2)
    expect(firstCapitalIndex([{ value: "100", invested: "0" }])).toBe(-1)
  })

  it("re-bases a window by ratio so the anchor day reads 100", () => {
    // 1238.5 → 16132.29 over the window is a 1202.57 % period return, and the
    // intermediate point 1273.92 is 102.86 on the anchored index.
    expect(reanchor([1238.5, 1273.92, 16132.29])).toEqual([100, 102.86, 1302.57])
    expect(reanchor([100, 110])).toEqual([100, 110])
    // An unanchorable base means no point in the window supports a return.
    expect(reanchor([0, 120])).toEqual([null, null])
    expect(reanchor([null, 120])).toEqual([null, null])
  })

  it("drops a date together with its null index point", () => {
    // Annualising index[0] against dates[0] when they come from different rows
    // measures the wrong span, so the pairs must travel together.
    expect(
      indexPoints([100, null, 120], ["2025-01-01", "2025-01-02", "2025-01-03"]),
    ).toEqual([
      { index: 100, date: "2025-01-01" },
      { index: 120, date: "2025-01-03" },
    ])
  })
})
