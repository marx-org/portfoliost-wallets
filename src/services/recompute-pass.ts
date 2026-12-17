/**
 * pfire-docs #313 — the recompute pass shared by the user-facing
 * `POST /portfolios/:id/recompute` and the internal `POST
 * /internal/recompute/:portfolioId` (admin-triggered, from the Recalculation
 * panel). Fire-and-forget: both routes answer `pending` the moment the pass is
 * queued, and `GET /internal/recalc-status` shows the drain.
 *
 * Two modes over one core (`computeSnapshotBatch`):
 *
 *  - `"full"` (default): FULL delete+rebuild (`forcePortfolioRecalc`) with the
 *    charting restatement chained BEHIND the snapshot pass — both fan out to
 *    the price provider, and the serialized runner is what keeps that to one
 *    pass at a time. Full mode restates every day at a fresh generation
 *    (manual fix after bad data); the chain restates charting facts through
 *    TODAY, not the backfill's default yesterday — portfoliost#136: stopping at
 *    yesterday dropped the today rows the scheduled pass had already published
 *    and the All-scope chart showed a ~328k one-day drop.
 *
 *  - `"upsert"`: the ADDITIVE pass with the pricing tail (`recalcPortfolioSeries`
 *    — the same one the mutation queue uses since §76.3 and `snapshots-sync`
 *    runs for the fleet), then `refreshChartingFacts` re-prices the published
 *    tail in place. It must be called INSIDE `enqueueBackfill` because it takes
 *    the abort signal and does not enqueue itself; nesting an enqueue behind the
 *    pass awaiting it would self-deadlock (the reason `refreshQuotesUnlocked`
 *    exists as a separate export).
 *
 * Virtual portfolios are label views and own no chart facts: the chain skips
 * them in both modes (the snapshots pass itself handles them —
 * `computeSnapshotBatch` has the virtualTradeFlows path).
 *
 * Lives in its own module because `charting/projection.ts` imports
 * `backfill.js` — putting this wiring in either of them would close a cycle.
 */
import type { DB } from "../db/index.js"
import { toDateStr } from "./cashLedger.js"
import { forcePortfolioRecalc, recalcPortfolioSeries } from "./backfill.js"
import { enqueueBackfill } from "./backfill-runner.js"
import { recomputeChartingForPortfolio, refreshChartingFacts } from "./charting/invalidation.js"

export type RecomputeMode = "full" | "upsert"

export function queueRecomputePass(
  db: DB,
  portfolioId: string,
  authToken: string,
  mode: RecomputeMode = "full",
  isVirtual: boolean,
): void {
  if (mode === "upsert") {
    void enqueueBackfill(portfolioId, (signal) =>
      recalcPortfolioSeries(db, portfolioId, authToken, new Date(), signal),
    )
      .then(() => (isVirtual ? undefined : refreshChartingFacts(db, portfolioId, authToken)))
      .catch(() => undefined)
    return
  }
  void forcePortfolioRecalc(db, portfolioId, authToken)
    .then(() =>
      isVirtual
        ? undefined
        : recomputeChartingForPortfolio(db, portfolioId, authToken, {
            now: new Date(),
            to: toDateStr(new Date()) ?? undefined,
          }),
    )
    .catch(() => undefined)
}
