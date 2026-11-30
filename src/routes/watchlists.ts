import { Hono } from "hono"
import { z } from "zod"
import { userIdentityMiddleware } from "../auth.js"
import { getDb, type DB } from "../db/index.js"
import { watchlistItems } from "../db/schema.js"
import { and, eq } from "drizzle-orm"
import { assertLabelsOwned } from "../services/labels.js"
import {
  addItem,
  createWatchlist,
  deleteWatchlist,
  getWatchlist,
  listWatchlists,
  normalizeSymbol,
  removeItem,
  replaceItemLabels,
  updateWatchlist,
} from "../services/watchlists.js"
import type { components } from "../generated/api-types.js"

type Watchlist = components["schemas"]["Watchlist"]

const WatchlistNameSchema = z.string().trim().min(1).max(80)

const CreateWatchlistSchema = z.object({
  name: WatchlistNameSchema,
  description: z.string().max(500).nullable().optional(),
})

const UpdateWatchlistSchema = z.object({
  name: WatchlistNameSchema.optional(),
  description: z.string().max(500).nullable().optional(),
})

const AddItemSchema = z.object({
  symbol: z.string().trim().min(1).max(40),
  name: z.string().max(200).nullable().optional(),
  assetType: z.string().max(40).nullable().optional(),
})

const SetLabelsSchema = z.object({
  labelIds: z.array(z.string().uuid()).max(100),
})

/**
 * D24: a watchlist owned by another user is 404, not 403. Returns the owned
 * watchlist id or null.
 */
async function ownedWatchlistId(db: DB, id: string, userId: string): Promise<string | null> {
  const wl = await getWatchlist(db, id, userId)
  return wl?.id ?? null
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { message?: string; cause?: { code?: string; message?: string } }
  if (e?.cause?.code === "23505") return true
  return /duplicate key/i.test(`${e?.message ?? ""} ${e?.cause?.message ?? ""}`)
}

export function createWatchlistRoutes(db?: DB) {
  const routes = new Hono()
  routes.use("*", userIdentityMiddleware)

  const getDbInstance = () => db ?? getDb()

  routes.get("/", async (c) => {
    const identity = c.get("userIdentity")
    const rows = await listWatchlists(getDbInstance(), identity.id)
    return c.json(rows satisfies Watchlist[])
  })

  routes.post("/", async (c) => {
    const parsed = CreateWatchlistSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) {
      return c.json({ error: "ValidationError", message: parsed.error.issues[0]?.message }, 422)
    }
    const identity = c.get("userIdentity")
    const database = getDbInstance()
    try {
      const created = await createWatchlist(database, identity.id, parsed.data)
      const full = await getWatchlist(database, created.id, identity.id)
      return c.json(full! satisfies Watchlist, 201)
    } catch (err) {
      if (isUniqueViolation(err)) {
        return c.json({ error: "Conflict", message: "A watchlist with that name already exists" }, 409)
      }
      throw err
    }
  })

  routes.get("/:id", async (c) => {
    const identity = c.get("userIdentity")
    const full = await getWatchlist(getDbInstance(), c.req.param("id"), identity.id)
    if (!full) return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
    return c.json(full! satisfies Watchlist)
  })

  routes.patch("/:id", async (c) => {
    const parsed = UpdateWatchlistSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) {
      return c.json({ error: "ValidationError", message: parsed.error.issues[0]?.message }, 422)
    }
    const identity = c.get("userIdentity")
    const database = getDbInstance()
    try {
      const updated = await updateWatchlist(database, c.req.param("id"), identity.id, parsed.data)
      if (!updated) return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
      const full = await getWatchlist(database, updated.id, identity.id)
      return c.json(full! satisfies Watchlist)
    } catch (err) {
      if (isUniqueViolation(err)) {
        return c.json({ error: "Conflict", message: "A watchlist with that name already exists" }, 409)
      }
      throw err
    }
  })

  routes.delete("/:id", async (c) => {
    const identity = c.get("userIdentity")
    const deleted = await deleteWatchlist(getDbInstance(), c.req.param("id"), identity.id)
    if (!deleted) return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
    return c.body(null, 204)
  })

  routes.post("/:id/items", async (c) => {
    const parsed = AddItemSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) {
      return c.json({ error: "ValidationError", message: parsed.error.issues[0]?.message }, 422)
    }
    const identity = c.get("userIdentity")
    const database = getDbInstance()
    if (!(await ownedWatchlistId(database, c.req.param("id"), identity.id))) {
      return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
    }
    await addItem(database, c.req.param("id"), parsed.data)
    const full = await getWatchlist(database, c.req.param("id"), identity.id)
    return c.json(full! satisfies Watchlist, 201)
  })

  routes.delete("/:id/items/:symbol", async (c) => {
    const identity = c.get("userIdentity")
    const database = getDbInstance()
    if (!(await ownedWatchlistId(database, c.req.param("id"), identity.id))) {
      return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
    }
    await removeItem(database, c.req.param("id"), c.req.param("symbol"))
    const full = await getWatchlist(database, c.req.param("id"), identity.id)
    return c.json(full! satisfies Watchlist)
  })

  routes.put("/:id/items/:symbol/labels", async (c) => {
    const parsed = SetLabelsSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) {
      return c.json({ error: "ValidationError", message: parsed.error.issues[0]?.message }, 422)
    }
    const identity = c.get("userIdentity")
    const database = getDbInstance()
    const watchlistId = c.req.param("id")
    if (!(await ownedWatchlistId(database, watchlistId, identity.id))) {
      return c.json({ error: "NotFound", message: "Watchlist not found" }, 404)
    }
    const [item] = await database
      .select({ id: watchlistItems.id })
      .from(watchlistItems)
      .where(
        and(
          eq(watchlistItems.watchlistId, watchlistId),
          eq(watchlistItems.symbol, normalizeSymbol(c.req.param("symbol"))),
        ),
      )
    if (!item) return c.json({ error: "NotFound", message: "Watchlist item not found" }, 404)

    if (!(await assertLabelsOwned(database, identity.id, parsed.data.labelIds))) {
      return c.json({ error: "NotFound", message: "One or more labels not found" }, 404)
    }

    await replaceItemLabels(database, item.id, parsed.data.labelIds)
    const full = await getWatchlist(database, watchlistId, identity.id)
    return c.json(full! satisfies Watchlist)
  })

  return routes
}