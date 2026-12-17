import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeHarness, insertPosition } from "../routes/test-utils.js"
import { portfolios, labels, positionLabels, positionPortfolios, chartProjectionState } from "../db/schema.js"
import { virtualPortfoliosSharingPositions } from "../db/position-membership.js"
import { recalcPortfolioSeries } from "./backfill.js"
import {
  notifyTransactionsChanged,
  gracePendingPortfolios,
  __resetRecalcQueueForTests,
  boundedGraceMs,
  MAX_GRACE_MS,
} from "./recalc-queue.js"

// The queue's job is scheduling/coalescing — recalcPortfolioSeries itself is
// covered by backfill.test.ts, so here it is fully mocked and controlled.
//
// §76.3 switched the queue from `recalcPortfolioHistory` (DELETE + rebuild) to
// `recalcPortfolioSeries` (additive upsert + the same pricing tail), so the
// mock follows the name the queue actually calls.
vi.mock("./backfill.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backfill.js")>()
  return { ...actual, recalcPortfolioSeries: vi.fn() }
})

const mockedRecalc = vi.mocked(recalcPortfolioSeries)

async function seedPortfolio(db: Awaited<ReturnType<typeof makeHarness>>["db"], userId: string, name = "Queue PF") {
  const [pf] = await db
    .insert(portfolios)
    .values({ userId, name, baseCurrency: "USD" })
    .returning()
  return pf
}

describe("recalc-queue (background recalc on transaction changes)", () => {
  it("bounds the configured grace period", () => {
    expect(boundedGraceMs("999999999")).toBe(3000)
    expect(boundedGraceMs("60000")).toBe(MAX_GRACE_MS)
    expect(boundedGraceMs("-1")).toBe(3000)
    expect(boundedGraceMs("not-a-number")).toBe(3000)
  })

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    __resetRecalcQueueForTests()
    vi.useRealTimers()
    mockedRecalc.mockReset()
  })

  it("coalesces a burst of changes into a single pass after the grace period", async () => {
    const { db, user } = await makeHarness("queue-user-1")
    const pf = await seedPortfolio(db, user.id)
    mockedRecalc.mockResolvedValue(undefined)

    // Broker-import style: many rapid mutations, one quiet tail.
    for (let i = 0; i < 1000; i++) {
      notifyTransactionsChanged(db, pf.id, "Bearer test")
    }
    expect(mockedRecalc).not.toHaveBeenCalled()

    // Mid-burst nothing fires; only after the (reset) grace does one pass run.
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockedRecalc).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2000)
    expect(mockedRecalc).toHaveBeenCalledTimes(1)

    // Map is clean: a later change behaves like a fresh burst.
    notifyTransactionsChanged(db, pf.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)
    expect(mockedRecalc).toHaveBeenCalledTimes(2)
  })

  it("kills an in-flight pass when new changes arrive, then restarts after grace with fresh data", async () => {
    const { db, user } = await makeHarness("queue-user-2")
    const pf = await seedPortfolio(db, user.id)

    let releaseFirst: () => void = () => {}
    const inFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    mockedRecalc.mockImplementationOnce(() => inFlight).mockResolvedValue(undefined)

    notifyTransactionsChanged(db, pf.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)
    expect(mockedRecalc).toHaveBeenCalledTimes(1)
    const firstSignal = mockedRecalc.mock.calls[0][4] as AbortSignal | undefined
    expect(firstSignal?.aborted).toBe(false)

    // New mutation arrives while the first pass is still running.
    notifyTransactionsChanged(db, pf.id, "Bearer test")
    expect(firstSignal?.aborted).toBe(true) // in-flight pass killed

    // Let the killed pass finish its (stale) work — it must NOT be counted as
    // a second run; the queue restarts from scratch after the grace period.
    releaseFirst()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockedRecalc).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(mockedRecalc).toHaveBeenCalledTimes(2)
    const restartSignal = mockedRecalc.mock.calls[1][4] as AbortSignal | undefined
    expect(restartSignal?.aborted).toBe(false) // fresh pass, uncontaminated signal
  })

  it("different portfolios both run, but serialized (one pass at a time cluster-wide)", async () => {
    const { db, user } = await makeHarness("queue-user-3")
    const pfA = await seedPortfolio(db, user.id, "Queue PF A")
    const pfB = await seedPortfolio(db, user.id, "Queue PF B")
    mockedRecalc.mockResolvedValue(undefined)

    notifyTransactionsChanged(db, pfA.id, "Bearer test")
    notifyTransactionsChanged(db, pfB.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)

    expect(mockedRecalc).toHaveBeenCalledTimes(2)
    expect(mockedRecalc.mock.calls[0][1]).toBe(pfA.id)
    expect(mockedRecalc.mock.calls[1][1]).toBe(pfB.id)
  })

  it("a second portfolio's pass waits for the first to finish (global concurrency 1)", async () => {
    const { db, user } = await makeHarness("queue-user-4")
    const pfA = await seedPortfolio(db, user.id, "Queue PF A")
    const pfB = await seedPortfolio(db, user.id, "Queue PF B")

    let releaseA: () => void = () => {}
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    mockedRecalc.mockImplementationOnce(() => gateA).mockResolvedValue(undefined)

    notifyTransactionsChanged(db, pfA.id, "Bearer test")
    notifyTransactionsChanged(db, pfB.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)

    // A is running; B must be queued, not running in parallel.
    expect(mockedRecalc).toHaveBeenCalledTimes(1)
    expect(mockedRecalc.mock.calls[0][1]).toBe(pfA.id)

    releaseA()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockedRecalc).toHaveBeenCalledTimes(2)
    expect(mockedRecalc.mock.calls[1][1]).toBe(pfB.id)
  })
  it("§76.3 — a single mutation enqueues exactly ONE pass, and it is the additive one", async () => {
    const { db, user } = await makeHarness("queue-user-5")
    const pf = await seedPortfolio(db, user.id)
    mockedRecalc.mockResolvedValue(undefined)

    notifyTransactionsChanged(db, pf.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)

    // One change → one pass. Not two (the old shape ran refreshQuotes AND this),
    // and not zero (the burst-coalescing must not swallow a lone edit).
    expect(mockedRecalc).toHaveBeenCalledTimes(1)
    expect(mockedRecalc).toHaveBeenCalledWith(
      db,
      pf.id,
      "Bearer test",
      expect.any(Date),
      expect.any(AbortSignal),
    )
  })

  it("§76.3 — concurrent mutations cannot interleave into a torn series", async () => {
    const { db, user } = await makeHarness("queue-user-6")
    const pf = await seedPortfolio(db, user.id)

    // Two overlapping passes attempt to start; the runner must let only one hold
    // the slot at a time, and the loser must be superseded rather than run beside
    // it — two writers on the same (portfolioId, snapshotDate) is the §63.2 race.
    const observed: string[] = []
    let concurrent = 0
    let peak = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    mockedRecalc.mockImplementation(async (_db, id) => {
      concurrent++
      peak = Math.max(peak, concurrent)
      observed.push(`start:${id}`)
      if (observed.length === 1) await gate
      observed.push(`end:${id}`)
      concurrent--
    })

    notifyTransactionsChanged(db, pf.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(3000)
    expect(observed).toEqual([`start:${pf.id}`])

    // A second mutation lands mid-pass: the in-flight one is aborted and a fresh
    // pass is queued. It must not run until the first has released the slot.
    notifyTransactionsChanged(db, pf.id, "Bearer test")
    release()
    await vi.advanceTimersByTimeAsync(0)

    // Peak concurrency must be 1 — a torn series requires two at once.
    expect(peak).toBe(1)
    // And the interleaving, if any, must be start→end, never start→start.
    for (let i = 0; i + 1 < observed.length; i += 2) {
      expect(observed[i]).toMatch(/^start:/)
      expect(observed[i + 1]).toMatch(/^end:/)
      expect(observed[i].slice(6)).toBe(observed[i + 1].slice(4))
    }
  })
})

// ── pfire-docs #314 — member mutations cascade to consolidated portfolios ───
//
// Virtual portfolios are label views over member positions. Before #314 a
// mutation on a real portfolio recomputed only that portfolio: the virtuals'
// stored snapshots/current_value lagged until the daily pass (prod evidence:
// the 2026-12-16 re-import drain recomputed 10 real portfolios while the five
// V: rows kept their 12:04Z state). The cascade arms the sharing virtuals
// through the same coalescing grace + serialized runner.

describe("#314 — member mutations cascade to consolidated (virtual) portfolios", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    __resetRecalcQueueForTests()
    vi.useRealTimers()
    mockedRecalc.mockReset()
  })

  /**
   * Seed: real P (position X) and real Q (position Y); label L1 on X, L2 on Y;
   * virtual V1 over L1 and V2 over L2; virtual V3 with an explicit
   * position_portfolios membership on X (the second membership branch).
   */
  async function seed314(db: Awaited<ReturnType<typeof makeHarness>>["db"], userId: string) {
    const P = await seedPortfolio(db, userId, "Real P")
    const Q = await seedPortfolio(db, userId, "Real Q")
    const X = await insertPosition(db, {
      userId,
      portfolioId: P.id,
      symbol: "AAPL",
      quantity: "10",
      averageCostBasis: "100",
      instrumentCurrency: "USD",
      assetType: "STOCK",
    })
    const Y = await insertPosition(db, {
      userId,
      portfolioId: Q.id,
      symbol: "MSFT",
      quantity: "5",
      averageCostBasis: "200",
      instrumentCurrency: "USD",
      assetType: "STOCK",
    })
    const [l1] = await db.insert(labels).values({ userId, name: "L1-314", color: "#111111" }).returning()
    const [l2] = await db.insert(labels).values({ userId, name: "L2-314", color: "#222222" }).returning()
    await db
      .insert(positionLabels)
      .values([
        { positionId: X.id, labelId: l1.id },
        { positionId: Y.id, labelId: l2.id },
      ])
    const [V1] = await db
      .insert(portfolios)
      .values({ userId, name: "V: L1", baseCurrency: "USD", isVirtual: true, labelId: l1.id })
      .returning()
    const [V2] = await db
      .insert(portfolios)
      .values({ userId, name: "V: L2", baseCurrency: "USD", isVirtual: true, labelId: l2.id })
      .returning()
    const [V3] = await db
      .insert(portfolios)
      .values({ userId, name: "V: member", baseCurrency: "USD", isVirtual: true })
      .returning()
    await db.insert(positionPortfolios).values({ positionId: X.id, portfolioId: V3.id })
    return { P, Q, X, Y, V1, V2, V3 }
  }

  it("the membership query finds label- AND membership-based virtuals, never unrelated ones", async () => {
    const { db, user } = await makeHarness("queue-user-314a")
    const s = await seed314(db, user.id)

    const found = await virtualPortfoliosSharingPositions(db, s.P.id)
    expect(found.sort()).toEqual([s.V1.id, s.V3.id].sort())

    // From Q's side only V2 (label L2 over Y) is affected.
    const fromQ = await virtualPortfoliosSharingPositions(db, s.Q.id)
    expect(fromQ).toEqual([s.V2.id])
  })

  it("a mutation on the real portfolio queues the sharing virtuals alongside it — and only them", async () => {
    const { db, user } = await makeHarness("queue-user-314b")
    const s = await seed314(db, user.id)
    mockedRecalc.mockResolvedValue(undefined)

    notifyTransactionsChanged(db, s.P.id, "Bearer test")
    // Flush the async cascade (the membership query) before asserting the armed set.
    await vi.advanceTimersByTimeAsync(0)

    const grace = gracePendingPortfolios()
    expect(grace).toContain(s.P.id)
    expect(grace).toContain(s.V1.id)
    expect(grace).toContain(s.V3.id)
    expect(grace).not.toContain(s.V2.id)

    await vi.advanceTimersByTimeAsync(3000)
    const ranIds = mockedRecalc.mock.calls.map((c) => c[1]).sort()
    expect(ranIds).toEqual([s.P.id, s.V1.id, s.V3.id].sort())
  })

  it("cascaded virtuals are armed WITHOUT charting bookkeeping (facts are out of their scope)", async () => {
    const { db, user } = await makeHarness("queue-user-314c")
    const s = await seed314(db, user.id)
    mockedRecalc.mockResolvedValue(undefined)

    notifyTransactionsChanged(db, s.P.id, "Bearer test")
    // Let everything settle: cascade, markChartingDirty, grace, enqueued passes.
    await vi.advanceTimersByTimeAsync(3000)

    const rows = await db.select().from(chartProjectionState)
    const marked = rows.map((r) => r.portfolioId)
    expect(marked).toContain(s.P.id)
    expect(marked).not.toContain(s.V1.id)
    expect(marked).not.toContain(s.V3.id)
  })

  it("a burst across several real portfolios coalesces to one pass per virtual", async () => {
    const { db, user } = await makeHarness("queue-user-314d")
    const s = await seed314(db, user.id)
    mockedRecalc.mockResolvedValue(undefined)

    // P and Q mutate in a burst; V3 shares X with P only, V1/V2 follow their labels.
    notifyTransactionsChanged(db, s.P.id, "Bearer test")
    notifyTransactionsChanged(db, s.Q.id, "Bearer test")
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(3000)

    const ranIds = mockedRecalc.mock.calls.map((c) => c[1])
    // Exactly one pass per portfolio — no duplicate from the double cascade.
    expect(new Set(ranIds).size).toBe(ranIds.length)
    expect(ranIds.sort()).toEqual([s.P.id, s.Q.id, s.V1.id, s.V2.id, s.V3.id].sort())
  })
})
