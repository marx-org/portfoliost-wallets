import { and, eq, inArray } from "drizzle-orm"
import type { DB } from "../db/index.js"
import { portfolioTransactions, portfolios } from "../db/schema.js"
import { transactionInPortfolio } from "../db/position-membership.js"
import { rateToBase, toDateStr } from "./cashLedger.js"
import { rowIncomeNative } from "./income.js"

/**
 * Flows of a VIRTUAL portfolio, derived from the trades of its member positions (#151).
 *
 * A virtual portfolio is a read-only label view and holds no cash, so the cash
 * ledger (`dailyExternalFlows`) is empty for it: every day's `invested` and
 * `net_flow` were 0, which made every BUY read as a market gain until #144 withheld
 * the return instead. The money in is there, as trades.
 *
 * Three series, in the virtual portfolio's base currency, each day at its own
 * historical rate:
 *
 *   `invested` — BUY (cost + fee) − SELL (proceeds − fee). The capital basis the user
 *                sees. Income never touches it, so it cannot go down because a
 *                dividend was paid.
 *   `income`   — DIVIDEND, net of withholding. Shown beside the value; not a flow.
 *   `netFlow`  — `invested − income`: what the return engine must be neutral to. A
 *                dividend is a dated distribution, not a pool: it leaves the
 *                portfolio (a negative flow), so a dividend day books price change
 *                plus the dividend as return, and a reinvested dividend is two honest
 *                events (payout, then a buy) instead of value counted twice.
 *
 * Option legs (a SELL premium paired with its `#e` EXPIRATION) are not share trades
 * and are excluded, as `computeSnapshotBatch` excludes them from the quantity series.
 * A transfer between two member positions nets out of the label's quantity and is not
 * a flow here; a transfer across the label boundary is not modelled.
 */
export interface VirtualFlows {
  invested: Map<string, number>
  income: Map<string, number>
  netFlow: Map<string, number>
}

const FLOW_TYPES = ["BUY", "SELL", "DIVIDEND"] as const

export async function virtualTradeFlows(
  db: DB,
  authToken: string | null,
  portfolioId: string,
  from: string,
  to: string,
  baseCurrency: string,
  opts: { strict?: boolean } = {},
): Promise<VirtualFlows> {
  const base = baseCurrency.toUpperCase()
  const invested = new Map<string, number>()
  const income = new Map<string, number>()
  const netFlow = new Map<string, number>()

  const optionRows = await db
    .select({ externalId: portfolioTransactions.externalId })
    .from(portfolioTransactions)
    .where(and(transactionInPortfolio(portfolioId), eq(portfolioTransactions.type, "EXPIRATION")))
  const optionLegIds = new Set<string>()
  for (const r of optionRows) if (r.externalId) optionLegIds.add(r.externalId.replace(/#e$/, ""))

  const rows = await db
    .select({
      type: portfolioTransactions.type,
      quantity: portfolioTransactions.quantity,
      price: portfolioTransactions.price,
      exchangeRate: portfolioTransactions.exchangeRate,
      totalAmount: portfolioTransactions.totalAmount,
      convertedTotalAmount: portfolioTransactions.convertedTotalAmount,
      fees: portfolioTransactions.fees,
      convertedFees: portfolioTransactions.convertedFees,
      externalId: portfolioTransactions.externalId,
      executedAt: portfolioTransactions.executedAt,
      ownerBase: portfolios.baseCurrency,
    })
    .from(portfolioTransactions)
    .innerJoin(portfolios, eq(portfolios.id, portfolioTransactions.portfolioId))
    .where(
      and(
        transactionInPortfolio(portfolioId),
        inArray(portfolioTransactions.type, [...FLOW_TYPES]),
      ),
    )
    .orderBy(portfolioTransactions.executedAt)

  const rateCache = new Map<string, number>()
  const rate = async (from: string, day: string): Promise<number> => {
    if (from === base) return 1
    const key = `${from}>${base}@${day}`
    const hit = rateCache.get(key)
    if (hit !== undefined) return hit
    const r = await rateToBase(authToken, from, base, day, opts)
    rateCache.set(key, r)
    return r
  }
  const add = (m: Map<string, number>, day: string, v: number) => m.set(day, (m.get(day) ?? 0) + v)

  for (const r of rows) {
    const day = toDateStr(r.executedAt)
    if (!day || day < from || day > to) continue
    if (r.type !== "DIVIDEND" && r.externalId && optionLegIds.has(r.externalId.replace(/#e$/, ""))) continue

    const ownerBase = (r.ownerBase ?? base).toUpperCase()
    const toBase = await rate(ownerBase, day)

    if (r.type === "DIVIDEND") {
      const net = rowIncomeNative({
        portfolioId: "",
        totalAmount: r.totalAmount,
        exchangeRate: r.exchangeRate,
        convertedTotalAmount: r.convertedTotalAmount,
      })
      add(income, day, net * toBase)
      continue
    }

    const fx = Number(r.exchangeRate ?? 1) || 1
    const notional = Math.abs(Number(r.quantity)) * Number(r.price ?? 0) * fx
    const fee = r.convertedFees != null ? Number(r.convertedFees) : Number(r.fees ?? 0) * fx
    const amount = (r.type === "BUY" ? notional + fee : -(notional - fee)) * toBase
    add(invested, day, amount)
  }

  for (const day of new Set([...invested.keys(), ...income.keys()])) {
    netFlow.set(day, (invested.get(day) ?? 0) - (income.get(day) ?? 0))
  }
  return { invested, income, netFlow }
}

/** Cumulative `invested` of a virtual portfolio over all history (BUY − SELL, fees in). */
export async function virtualCapitalBasis(
  db: DB,
  authToken: string | null,
  portfolioId: string,
  baseCurrency: string,
  opts: { strict?: boolean } = {},
): Promise<number> {
  const f = await virtualTradeFlows(db, authToken, portfolioId, "0000-01-01", "9999-12-31", baseCurrency, opts)
  let total = 0
  for (const v of f.invested.values()) total += v
  return total
}

export function sumWindow(m: Map<string, number>, from?: string, to?: string): number {
  let s = 0
  for (const [day, v] of m) {
    if (from && day < from) continue
    if (to && day > to) continue
    s += v
  }
  return s
}
