// Return-series baseline (#155). Captures every number a portfolio return change
// can move, through the public API, so any step of the return-data Feature (#154)
// can be proven to leave the rest unchanged.
//
//   BASELINE_TOKEN=<jwt> node dist/scripts/returns-baseline.js <base-url> > out.json
//
// The API is the read path every consumer uses, so the capture sees exactly what
// the frontend sees. It needs no database access and writes only to stdout (the
// caller redirects it; the script never opens a file whose name came from argv).

import type { Baseline, BaselinePortfolio } from "./returns-diff.js"

type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; json(): Promise<unknown> }>

interface PortfolioRef {
  id: string
  name: string
  isVirtual?: boolean
}

/** Per-portfolio endpoints; `timeframe=ALL` so the whole stored series is read. */
export const PORTFOLIO_ENDPOINTS: Record<string, (id: string) => string> = {
  analytics: (id) => `/api/portfolios/${id}/analytics?timeframe=ALL`,
  riskMetrics: (id) => `/api/portfolios/${id}/risk-metrics?timeframe=ALL`,
  chartingPerformance: (id) => `/api/portfolios/charting/performance?accounts=${id}`,
}

/** Whole-fleet endpoints. */
export const AGGREGATE_ENDPOINTS: Record<string, string> = {
  merged: "/api/portfolios/merged?timeframe=ALL",
  totalMetrics: "/api/portfolios/total-metrics",
}

async function getJson(fetchFn: Fetch, baseUrl: string, path: string, token: string): Promise<unknown> {
  const res = await fetchFn(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (res.status !== 200) return { error: `HTTP ${res.status}` }
  return res.json()
}

export async function captureBaseline(fetchFn: Fetch, baseUrl: string, token: string, now = new Date()): Promise<Baseline> {
  const list = (await getJson(fetchFn, baseUrl, "/api/portfolios", token)) as PortfolioRef[] | { error: string }
  if (!Array.isArray(list)) throw new Error(`cannot list portfolios: ${JSON.stringify(list)}`)

  const portfolios: BaselinePortfolio[] = []
  for (const p of list) {
    const endpoints: Record<string, unknown> = {}
    for (const [name, url] of Object.entries(PORTFOLIO_ENDPOINTS)) {
      endpoints[name] = await getJson(fetchFn, baseUrl, url(p.id), token)
    }
    portfolios.push({ id: p.id, name: p.name, isVirtual: p.isVirtual === true, endpoints })
  }

  const aggregate: Record<string, unknown> = {}
  for (const [name, url] of Object.entries(AGGREGATE_ENDPOINTS)) {
    aggregate[name] = await getJson(fetchFn, baseUrl, url, token)
  }
  return { capturedAt: now.toISOString(), baseUrl, portfolios, aggregate }
}

async function main(): Promise<void> {
  const [baseUrl] = process.argv.slice(2)
  const token = process.env.BASELINE_TOKEN
  if (!baseUrl || !token) {
    console.error("usage: BASELINE_TOKEN=<jwt> returns-baseline <base-url> > out.json")
    process.exit(2)
  }
  const baseline = await captureBaseline(fetch as unknown as Fetch, baseUrl.replace(/\/$/, ""), token)
  process.stdout.write(JSON.stringify(baseline))
  const failed = baseline.portfolios.flatMap((p) =>
    Object.entries(p.endpoints)
      .filter(([, v]) => v && typeof v === "object" && "error" in (v as object))
      .map(([k]) => `${p.name}/${k}`),
  )
  console.error(`[returns-baseline] ${baseline.portfolios.length} portfolios captured`)
  if (failed.length > 0) {
    console.error(`[returns-baseline] endpoints that failed: ${failed.join(", ")}`)
    process.exitCode = 1
  }
}

if (process.argv[1]?.endsWith("returns-baseline.js") || process.argv[1]?.endsWith("returns-baseline.ts")) {
  main().catch((err) => {
    console.error("[returns-baseline] fatal:", err)
    process.exit(1)
  })
}
