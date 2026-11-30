import { and, asc, eq, inArray } from "drizzle-orm"
import type { DB } from "../db/index.js"
import {
  labels,
  watchlists,
  watchlistItems,
  watchlistItemLabels,
} from "../db/schema.js"
import { serializeLabel } from "./labels.js"
import type { components } from "../generated/api-types.js"

type Watchlist = components["schemas"]["Watchlist"]
type WatchlistItem = components["schemas"]["WatchlistItem"]

type WatchlistRow = typeof watchlists.$inferSelect
type WatchlistItemRow = typeof watchlistItems.$inferSelect

/**
 * Canonicalise a symbol per docs/proposals/symbol-canonicalisation.md (D1/D2):
 * trim, upper-case, strip a trailing `.US`. The server does not validate
 * against a universe — entry is search-driven in the SPA.
 */
export function normalizeSymbol(raw: string): string {
  const trimmed = raw.trim().toUpperCase()
  return trimmed.endsWith(".US") ? trimmed.slice(0, -".US".length) : trimmed
}

function serializeItem(row: WatchlistItemRow, itemLabels: WatchlistItem["labels"]): WatchlistItem {
  return {
    id: row.id,
    symbol: row.symbol,
    name: row.name ?? null,
    assetType: row.assetType ?? null,
    addedAt: row.addedAt.toISOString(),
    labels: itemLabels,
  }
}

/** Load a watchlist with its items and each item's labels, scoped to the owner. */
export async function getWatchlist(
  db: DB,
  id: string,
  userId: string,
): Promise<Watchlist | null> {
  const [wl] = await db
    .select()
    .from(watchlists)
    .where(and(eq(watchlists.id, id), eq(watchlists.userId, userId)))
  if (!wl) return null

  const items = await db
    .select()
    .from(watchlistItems)
    .where(eq(watchlistItems.watchlistId, id))
    .orderBy(asc(watchlistItems.addedAt))

  const joinRows = items.length
    ? await db
        .select({ entityId: watchlistItemLabels.itemId, labelId: watchlistItemLabels.labelId })
        .from(watchlistItemLabels)
        .where(inArray(watchlistItemLabels.itemId, items.map((i) => i.id)))
    : []

  const labelIds = [...new Set(joinRows.map((j) => j.labelId))]
  const labelRows = labelIds.length
    ? await db.select().from(labels).where(inArray(labels.id, labelIds))
    : []
  const labelById = new Map(labelRows.map((l) => [l.id, serializeLabel(l)]))

  const labelsByItem = new Map<string, WatchlistItem["labels"]>()
  for (const j of joinRows) {
    const label = labelById.get(j.labelId)
    if (!label) continue
    if (!labelsByItem.has(j.entityId)) labelsByItem.set(j.entityId, [])
    labelsByItem.get(j.entityId)!.push(label)
  }
  for (const list of labelsByItem.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name))
  }

  return {
    id: wl.id,
    name: wl.name,
    description: wl.description ?? null,
    createdAt: wl.createdAt.toISOString(),
    updatedAt: wl.updatedAt.toISOString(),
    items: items.map((i) => serializeItem(i, labelsByItem.get(i.id) ?? [])),
  }
}

export async function listWatchlists(db: DB, userId: string): Promise<Watchlist[]> {
  const rows = await db
    .select()
    .from(watchlists)
    .where(eq(watchlists.userId, userId))
    .orderBy(asc(watchlists.name))
  const out: Watchlist[] = []
  for (const row of rows) {
    const full = await getWatchlist(db, row.id, userId)
    if (full) out.push(full)
  }
  return out
}

export async function createWatchlist(
  db: DB,
  userId: string,
  input: { name: string; description?: string | null },
): Promise<WatchlistRow> {
  const [created] = await db
    .insert(watchlists)
    .values({ userId, name: input.name, description: input.description ?? null })
    .returning()
  return created
}

export async function updateWatchlist(
  db: DB,
  id: string,
  userId: string,
  patch: { name?: string; description?: string | null },
): Promise<WatchlistRow | null> {
  const set: Record<string, unknown> = { updatedAt: new Date() }
  if (patch.name !== undefined) set.name = patch.name
  if (patch.description !== undefined) set.description = patch.description
  const [updated] = await db
    .update(watchlists)
    .set(set)
    .where(and(eq(watchlists.id, id), eq(watchlists.userId, userId)))
    .returning()
  return updated ?? null
}

export async function deleteWatchlist(db: DB, id: string, userId: string): Promise<boolean> {
  const rows = await db
    .delete(watchlists)
    .where(and(eq(watchlists.id, id), eq(watchlists.userId, userId)))
    .returning({ id: watchlists.id })
  return rows.length > 0
}

/**
 * Add an item to a watchlist. Idempotent: if the canonical symbol is already
 * present the existing item is returned unchanged (no error).
 */
export async function addItem(
  db: DB,
  watchlistId: string,
  input: { symbol: string; name?: string | null; assetType?: string | null },
): Promise<WatchlistItemRow> {
  const symbol = normalizeSymbol(input.symbol)
  const [existing] = await db
    .select()
    .from(watchlistItems)
    .where(and(eq(watchlistItems.watchlistId, watchlistId), eq(watchlistItems.symbol, symbol)))
  if (existing) return existing

  const [inserted] = await db
    .insert(watchlistItems)
    .values({
      watchlistId,
      symbol,
      name: input.name ?? null,
      assetType: input.assetType ?? null,
    })
    .returning()
  return inserted
}

export async function removeItem(db: DB, watchlistId: string, symbol: string): Promise<boolean> {
  const canonical = normalizeSymbol(symbol)
  const rows = await db
    .delete(watchlistItems)
    .where(
      and(eq(watchlistItems.watchlistId, watchlistId), eq(watchlistItems.symbol, canonical)),
    )
    .returning({ id: watchlistItems.id })
  return rows.length > 0
}

/**
 * Replace-all label write for a watchlist item (D67/D68): clear the item's join
 * rows and insert the full new set in one transaction.
 */
export async function replaceItemLabels(
  db: DB,
  itemId: string,
  labelIds: string[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(watchlistItemLabels).where(eq(watchlistItemLabels.itemId, itemId))
    if (labelIds.length > 0) {
      await tx
        .insert(watchlistItemLabels)
        .values(labelIds.map((labelId) => ({ itemId, labelId })))
    }
  })
}