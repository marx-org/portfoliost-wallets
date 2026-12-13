import { describe, expect, it } from "vitest"
import { AGGREGATE_ENDPOINTS, PORTFOLIO_ENDPOINTS, captureBaseline } from "./returns-baseline.js"
import { diffBaselines, formatDiff, parseArgs, type Baseline } from "./returns-diff.js"

const series = (twr: number[]) =>
  twr.map((cumulativeTwr, i) => ({ date: `2026-01-0${i + 1}`, value: 100 + i, invested: 100, netFlow: 0, cumulativeTwr }))

function baseline(twrA: number[], extra: Partial<Baseline> = {}): Baseline {
  return {
    capturedAt: "2026-12-13T00:00:00Z",
    baseUrl: "https://x",
    portfolios: [
      {
        id: "a",
        name: "Alpha",
        isVirtual: false,
        endpoints: { analytics: { performance: { totalValue: 10, timeSeries: series(twrA) } }, riskMetrics: { volatility: 0.1 } },
      },
      { id: "b", name: "Beta", isVirtual: false, endpoints: { analytics: { performance: { timeSeries: series([100, 101]) } } } },
    ],
    aggregate: { merged: { performance: { totalValue: 20 } } },
    ...extra,
  }
}

describe("returns-diff", () => {
  it("reports a baseline against itself as identical", () => {
    const b = baseline([100, 101, 102])
    const diffs = diffBaselines(b, structuredClone(b))
    expect(diffs.every((d) => d.status === "identical")).toBe(true)
    expect(formatDiff(diffs)).toContain("= Alpha: identical")
  })

  it("names the portfolio, the date, the field and both values of one changed cell", () => {
    const diffs = diffBaselines(baseline([100, 101, 102]), baseline([100, 150, 102]))
    const alpha = diffs.find((d) => d.key === "a")!
    expect(alpha.status).toBe("changed")
    expect(alpha.changes).toEqual([
      { path: "analytics.performance.timeSeries[2026-01-02].cumulativeTwr", before: 101, after: 150 },
    ])
    expect(diffs.find((d) => d.key === "b")!.status).toBe("identical")
    expect(formatDiff(diffs)).toContain("analytics.performance.timeSeries[2026-01-02].cumulativeTwr: 101 -> 150")
  })

  it("ignores the request timestamp the charting payload carries", () => {
    const before = baseline([100])
    const after = baseline([100])
    before.portfolios[0].endpoints.chartingPerformance = { coverage: { asOf: "2026-12-13T10:00:00Z" } }
    after.portfolios[0].endpoints.chartingPerformance = { coverage: { asOf: "2026-12-13T10:00:13Z" } }
    expect(diffBaselines(before, after).find((d) => d.key === "a")!.status).toBe("identical")
  })

  it("counts days present in only one file instead of flagging them as changes", () => {
    const diffs = diffBaselines(baseline([100, 101]), baseline([100, 101, 102]))
    const alpha = diffs.find((d) => d.key === "a")!
    expect(alpha.status).toBe("identical")
    expect(alpha.unmatchedRows).toEqual([
      { path: "analytics.performance.timeSeries", onlyBefore: 0, onlyAfter: 1 },
    ])
  })

  it("reports a portfolio that exists in only one file", () => {
    const before = baseline([100])
    const after = baseline([100])
    after.portfolios.pop()
    const diffs = diffBaselines(before, after)
    expect(diffs.find((d) => d.key === "b")!.status).toBe("only-before")
    const reversed = diffBaselines(after, before)
    expect(reversed.find((d) => d.key === "b")!.status).toBe("only-after")
  })

  it("compares the aggregate and honours a tolerance", () => {
    const after = baseline([100, 101, 102])
    after.aggregate = { merged: { performance: { totalValue: 20.004 } } }
    expect(diffBaselines(baseline([100, 101, 102]), after).find((d) => d.key === "aggregate")!.status).toBe("changed")
    expect(diffBaselines(baseline([100, 101, 102]), after, 0.01).find((d) => d.key === "aggregate")!.status).toBe("identical")
  })
})

describe("parseArgs", () => {
  it("takes two files with and without a tolerance", () => {
    expect(parseArgs(["a.json", "b.json"])).toEqual({ files: ["a.json", "b.json"], tol: 0 })
    expect(parseArgs(["a.json", "--tol", "0.01", "b.json"])).toEqual({ files: ["a.json", "b.json"], tol: 0.01 })
  })
})

describe("captureBaseline", () => {
  it("reads every endpoint for every portfolio and the aggregate, and records a failed one instead of aborting", async () => {
    const calls: string[] = []
    const fetchFn = async (url: string, init: { headers: Record<string, string> }) => {
      calls.push(url)
      expect(init.headers.Authorization).toBe("Bearer tok")
      const path = url.replace("https://x", "")
      if (path === "/api/portfolios") {
        return { status: 200, json: async () => [{ id: "p1", name: "One", isVirtual: true }] }
      }
      if (path.includes("risk-metrics")) return { status: 500, json: async () => ({}) }
      return { status: 200, json: async () => ({ path }) }
    }
    const b = await captureBaseline(fetchFn, "https://x", "tok", new Date("2026-12-13T00:00:00Z"))
    expect(b.portfolios).toHaveLength(1)
    expect(b.portfolios[0].isVirtual).toBe(true)
    expect(Object.keys(b.portfolios[0].endpoints)).toEqual(Object.keys(PORTFOLIO_ENDPOINTS))
    expect(b.portfolios[0].endpoints.riskMetrics).toEqual({ error: "HTTP 500" })
    expect(Object.keys(b.aggregate)).toEqual(Object.keys(AGGREGATE_ENDPOINTS))
    expect(calls).toHaveLength(1 + Object.keys(PORTFOLIO_ENDPOINTS).length + Object.keys(AGGREGATE_ENDPOINTS).length)
  })

  it("refuses to run when the portfolio list cannot be read", async () => {
    const fetchFn = async () => ({ status: 401, json: async () => ({}) })
    await expect(captureBaseline(fetchFn, "https://x", "tok")).rejects.toThrow(/cannot list portfolios/)
  })
})
