import { and, eq, ne, or, sql } from "drizzle-orm"
import { portfolioTransactions, portfolios, positionLabels, positionPortfolios, positions } from "./schema.js"
import type { DB } from "./index.js"

/**
 * SQL predicate: the position belongs to the given portfolio through the
 * many-to-many `position_portfolios` membership (#115).
 *
 * Replaces the former `positions.portfolio_id` equality wherever a query
 * filtered positions by portfolio. It reads ownership from the relationship
 * table and is used as a WHERE predicate (rather than a join) so a query that
 * selects whole `positions` rows keeps returning a flat row shape.
 */
export function positionInPortfolio(portfolioId: string) {
  return sql`(
    exists (
      select 1 from ${positionPortfolios}
      where ${positionPortfolios.positionId} = ${positions.id}
        and ${positionPortfolios.portfolioId} = ${portfolioId}
    )
    or exists (
      select 1
      from ${portfolios} vp
      inner join ${positionLabels} vpl on vpl.label_id = vp.label_id
      where vp.id = ${portfolioId}
        and vp.is_virtual = true
        and vpl.position_id = ${positions.id}
    )
  )`
}

/** SQL predicate for transactions belonging to a casual or virtual portfolio. */
export function transactionInPortfolio(portfolioId: string) {
  return sql`(
    ${portfolioTransactions.portfolioId} = ${portfolioId}
    or exists (
      select 1
      from ${portfolios} vp
      inner join ${positionLabels} vpl on vpl.label_id = vp.label_id
      where vp.id = ${portfolioId}
        and vp.is_virtual = true
        and vpl.position_id = ${portfolioTransactions.positionId}
    )
  )`
}

/**
 * pfire-docs #314 — the VIRTUAL portfolios whose position set intersects the
 * given portfolio's, through either membership branch {@link positionInPortfolio}
 * recognises:
 *
 *  - `position_portfolios` rows shared with the given portfolio;
 *  - the label branch: a virtual portfolio over label L is affected when any
 *    position of the given portfolio carries L.
 *
 * Used by the recalc queue to cascade a real portfolio's mutation to the
 * consolidated views built on its positions — without this, a member change
 * leaves the virtuals' stored snapshots/current_value at whatever the daily
 * pass last wrote (prod evidence: the 2026-12-16 re-import drain recomputed
 * 10 real portfolios while the five V: rows kept their 12:04Z state).
 *
 * A real portfolio's positions are exactly its `position_portfolios` rows
 * (the label branch of `positionInPortfolio` only applies to virtual ids), so
 * both branches anchor on `position_portfolios(portfolio_id = portfolioId)`.
 */
export async function virtualPortfoliosSharingPositions(db: DB, portfolioId: string): Promise<string[]> {
  const rows = await db
    .select({ id: portfolios.id })
    .from(portfolios)
    .where(
      and(
        eq(portfolios.isVirtual, true),
        ne(portfolios.id, portfolioId),
        or(
          // Membership branch: a position_portfolios row shared with the given
          // portfolio. (`shared`/`mine` are SQL aliases — raw column refs.)
          sql`exists (
            select 1
            from ${positionPortfolios} shared
            where shared.portfolio_id = ${portfolios.id}
              and exists (
                select 1
                from ${positionPortfolios} mine
                where mine.position_id = shared.position_id
                  and mine.portfolio_id = ${portfolioId}
              )
          )`,
          // Label branch: the virtual's label is carried by any position of the
          // given portfolio.
          sql`exists (
            select 1
            from ${positionLabels} vpl
            join ${positionPortfolios} mine on mine.position_id = vpl.position_id
            where vpl.label_id = ${portfolios.labelId}
              and mine.portfolio_id = ${portfolioId}
          )`,
        ),
      ),
    )
  return rows.map((r) => r.id)
}
