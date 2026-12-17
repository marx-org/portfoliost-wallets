/**
 * Recalc queue (planned in docs/proposals/benchmarks.md, 2026-09-05).
 *
 * After any transaction mutation the portfolio's value_snapshots history is
 * stale. Rather than recomputing per transaction (a broker import of thousands
 * would saturate the pod), this module coalesces changes into at most a couple
 * of background passes per portfolio:
 *
 *  - not running  → (re)arm a grace timer (RECALC_GRACE_MS, default 3000);
 *    every mutation resets it, so a continuous burst runs once, shortly after
 *    it quietens.
 *  - already running → the in-flight pass is aborted (it never commits a
 *    partial/stale series — see recalcPortfolioHistory) and a fresh pass is
 *    scheduled after the grace deadline.
 *
 * Passes execute through the global backfill runner
 * (backfill-runner.ts): at most ONE portfolio recompute in flight cluster-
 * wide, so a full import (N portfolios) drains one-by-one instead of fanning
 * out N parallel price-bar storms (2026-09-19 postgres CPU saturation).
 *
 * The module runs in a single pod replica. recalcPortfolioHistory is
 * idempotent (replace semantics), so a double run from a future multi-replica
 * deployment is harmless.
 */
import type { DB } from "../db/index.js"
import { recalcPortfolioSeries } from "./backfill.js"
import { abortActiveBackfill, enqueueBackfill, __resetBackfillRunnerForTests } from "./backfill-runner.js"
import { markChartingDirty } from "./charting/invalidation.js"
import { virtualPortfoliosSharingPositions } from "../db/position-membership.js"

export const MAX_GRACE_MS = 60_000

export function boundedGraceMs(value: string | undefined): number {
  switch (value) {
    case "0": return 0
    case "1000": return 1000
    case "3000": return 3000
    case "5000": return 5000
    case "10000": return 10000
    case "60000": return MAX_GRACE_MS
    default: return 3000
  }
}

const GRACE_MS = boundedGraceMs(process.env.RECALC_GRACE_MS)

interface Job {
  token: string
  timer: ReturnType<typeof setTimeout> | null
}

const jobs = new Map<string, Job>()

/**
 * Fire-and-forget signal that portfolio transactions changed. Coalesces: an
 * in-flight pass for the portfolio is aborted now and a fresh one is scheduled
 * after the grace period (executed by the serialized backfill runner).
 *
 * pfire-docs #314 — a real portfolio's mutation also cascades to the
 * consolidated (virtual) portfolios built on its positions: they are label
 * views, so their stored snapshots/current_value go stale the moment a member
 * changes, and before this cascade only the daily pass picked that up. The
 * cascade is fire-and-forget like the notify itself; a failure here must never
 * break the snapshot recalc of the portfolio that changed.
 */
export function notifyTransactionsChanged(db: DB, portfolioId: string, authToken: string): void {
  armGraceJob(db, portfolioId, authToken, { markCharting: true })
  void cascadeToVirtualPortfolios(db, portfolioId, authToken)
}

/**
 * Arm (or reset) the coalescing grace job for one portfolio.
 *
 * `markCharting` — charting facts are marked dirty so a reader can see a
 * rebuild is pending (the rebuild itself runs in the refresh/recompute
 * lifecycle, never on a chart read). Virtual portfolios skip it: chart facts
 * are out of their scope by design (the fleet refresh excludes them), and
 * marking would create a projection row that nothing ever rebuilds — the
 * panel would then show a stale flag forever.
 */
function armGraceJob(
  db: DB,
  portfolioId: string,
  authToken: string,
  opts: { markCharting: boolean },
): void {
  let job = jobs.get(portfolioId)
  if (!job) {
    job = { token: authToken, timer: null }
    jobs.set(portfolioId, job)
  }
  job.token = authToken
  abortActiveBackfill(portfolioId)
  if (opts.markCharting) {
    // Fire-and-forget: a charting bookkeeping failure must never break the
    // snapshot recalc.
    void markChartingDirty(db, portfolioId).catch(() => {})
  }
  if (job.timer) clearTimeout(job.timer)
  job.timer = setTimeout(() => {
    job.timer = null
    jobs.delete(portfolioId)
    const token = job.token
    // §76.3 — ADDITIVE, not `recalcPortfolioHistory`. This used to delete every
    // snapshot row and rebuild the series, 3s after the mutation route had
    // already priced the same positions through `refreshQuotes`. The two passes
    // ended in the same state, so the delete bought only the ability to drop rows
    // outside the recomputed window — a wipe-and-reimport, which has its own
    // endpoint (`POST /:id/recompute` with no `mode`). Coalescing (the grace
    // timer) and serialization (the shared runner) are unaffected: a burst of
    // transactions still collapses to ONE pass.
    void enqueueBackfill(portfolioId, (signal) =>
      recalcPortfolioSeries(db, portfolioId, token, new Date(), signal),
    )
  }, GRACE_MS)
}

/**
 * #314 — notify the virtual portfolios sharing positions with `portfolioId`.
 *
 * Depth 1 by construction: the cascade arms them directly (no further
 * cascade) — virtuals contain no virtuals, and an import touching eight real
 * portfolios coalesces into one grace window per virtual anyway.
 */
async function cascadeToVirtualPortfolios(db: DB, portfolioId: string, authToken: string): Promise<void> {
  try {
    const virtuals = await virtualPortfoliosSharingPositions(db, portfolioId)
    for (const v of virtuals) {
      armGraceJob(db, v, authToken, { markCharting: false })
    }
  } catch (err) {
    console.error(`[recalc-queue] virtual cascade for portfolio ${portfolioId} failed:`, err)
  }
}

/**
 * pfire-docs #312 — portfolio ids whose mutation-coalescing grace timer is
 * still pending. These are queued nowhere and active nowhere: the notify has
 * landed but the pass has not been enqueued yet, and the persisted
 * `portfolio_backfill_metadata` still reads `complete` for exactly this
 * window. The route (`GET /internal/recalc-status`) stitches this into the
 * runner snapshot so the admin panel can see the whole drain.
 */
export function gracePendingPortfolios(): string[] {
  return [...jobs.keys()]
}

/** Test-only: clear in-flight state so suites don't leak across cases. */
export function __resetRecalcQueueForTests(): void {
  for (const job of jobs.values()) {
    if (job.timer) clearTimeout(job.timer)
  }
  jobs.clear()
  __resetBackfillRunnerForTests()
}
