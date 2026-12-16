/**
 * Global backfill runner (fix for the 2026-09-19 pfire-postgres CPU
 * saturation incident, plan §24.9 follow-up).
 *
 * Serializes the heavy value-snapshot recompute passes across ALL
 * portfolios: analytics-triggered backfills (runBackfill) and post-mutation
 * recalcs (recalc-queue) each fan out to every symbol's price bars, so
 * running them in parallel (a full import touches 10+ portfolios at once)
 * hammered `instruments.price_bars_all` until the node pegged at 100% CPU.
 *
 * One pass at a time, FIFO. A pass interrupted by a newer notify for the
 * same portfolio is re-queued at the front after the grace period so
 * trailing mutations settle first; MAX_AUTO_RESTARTS caps the loop — the
 * next notify's grace timer then supplies the fresh pass.
 *
 * Single-pod module (same assumption as recalc-queue): wallets runs with
 * replicas=1 in the cluster.
 */

export const MAX_RESTART_DELAY_MS = 60_000

export function boundedRestartDelayMs(value: string | undefined): number {
  switch (value) {
    case "0": return 0
    case "1000": return 1000
    case "3000": return 3000
    case "5000": return 5000
    case "10000": return 10000
    case "60000": return MAX_RESTART_DELAY_MS
    default: return 3000
  }
}

const RESTART_DELAY_MS = boundedRestartDelayMs(process.env.RECALC_GRACE_MS)
const MAX_AUTO_RESTARTS = 10

interface RunnerTask {
  portfolioId: string
  run: (signal: AbortSignal) => Promise<void>
  restarts: number
  /**
   * When this portfolio's pending slot first appeared. Stable across a
   * replace (latest state wins, one slot per portfolio) and across an
   * abort/requeue: it is the "waiting since" the snapshot reports (pfire-docs
   * #312), not the time the current run fn was installed.
   */
  enqueuedAt: Date
  /** Resolves when this enqueue's slot is finally consumed (or superseded). */
  done?: () => void
}

const queued: RunnerTask[] = []
let active: { task: RunnerTask; controller: AbortController; startedAt: Date } | null = null
let pumping = false

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Enqueue a recompute pass for a portfolio. At most one slot per portfolio:
 * re-enqueueing replaces the pending run (latest state wins), which also caps
 * the queue at one entry per portfolio.
 *
 * §72.12 — a request arriving while a pass for the SAME portfolio is ACTIVE is
 * queued behind it, rather than dropped. It used to take this branch:
 *
 *   if (active && active.task.portfolioId === portfolioId) {
 *     active.task.run = run   // reassigns a property nobody reads any more
 *     done()                  // ...and tells the caller it was handled
 *     return donePromise
 *   }
 *
 * `pump()` had already called `task.run(signal)` and was awaiting it, so the
 * reassignment changed nothing: the new work never ran. `done()` resolved all
 * the same, and the HTTP route answered `{ backfillStatus: "pending" }` — so a
 * transaction edit landing mid-rebuild was reported as accepted and silently
 * dropped, and the rebuilt series never reflected it. Worse than a slow queue:
 * the caller had no way to find out. Queueing is what "one pass at a time"
 * was always supposed to mean.
 *
 * Returns a promise that resolves once the enqueued slot has been consumed.
 */
export function enqueueBackfill(
  portfolioId: string,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  let done: () => void = () => {}
  const donePromise = new Promise<void>((resolve) => {
    done = resolve
  })

  const existing = queued.find((t) => t.portfolioId === portfolioId)
  if (existing) {
    existing.run = run
    existing.done?.()
    existing.done = done
  } else {
    queued.push({ portfolioId, run, restarts: 0, enqueuedAt: new Date(), done })
  }
  void pump()
  return donePromise
}

/** Abort the ACTIVE pass for a portfolio (no-op unless it is running). */
export function abortActiveBackfill(portfolioId: string): void {
  if (active && active.task.portfolioId === portfolioId) {
    active.task.restarts++
    active.controller.abort()
  }
}

/**
 * pfire-docs #312 — read-only snapshot of the runner's in-memory state, for
 * `GET /internal/recalc-status`. The queue/active state above is the ONLY
 * truth for "queued"/"running": the persisted `portfolio_backfill_metadata`
 * row is written at pass START, so during the grace/queue window the DB still
 * says `complete`. Wallets runs replicas=1 (same assumption as this module's
 * serialization), so an in-process read is safe; the state itself stays
 * private — this snapshot is its only reader.
 *
 * `gracePending` portfolios live in recalc-queue, not here (its timers have
 * not fired, so nothing is queued yet); the route stitches the two together.
 */
export function recalcQueueSnapshot(): {
  active: { portfolioId: string; startedAt: string } | null
  queued: Array<{ portfolioId: string; enqueuedAt: string }>
} {
  return {
    active: active
      ? { portfolioId: active.task.portfolioId, startedAt: active.startedAt.toISOString() }
      : null,
    queued: queued.map((t) => ({
      portfolioId: t.portfolioId,
      enqueuedAt: t.enqueuedAt.toISOString(),
    })),
  }
}

function finishTask(task: RunnerTask): void {
  task.done?.()
  task.done = undefined
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    for (;;) {
      const task = queued.shift()
      if (!task) break
      const controller = new AbortController()
      active = { task, controller, startedAt: new Date() }
      try {
        await task.run(controller.signal)
      } catch (err) {
        // Defensive: run fns swallow their own errors (status='failed'). A
        // throw here must not wedge the queue — drop the pass and move on.
        // (2026-09-25: observed a recompute pass that vanished with no log —
        // never log-less again: §63.1)
        console.error(
          `[backfill-runner] pass for portfolio ${task.portfolioId} threw outside the run fn:`,
          err,
        )
      } finally {
        active = null
      }

      if (!controller.signal.aborted) {
        task.restarts = 0
        finishTask(task)
        continue
      }

      // Interrupted by a newer pass for the same portfolio. Re-run at the
      // front after the grace period — unless the livelock valve is hit, in
      // which case the next notify's grace timer supplies the fresh pass.
      if (task.restarts >= MAX_AUTO_RESTARTS) {
        task.restarts = 0
        finishTask(task)
        continue
      }
      await sleep(RESTART_DELAY_MS)
      if (!queued.some((t) => t.portfolioId === task.portfolioId)) {
        queued.unshift(task)
      } else {
        finishTask(task)
      }
    }
  } finally {
    pumping = false
  }
}

/** Test-only: clear queue/active so suites don't leak across cases. */
/**
 * Test-only: is any pass queued or running?
 *
 * The §72.7 hazard is the ENQUEUE, not any particular call site: a GET that
 * replaces a queued pass's run function downgrades a full recalc (which prices)
 * to a backfill (which does not). Asserting "we stopped calling runBackfill" does
 * not hold that property — a future GET could enqueue by another route and pass
 * such a test. This answers the question that actually matters.
 */
export function __backfillRunnerEnqueuedForTests(): boolean {
  return active !== null || queued.length > 0
}

export function __resetBackfillRunnerForTests(): void {
  active?.controller.abort()
  if (active) {
    finishTask(active.task)
    active = null
  }
  for (const t of queued) finishTask(t)
  queued.length = 0
  // `pump` may still be parked on a run fn that never settles (a test that
  // stubs a fetch to hang, e.g. #77). Clearing active/queued without this
  // leaves `pumping` true forever, so every later enqueue is a silent no-op and
  // the next test times out. The parked pump never resumes, so a fresh pump is
  // safe to start.
  pumping = false
}
