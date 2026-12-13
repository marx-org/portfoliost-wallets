// Return-series diff (#155). Compares two baselines written by returns-baseline.ts
// and reports exactly what moved, so "nothing else changed" is a measurement.
//
//   node dist/scripts/returns-diff.js <before.json> <after.json> [--tol 0]
//
// Arrays of rows keyed by date / month / quarter are compared per key, on the keys
// present in BOTH files (a new day appended since the capture is counted, not
// flagged). Everything else is compared as a leaf value. Exit code 1 when anything
// differs, so it can gate a release.

import { readFileSync } from "node:fs"

export interface BaselinePortfolio {
  id: string
  name: string
  isVirtual: boolean
  endpoints: Record<string, unknown>
}

export interface Baseline {
  capturedAt: string
  baseUrl: string
  portfolios: BaselinePortfolio[]
  aggregate: Record<string, unknown>
}

export interface Change {
  /** Path to the value inside the endpoint payload, e.g. `performance.timeSeries[2022-03-08].cumulativeTwr`. */
  path: string
  before: unknown
  after: unknown
}

export interface PortfolioDiff {
  key: string
  name: string
  status: "identical" | "changed" | "only-before" | "only-after"
  changes: Change[]
  /** Row keys present in only one side, per series path. */
  unmatchedRows: Array<{ path: string; onlyBefore: number; onlyAfter: number }>
}

const ROW_KEYS = ["date", "month", "quarter"] as const

function rowKey(row: unknown): string | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null
  const r = row as Record<string, unknown>
  for (const k of ROW_KEYS) if (typeof r[k] === "string") return r[k] as string
  return null
}

function isKeyedRows(a: unknown[]): boolean {
  return a.length > 0 && a.every((r) => rowKey(r) !== null)
}

/** Leaves that carry the time of the request, not a return; they differ on every capture. */
const VOLATILE_PATHS = [/coverage\.asOf$/]

function sameLeaf(a: unknown, b: unknown, tol: number): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= tol
  return Object.is(a, b)
}

function walk(
  path: string,
  a: unknown,
  b: unknown,
  tol: number,
  out: Change[],
  unmatched: PortfolioDiff["unmatchedRows"],
): void {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (isKeyedRows(a) && isKeyedRows(b)) {
      const bm = new Map(b.map((r) => [rowKey(r) as string, r]))
      const am = new Map(a.map((r) => [rowKey(r) as string, r]))
      let onlyBefore = 0
      for (const [k, row] of am) {
        const other = bm.get(k)
        if (other === undefined) onlyBefore++
        else walk(`${path}[${k}]`, row, other, tol, out, unmatched)
      }
      let onlyAfter = 0
      for (const k of bm.keys()) if (!am.has(k)) onlyAfter++
      if (onlyBefore || onlyAfter) unmatched.push({ path, onlyBefore, onlyAfter })
      return
    }
    if (a.length !== b.length) {
      out.push({ path: `${path}.length`, before: a.length, after: b.length })
      return
    }
    a.forEach((v, i) => walk(`${path}[${i}]`, v, b[i], tol, out, unmatched))
    return
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      walk(path ? `${path}.${k}` : k, ao[k], bo[k], tol, out, unmatched)
    }
    return
  }
  if (VOLATILE_PATHS.some((re) => re.test(path))) return
  if (!sameLeaf(a, b, tol)) out.push({ path, before: a, after: b })
}

function diffPayload(key: string, name: string, a: unknown, b: unknown, tol: number): PortfolioDiff {
  const changes: Change[] = []
  const unmatchedRows: PortfolioDiff["unmatchedRows"] = []
  walk("", a, b, tol, changes, unmatchedRows)
  return { key, name, status: changes.length ? "changed" : "identical", changes, unmatchedRows }
}

/** Compare two baselines. Portfolios are matched on id, the aggregate on its own key. */
export function diffBaselines(before: Baseline, after: Baseline, tol = 0): PortfolioDiff[] {
  const out: PortfolioDiff[] = []
  const bm = new Map(before.portfolios.map((p) => [p.id, p]))
  const am = new Map(after.portfolios.map((p) => [p.id, p]))
  for (const [id, p] of bm) {
    const q = am.get(id)
    if (!q) {
      out.push({ key: id, name: p.name, status: "only-before", changes: [], unmatchedRows: [] })
      continue
    }
    out.push(diffPayload(id, p.name, p.endpoints, q.endpoints, tol))
  }
  for (const [id, q] of am) {
    if (!bm.has(id)) out.push({ key: id, name: q.name, status: "only-after", changes: [], unmatchedRows: [] })
  }
  out.push(diffPayload("aggregate", "aggregate", before.aggregate, after.aggregate, tol))
  return out
}

export function formatDiff(diffs: PortfolioDiff[], maxPerPortfolio = 40): string {
  const lines: string[] = []
  for (const d of diffs) {
    if (d.status === "identical" && d.unmatchedRows.length === 0) {
      lines.push(`= ${d.name}: identical`)
      continue
    }
    if (d.status === "only-before" || d.status === "only-after") {
      lines.push(`! ${d.name} (${d.key}): ${d.status}`)
      continue
    }
    lines.push(`${d.status === "changed" ? "~" : "="} ${d.name}: ${d.changes.length} change(s)`)
    for (const c of d.changes.slice(0, maxPerPortfolio)) {
      lines.push(`    ${c.path}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`)
    }
    if (d.changes.length > maxPerPortfolio) lines.push(`    ... ${d.changes.length - maxPerPortfolio} more`)
    for (const u of d.unmatchedRows) {
      lines.push(`    rows ${u.path}: only before ${u.onlyBefore}, only after ${u.onlyAfter}`)
    }
  }
  return lines.join("\n")
}

export function parseArgs(argv: string[]): { files: string[]; tol: number } {
  const tolIdx = argv.indexOf("--tol")
  const tol = tolIdx >= 0 ? Number(argv[tolIdx + 1]) : 0
  const files = argv.filter((a, i) => !a.startsWith("--") && (tolIdx < 0 || i !== tolIdx + 1))
  return { files, tol }
}

function main(): void {
  const { files, tol } = parseArgs(process.argv.slice(2))
  if (files.length !== 2 || !Number.isFinite(tol)) {
    console.error("usage: returns-diff <before.json> <after.json> [--tol N]")
    process.exit(2)
  }
  const before = JSON.parse(readFileSync(files[0], "utf8")) as Baseline
  const after = JSON.parse(readFileSync(files[1], "utf8")) as Baseline
  const diffs = diffBaselines(before, after, tol)
  console.log(formatDiff(diffs))
  const moved = diffs.filter((d) => d.status !== "identical")
  console.log(`\n${diffs.length - moved.length} identical, ${moved.length} changed`)
  if (moved.length > 0) process.exitCode = 1
}

if (process.argv[1]?.endsWith("returns-diff.js") || process.argv[1]?.endsWith("returns-diff.ts")) {
  main()
}
