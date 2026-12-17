import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { eq } from "drizzle-orm"
import { createInternalRoutes } from "./internal.js"
import { createImportRoutes } from "./import.js"
import { makeHarness, insertPosition, type Harness } from "./test-utils.js"
import {
  portfolios,
  positions,
  portfolioTransactions,
  splitEvents,
  portfolioBackfillMetadata,
  chartProjectionState,
  labels,
  positionLabels,
} from "../db/schema.js"
import { positionInPortfolio } from "../db/position-membership.js"
import { notifyTransactionsChanged, __resetRecalcQueueForTests } from "../services/recalc-queue.js"

async function boot() {
  const h = await makeHarness()
  const app = new Hono()
  app.route("/api/import", createImportRoutes(h.db))
  app.route("/internal", createInternalRoutes(h.db))
  return { ...h, app }
}

async function seedPortfolio(h: Harness) {
  const userId = "user-1"
  const portfolioId = crypto.randomUUID()
  await h.db.insert(portfolios).values({
    userId,
    id: portfolioId,
    name: "Transakcje",
    baseCurrency: "PLN",
  })
  return { userId, portfolioId }
}

async function importBuy(
  h: Harness,
  portfolioId: string,
  over: { rowExecutedAt?: string; ptx?: Record<string, unknown> } = {},
) {
  const res = await h.app.request("/api/import/transactions", {
    method: "POST",
    headers: { ...h.headers, "content-type": "application/json" },
    body: JSON.stringify({
      source: { externalSource: "google-sheets:transakcje", spreadsheetId: "spr-1", sheet: "tx" },
      transactions: [
        {
          externalId: `buy-${Math.random().toString(36).slice(2, 8)}`,
          portfolioName: "Transakcje",
          executedAt: over.rowExecutedAt ?? "2024-01-15T10:00:00.000Z",
          portfolioTx: {
            portfolioId,
            type: "BUY",
            instrumentSymbol: "AAPL",
            assetType: "STOCK",
            quantity: 10,
            price: 100,
            currency: "USD",
            ...over.ptx,
          },
        },
      ],
    }),
  })
  expect(res.status).toBe(200)
}

function applySplit(h: Harness, body: Record<string, unknown>) {
  return h.app.request("/internal/apply-split", {
    method: "POST",
    headers: { ...h.headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

async function importSell(
  h: Harness,
  portfolioId: string,
  executedAt: string,
  quantity: number,
  price: number,
) {
  const res = await h.app.request("/api/import/transactions", {
    method: "POST",
    headers: { ...h.headers, "content-type": "application/json" },
    body: JSON.stringify({
      source: { externalSource: "google-sheets:transakcje", spreadsheetId: "spr-1", sheet: "tx" },
      transactions: [
        {
          externalId: `sell-${Math.random().toString(36).slice(2, 8)}`,
          portfolioName: "Transakcje",
          executedAt,
          portfolioTx: {
            portfolioId,
            type: "SELL",
            instrumentSymbol: "AAPL",
            assetType: "STOCK",
            quantity,
            price,
            currency: "USD",
          },
        },
      ],
    }),
  })
  expect(res.status).toBe(200)
}

async function ptxOf(h: Harness, portfolioId: string) {
  const rows = await h.db.select().from(portfolioTransactions).where(eq(portfolioTransactions.portfolioId, portfolioId))
  return rows
}

async function posOf(h: Harness, portfolioId: string) {
  const rows = await h.db.select().from(positions).where(positionInPortfolio(portfolioId))
  return rows
}

describe("POST /internal/apply-split (§23.6)", () => {
  it("restates pre-split rows from frozen originals: 2x then 3x => 6x (Amazon-style cumulative)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)

    const first = await (await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })).json()
    expect(first).toEqual({ updatedTransactions: 1, affectedPortfolios: 1 })

    const rows1 = await ptxOf(h, portfolioId)
    expect(Number(rows1[0].quantity)).toBe(20)
    expect(Number(rows1[0].price)).toBe(50)
    expect(Number(rows1[0].originalQuantity)).toBe(10)
    expect(Number(rows1[0].originalPrice)).toBe(100)

    const pos1 = await posOf(h, portfolioId)
    expect(Number(pos1[0].quantity)).toBe(20)
    expect(Number(pos1[0].averageCostBasis)).toBe(50)

    const second = await (await applySplit(h, { symbol: "AAPL", factor: 3, effectiveDate: "2024-03-01" })).json()
    expect(second).toEqual({ updatedTransactions: 1, affectedPortfolios: 1 })

    const rows2 = await ptxOf(h, portfolioId)
    expect(Number(rows2[0].quantity)).toBe(60)
    expect(Number(rows2[0].price)).toBeCloseTo(16.66666667, 8)
    expect(Number(rows2[0].originalQuantity)).toBe(10)
    expect(Number(rows2[0].originalPrice)).toBe(100)

    const pos2 = await posOf(h, portfolioId)
    expect(Number(pos2[0].quantity)).toBe(60)
    expect(Number(pos2[0].averageCostBasis)).toBeCloseTo(16.66666667, 8)
  })

  it("persists provider provenance on the durable split event", async () => {
    const h = await boot()
    await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01", source: "openst:fmp" })
    const events = await h.db.select().from(splitEvents)
    expect(events[0]).toMatchObject({ symbol: "AAPL", factor: "2.00000000", effectiveDate: "2024-02-01", source: "openst:fmp" })
    expect(events[0]?.appliedAt).toBeInstanceOf(Date)
  })

  it("re-applying the same (symbol, effectiveDate) is a no-op (idempotent from frozen originals)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)

    await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })
    const afterFirst = await ptxOf(h, portfolioId)
    expect(Number(afterFirst[0].quantity)).toBe(20)

    const retry = await (await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })).json()
    expect(retry).toEqual({ updatedTransactions: 0, affectedPortfolios: 0 })

    const afterRetry = await ptxOf(h, portfolioId)
    expect(Number(afterRetry[0].quantity)).toBe(20)
    expect(Number(afterRetry[0].price)).toBe(50)

    await applySplit(h, { symbol: "AAPL", factor: 3, effectiveDate: "2024-03-01" })
    const olderRetry = await (await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })).json()
    expect(olderRetry).toEqual({ updatedTransactions: 0, affectedPortfolios: 0 })
    const rows = await ptxOf(h, portfolioId)
    expect(Number(rows[0].quantity)).toBe(60)
  })

  it("a conflicting factor for the same (symbol, effectiveDate) does not overwrite the first write", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)

    await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })
    await applySplit(h, { symbol: "AAPL", factor: 5, effectiveDate: "2024-02-01" })

    const rows = await ptxOf(h, portfolioId)
    expect(Number(rows[0].quantity)).toBe(20)
  })

  it("rows executed between splits are restated only by later splits", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)
    await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })

    const sellRes = await h.app.request("/api/import/transactions", {
      method: "POST",
      headers: { ...h.headers, "content-type": "application/json" },
      body: JSON.stringify({
        source: { externalSource: "google-sheets:transakcje", spreadsheetId: "spr-1", sheet: "tx" },
        transactions: [
          {
            externalId: "sell-1",
            portfolioName: "Transakcje",
            executedAt: "2024-02-15T10:00:00.000Z",
            portfolioTx: {
              portfolioId,
              type: "SELL",
              instrumentSymbol: "AAPL",
              assetType: "STOCK",
              quantity: 5,
              price: 55,
              currency: "USD",
            },
          },
        ],
      }),
    })
    expect(sellRes.status).toBe(200)

    await applySplit(h, { symbol: "AAPL", factor: 3, effectiveDate: "2024-03-01" })

    const rows = (await ptxOf(h, portfolioId)).sort((a, b) => (a.executedAt < b.executedAt ? -1 : 1))
    expect(Number(rows[0].quantity)).toBe(60)
    expect(Number(rows[0].price)).toBeCloseTo(16.66666667, 8)
    expect(Number(rows[1].quantity)).toBe(15)
    expect(Number(rows[1].price)).toBeCloseTo(18.33333333, 8)
    expect(Number(rows[1].originalQuantity)).toBe(5)

    const pos = await posOf(h, portfolioId)
    expect(Number(pos[0].quantity)).toBe(45)
    expect(Number(pos[0].averageCostBasis)).toBeCloseTo(16.66666667, 8)
  })

  it("rows executed on or after the effective date are untouched", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId, { rowExecutedAt: "2024-02-01T10:00:00.000Z" })

    const res = await (await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })).json()
    expect(res).toEqual({ updatedTransactions: 0, affectedPortfolios: 0 })

    const rows = await ptxOf(h, portfolioId)
    expect(Number(rows[0].quantity)).toBe(10)
  })

  it("restates every user's rows for the symbol; other symbols and users' other positions survive", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)

    const user2Portfolio = crypto.randomUUID()
    const user2Pos = crypto.randomUUID()
    const user2MsftPos = crypto.randomUUID()
    await h.db.insert(portfolios).values({
      userId: "user-2",
      id: user2Portfolio,
      name: "P2",
      baseCurrency: "USD",
    })
    for (const posId of [user2Pos, user2MsftPos]) {
      await insertPosition(h.db, {
        userId: "user-2",
        portfolioId: user2Portfolio,
        id: posId,
        symbol: posId === user2Pos ? "AAPL" : "MSFT",
        quantity: "1",
        averageCostBasis: "1",
        instrumentCurrency: "USD",
        assetType: "STOCK",
      })
    }
    const ptxValues = [
      {
        userId: "user-2",
        portfolioId: user2Portfolio,
        positionId: user2Pos,
        type: "BUY",
        instrumentSymbol: "AAPL",
        quantity: "5",
        price: "100",
        originalQuantity: "5",
        originalPrice: "100",
        currency: "USD",
        totalAmount: "500",
        executedAt: new Date("2024-01-01T00:00:00.000Z"),
      },
      {
        userId: "user-2",
        portfolioId: user2Portfolio,
        positionId: user2MsftPos,
        type: "BUY",
        instrumentSymbol: "MSFT",
        quantity: "3",
        price: "30",
        originalQuantity: "3",
        originalPrice: "30",
        currency: "USD",
        totalAmount: "90",
        executedAt: new Date("2024-01-01T00:00:00.000Z"),
      },
    ]
    await h.db.insert(portfolioTransactions).values(ptxValues)
    await h.db
      .update(positions)
      .set({ quantity: "5", averageCostBasis: "100" })
      .where(eq(positions.id, user2Pos))

    const res = await (await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })).json()
    expect(res).toEqual({ updatedTransactions: 2, affectedPortfolios: 2 })

    const all = await h.db.select().from(portfolioTransactions)
    for (const r of all) {
      if (r.instrumentSymbol === "AAPL") {
        expect(Number(r.quantity)).toBe(Number(r.originalQuantity) * 2)
        expect(Number(r.price)).toBe(Number(r.originalPrice) / 2)
      } else {
        expect(Number(r.quantity)).toBe(3)
        expect(Number(r.price)).toBe(30)
      }
    }
  })

  it("restates position current price and market value with the cumulative factor", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)
    const [pos] = await h.db
      .update(positions)
      .set({ currentPrice: "150", marketValue: "1500", unrealizedGainLoss: "500", dayChange: "1", dayChangePercent: "2" })
      .where(positionInPortfolio(portfolioId))
      .returning()
    expect(Number(pos.currentPrice)).toBe(150)

    await applySplit(h, { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" })

    const [after] = await h.db.select().from(positions).where(positionInPortfolio(portfolioId))
    expect(Number(after.quantity)).toBe(20)
    expect(Number(after.averageCostBasis)).toBe(50)
    expect(Number(after.currentPrice)).toBe(75)
    expect(Number(after.marketValue)).toBe(1500)
    expect(Number(after.unrealizedGainLoss)).toBe(500)
    expect(Number(after.dayChange)).toBe(0.5)
    expect(Number(after.dayChangePercent)).toBe(2)
  })

  it("rejects invalid payloads with 422", async () => {
    const h = await boot()
    for (const body of [
      { symbol: "AAPL", factor: 0, effectiveDate: "2024-02-01" },
      { symbol: "AAPL", factor: -2, effectiveDate: "2024-02-01" },
      { symbol: "AAPL", factor: "abc", effectiveDate: "2024-02-01" },
      { symbol: "", factor: 2, effectiveDate: "2024-02-01" },
      { symbol: "AAPL", factor: 2, effectiveDate: "2024-02-30" },
      { factor: 2, effectiveDate: "2024-02-01" },
      { symbol: "AAPL", factor: 2 },
    ]) {
      const res = await applySplit(h, body)
      expect(res.status).toBe(422)
    }
  })

  it("requires no JWT (internal network only)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await importBuy(h, portfolioId)

    const res = await h.app.request("/internal/apply-split", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "AAPL", factor: 2, effectiveDate: "2024-02-01" }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()).updatedTransactions).toBe(1)
  })

  // #110 — a split detected AFTER a position closed must still restate its
  // historical transactions (the daily scan now covers closed positions, and
  // this is the apply-side guarantee that restates them).
  it("#110 — a closed position with a post-close split is restated and stays closed", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    // BUY 10 @ 100 on 2024-01-15, SELL 10 @ 120 on 2024-04-15 → closed position.
    await importBuy(h, portfolioId)
    await importSell(h, portfolioId, "2024-04-15T10:00:00.000Z", 10, 120)

    const posBefore = await posOf(h, portfolioId)
    expect(posBefore.length).toBe(1)
    expect(posBefore[0].isOpen).toBe(false)
    expect(Number(posBefore[0].quantity)).toBe(0)

    // 5:1 split effective 2024-06-10 — after both the buy and the sell.
    const res = await (await applySplit(h, { symbol: "AAPL", factor: 5, effectiveDate: "2024-06-10" })).json()
    expect(res).toEqual({ updatedTransactions: 2, affectedPortfolios: 1 })

    const rows = (await ptxOf(h, portfolioId)).sort(
      (a, b) => (a.executedAt < b.executedAt ? -1 : 1),
    )
    expect(rows).toHaveLength(2)
    // BUY restated: quantity ×5, price ÷5 (frozen originals intact).
    expect(rows[0].type).toBe("BUY")
    expect(Number(rows[0].quantity)).toBe(50)
    expect(Number(rows[0].price)).toBe(20)
    expect(Number(rows[0].originalQuantity)).toBe(10)
    expect(Number(rows[0].originalPrice)).toBe(100)
    // SELL restated too — this is the row the open-only scan could never see.
    expect(rows[1].type).toBe("SELL")
    expect(Number(rows[1].quantity)).toBe(50)
    expect(Number(rows[1].price)).toBeCloseTo(24, 8)

    // The position stays closed at zero; only its average cost basis moves.
    const posAfter = await posOf(h, portfolioId)
    expect(posAfter.length).toBe(1)
    expect(posAfter[0].isOpen).toBe(false)
    expect(Number(posAfter[0].quantity)).toBe(0)
    expect(Number(posAfter[0].averageCostBasis)).toBe(20)
  })
})

/**
 * §63.4 — the derived side of the Gotówka reconciliation.
 *
 * The recon used to compare the user's sheet against itself, so it could only
 * ever confirm the workbook is internally consistent. It needs wallets' own
 * replayed ledger, and it needs it AS OF the sheet's last row rather than as of
 * today, or the days in between are reported as a discrepancy.
 */
describe("§63.4: GET /internal/cash-balances", () => {
  // The route has no user identity, so the FX layer needs the shared service
  // token. Without it `resolveServiceToken` throws — which is the §63.10
  // behaviour working, not a test setup detail: it is what stopped the first
  // deploy of this route from degrading every foreign-currency row 1:1.
  beforeEach(() => {
    process.env.INSTRUMENTS_SERVICE_TOKEN = "test-service-token"
  })
  afterEach(() => {
    delete process.env.INSTRUMENTS_SERVICE_TOKEN
  })

  async function seedDeposit(h: Harness, portfolioId: string, amount: number, ccy: string, on: string) {
    const res = await h.app.request("/api/import/transactions", {
      method: "POST",
      headers: { ...h.headers, "content-type": "application/json" },
      body: JSON.stringify({
        source: { externalSource: "google-sheets:transakcje", spreadsheetId: "spr-1", sheet: "tx" },
        transactions: [
          {
            externalId: `dep-${Math.random().toString(36).slice(2, 8)}`,
            portfolioName: "Transakcje",
            executedAt: `${on}T10:00:00.000Z`,
            cashTx: { type: "DEPOSIT", amount, currency: ccy, transactionDate: on },
          },
        ],
      }),
    })
    expect(res.status).toBe(200)
  }

  it("returns the derived per-currency balance and its base-currency total", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await seedDeposit(h, portfolioId, 1000, "PLN", "2024-01-15")

    const res = await h.app.request("/internal/cash-balances?asOf=2024-02-01")
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.asOf).toBe("2024-02-01")
    const row = body.portfolios.find((p: { id: string }) => p.id === portfolioId)
    expect(row.baseCurrency).toBe("PLN")
    expect(row.total).toBeCloseTo(1000, 2)
    expect(row.balances).toEqual([{ currency: "PLN", balance: 1000 }])
  })

  /**
   * The load-bearing property. A default of "today" would make the recon compare
   * a stale sheet row against a fresh balance, and the operator would be shown a
   * discrepancy made of the days in between.
   */
  it("is as-of the requested date, not as-of today", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await seedDeposit(h, portfolioId, 1000, "PLN", "2024-01-15")
    await seedDeposit(h, portfolioId, 500, "PLN", "2024-06-15")

    const early = await (await h.app.request("/internal/cash-balances?asOf=2024-02-01")).json()
    const late = await (await h.app.request("/internal/cash-balances?asOf=2024-07-01")).json()
    const find = (b: { portfolios: { id: string; total: number }[] }) =>
      b.portfolios.find((p) => p.id === portfolioId)!.total

    expect(find(early)).toBeCloseTo(1000, 2)
    expect(find(late)).toBeCloseTo(1500, 2)
  })

  it("rejects a missing or malformed asOf with 422", async () => {
    const h = await boot()
    for (const q of ["", "?asOf=", "?asOf=29-09-2026", "?asOf=yesterday"]) {
      const res = await h.app.request(`/internal/cash-balances${q}`)
      expect(res.status, `asOf=${q}`).toBe(422)
    }
  })

  it("needs no JWT (internal network only)", async () => {
    const h = await boot()
    await seedPortfolio(h)
    const res = await h.app.request("/internal/cash-balances?asOf=2024-02-01")
    expect(res.status).toBe(200)
  })

  /**
   * Found by deploying this route: with no `INSTRUMENTS_SERVICE_TOKEN` the FX
   * lookup 401s, `strict: true` turns that into an abort, and the route answers
   * 500. The alternative — `authToken: null`, which is what this called first —
   * degrades every foreign-currency row to a 1:1 conversion and returns a
   * confidently wrong number. Asserted so the credential cannot be dropped again
   * without this failing.
   */
  it("fails loudly rather than degrading FX, when the service token is absent", async () => {
    delete process.env.INSTRUMENTS_SERVICE_TOKEN
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await seedDeposit(h, portfolioId, 100, "GBP", "2024-01-15")

    const res = await h.app.request("/internal/cash-balances?asOf=2024-02-01")
    expect(res.status).toBe(500)
  })
})

/**
 * pfire-docs #312 — recalculation status visibility.
 *
 * The persisted backfill status is written at PASS START, so during the
 * grace/queue window the DB still says `complete` while a re-import is
 * coalescing. The route must stitch the in-process runner truth (active /
 * queued / gracePending) with the persisted rows — the metadata alone is
 * never queue truth.
 */
describe("GET /internal/recalc-status (pfire-docs #312)", () => {
  // The import-based suites above fire `notifyTransactionsChanged` and leave
  // grace jobs in the module-level map; the queue state is process-wide, so
  // this suite must start (and end) from a clean one or `gracePending` leaks
  // across tests.
  beforeEach(() => {
    __resetRecalcQueueForTests()
  })
  afterEach(() => {
    __resetRecalcQueueForTests()
  })

  it("an empty queue reports terminal state: runner empty, persisted rows pass through", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await h.db.insert(portfolioBackfillMetadata).values({
      portfolioId,
      status: "complete",
      startedAt: new Date("2026-12-16T10:00:00Z"),
      completedAt: new Date("2026-12-16T10:02:00Z"),
    })
    await h.db.insert(chartProjectionState).values({
      portfolioId,
      generation: 3,
      version: 2,
      status: "complete",
      dirtyFrom: null,
      updatedAt: new Date("2026-12-16T10:02:00Z"),
    })
    // A portfolio with neither row yet — backfill/charting must read null,
    // not a made-up status.
    await h.db.insert(portfolios).values({
      userId: "user-1",
      name: "Bez wierszy",
      baseCurrency: "PLN",
    })

    const res = await h.app.request("/internal/recalc-status")
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.runner).toEqual({ active: null, queued: [], gracePending: [] })
    expect(typeof body.generatedAt).toBe("string")
    expect(body.portfolios).toHaveLength(2)

    const done = body.portfolios.find((p: { portfolioId: string }) => p.portfolioId === portfolioId)
    expect(done.name).toBe("Transakcje")
    expect(done.backfill).toEqual({
      status: "complete",
      startedAt: "2026-12-16T10:00:00.000Z",
      completedAt: "2026-12-16T10:02:00.000Z",
      errorMessage: null,
    })
    expect(done.charting).toEqual({
      status: "complete",
      dirtyFrom: null,
      version: 2,
      updatedAt: "2026-12-16T10:02:00.000Z",
    })

    const bare = body.portfolios.find((p: { name: string }) => p.name === "Bez wierszy")
    expect(bare.backfill).toBeNull()
    expect(bare.charting).toBeNull()
  })

  it("the grace window is visible: a mutation notify shows up before anything is queued", async () => {
    // The whole point of #312: during the coalescing grace the persisted
    // status still says `complete` and the runner queue is empty — the ONLY
    // place this portfolio is visible is `gracePending`.
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    await h.db.insert(portfolioBackfillMetadata).values({ portfolioId, status: "complete" })

    notifyTransactionsChanged(h.db, portfolioId, "token")

    const res = await h.app.request("/internal/recalc-status")
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.runner.gracePending).toContain(portfolioId)
    expect(body.runner.queued).toEqual([])
    expect(body.runner.active).toBeNull()
    // ...and the persisted row lags by design: it still reads complete.
    expect(
      body.portfolios.find((p: { portfolioId: string }) => p.portfolioId === portfolioId).backfill.status,
    ).toBe("complete")
  })

  it("needs no JWT (internal network only)", async () => {
    const h = await boot()
    await seedPortfolio(h)
    const res = await h.app.request("/internal/recalc-status")
    expect(res.status).toBe(200)
  })
})

/**
 * pfire-docs #313 — the admin-triggered force recompute. Same core as the
 * user-facing POST /portfolios/:id/recompute (covered by recompute.test.ts);
 * this suite covers the internal surface: no ownership check, uuid validation,
 * "queued" response, both modes.
 */
describe("POST /internal/recompute/:portfolioId (pfire-docs #313)", () => {
  // §63.10 — the pass is a NON-USER caller: resolveServiceToken() throws when
  // the shared secret is unset, and the route must fail fast rather than queue
  // a pass that cannot price.
  beforeEach(() => {
    process.env.INSTRUMENTS_SERVICE_TOKEN = "test-service-token"
  })
  afterEach(() => {
    // The pass is fire-and-forget through the serialized runner; clear any
    // slot it still holds so later suites start clean.
    __resetRecalcQueueForTests()
    delete process.env.INSTRUMENTS_SERVICE_TOKEN
  })

  function recompute(h: Harness, portfolioId: string, query = "") {
    return h.app.request(`/internal/recompute/${portfolioId}${query}`, {
      method: "POST",
      headers: { ...h.headers, "content-type": "application/json" },
    })
  }

  it("404s an unknown portfolio", async () => {
    const h = await boot()
    const res = await recompute(h, crypto.randomUUID())
    expect(res.status).toBe(404)
  })

  it("422s a non-uuid id before touching the database", async () => {
    const h = await boot()
    const res = await h.app.request("/internal/recompute/not-a-uuid", {
      method: "POST",
      headers: { ...h.headers },
    })
    expect(res.status).toBe(422)
  })

  it("answers pending for the full (default) mode — the response means queued, not done", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    const res = await recompute(h, portfolioId)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ backfillStatus: "pending" })
  })

  it("accepts mode=upsert (the additive pass)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    const res = await recompute(h, portfolioId, "?mode=upsert")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ backfillStatus: "pending" })
  })

  it("needs no JWT (internal network only)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    const res = await h.app.request(`/internal/recompute/${portfolioId}`, { method: "POST" })
    expect(res.status).toBe(200)
  })

  it("fails fast without INSTRUMENTS_SERVICE_TOKEN — a pass that cannot price is never queued (§63.10)", async () => {
    const h = await boot()
    const { portfolioId } = await seedPortfolio(h)
    delete process.env.INSTRUMENTS_SERVICE_TOKEN
    const res = await recompute(h, portfolioId)
    expect(res.status).toBe(500)
  })
})

/**
 * pfire-docs #317 — `derivedFrom` on virtual portfolios: the real portfolios
 * whose positions carry the virtual's label (the set the #314 cascade arms)
 * and how many of them currently have stale chart facts. Real portfolios get
 * null — they own their chart facts and carry the warning themselves.
 */
describe("GET /internal/recalc-status — derivedFrom (pfire-docs #317)", () => {
  beforeEach(() => {
    __resetRecalcQueueForTests()
  })
  afterEach(() => {
    __resetRecalcQueueForTests()
  })

  async function seedDerivedFixture(h: Harness) {
    const userId = "user-1"
    const [l] = await h.db.insert(labels).values({ userId, name: "L317", color: "#111111" }).returning()
    // Two real portfolios, each with one position carrying L; p1's chart
    // facts are stale, p2's are complete.
    const [p1] = await h.db
      .insert(portfolios)
      .values({ userId, name: "P1-317", baseCurrency: "PLN" })
      .returning()
    const [p2] = await h.db
      .insert(portfolios)
      .values({ userId, name: "P2-317", baseCurrency: "PLN" })
      .returning()
    const [p3] = await h.db
      .insert(portfolios)
      .values({ userId, name: "P3-317 unrelated", baseCurrency: "PLN" })
      .returning()
    const x1 = await insertPosition(h.db, {
      userId, portfolioId: p1.id, symbol: "AAPL", quantity: "1",
      averageCostBasis: "1", instrumentCurrency: "USD", assetType: "STOCK",
    })
    const x2 = await insertPosition(h.db, {
      userId, portfolioId: p2.id, symbol: "MSFT", quantity: "1",
      averageCostBasis: "1", instrumentCurrency: "USD", assetType: "STOCK",
    })
    await insertPosition(h.db, {
      userId, portfolioId: p3.id, symbol: "INTC", quantity: "1",
      averageCostBasis: "1", instrumentCurrency: "USD", assetType: "STOCK",
    })
    await h.db.insert(positionLabels).values([
      { positionId: x1.id, labelId: l.id },
      { positionId: x2.id, labelId: l.id },
    ])
    await h.db.insert(chartProjectionState).values([
      { portfolioId: p1.id, generation: 1, version: 1, status: "stale", dirtyFrom: null, updatedAt: new Date() },
      { portfolioId: p2.id, generation: 1, version: 1, status: "complete", dirtyFrom: null, updatedAt: new Date() },
    ])
    // The virtual over L, and a label-less virtual.
    const [v] = await h.db
      .insert(portfolios)
      .values({ userId, name: "V: L317", baseCurrency: "PLN", isVirtual: true, labelId: l.id })
      .returning()
    const [vNoLabel] = await h.db
      .insert(portfolios)
      .values({ userId, name: "V: no label", baseCurrency: "PLN", isVirtual: true })
      .returning()
    return { l, p1, p2, p3, v, vNoLabel }
  }

  it("virtuals get the member set + stale count; real and unrelated portfolios get null", async () => {
    const h = await boot()
    const s = await seedDerivedFixture(h)

    const res = await h.app.request("/internal/recalc-status")
    expect(res.status).toBe(200)
    const body = await res.json()
    const rowOf = (id: string) => body.portfolios.find((p: { portfolioId: string }) => p.portfolioId === id)

    // P1 + P2 carry the label; P1 is stale → {2, 1}. P3 is unrelated.
    expect(rowOf(s.v.id).derivedFrom).toEqual({ members: 2, staleMembers: 1 })
    expect(rowOf(s.p1.id).derivedFrom).toBeNull()
    expect(rowOf(s.p2.id).derivedFrom).toBeNull()
    expect(rowOf(s.p3.id).derivedFrom).toBeNull()
  })

  it("a label-less virtual has zero members, not an error", async () => {
    const h = await boot()
    const s = await seedDerivedFixture(h)

    const res = await h.app.request("/internal/recalc-status")
    const body = await res.json()
    const row = body.portfolios.find((p: { portfolioId: string }) => p.portfolioId === s.vNoLabel.id)
    expect(row.derivedFrom).toEqual({ members: 0, staleMembers: 0 })
  })
})
