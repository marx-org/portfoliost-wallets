import { describe, expect, it } from "vitest"
import { estimatePrice, normaliseAnchors } from "./priceEstimate.js"

const a = (date: string, price: number, quantity = 1) => ({ date, price, quantity })

describe("estimatePrice", () => {
  it("has nothing to estimate from without a trade", () => {
    expect(estimatePrice([], "2026-01-01")).toBeUndefined()
  })

  it("a single trade is the cost, before and after it", () => {
    const anchors = normaliseAnchors([a("2026-01-10", 100.5)])
    expect(estimatePrice(anchors, "2026-01-10")).toBe(100.5)
    expect(estimatePrice(anchors, "2026-06-01")).toBe(100.5)
  })

  it("moves in a straight line by calendar day between two trades (VOX0224: 1021,45 -> 1043,66)", () => {
    const anchors = normaliseAnchors([a("2021-11-09", 1021.45), a("2022-06-13", 1043.66)])
    expect(estimatePrice(anchors, "2021-11-09")).toBeCloseTo(1021.45, 8)
    expect(estimatePrice(anchors, "2022-06-13")).toBeCloseTo(1043.66, 8)
    const mid = estimatePrice(anchors, "2022-02-10") as number
    expect(mid).toBeGreaterThan(1021.45)
    expect(mid).toBeLessThan(1043.66)
    // 93 of 216 days elapsed.
    expect(mid).toBeCloseTo(1021.45 + ((1043.66 - 1021.45) * 93) / 216, 6)
  })

  it("stays at the last trade price while still held after it", () => {
    const anchors = normaliseAnchors([a("2022-06-13", 100.27), a("2022-09-14", 100)])
    expect(estimatePrice(anchors, "2023-01-01")).toBe(100)
  })

  it("weights several trades on one day by quantity and ignores rows without a price", () => {
    const anchors = normaliseAnchors([a("2026-01-01", 100, 1), a("2026-01-01", 110, 3), a("2026-01-02", 0, 5)])
    expect(anchors).toHaveLength(1)
    expect(anchors[0].price).toBeCloseTo(107.5, 8)
  })
})
