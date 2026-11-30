import { describe, expect, it } from "vitest"
import { Hono } from "hono"
import { createWatchlistRoutes } from "./watchlists.js"
import { createLabelRoutes } from "./labels.js"
import { makeHarness } from "./test-utils.js"
import type { components } from "../generated/api-types.js"

type Watchlist = components["schemas"]["Watchlist"]
type Label = components["schemas"]["Label"]

async function boot(userId = "user-1") {
  const h = await makeHarness(userId)
  const a = new Hono()
  a.route("/api/watchlists", createWatchlistRoutes(h.db))
  a.route("/api/labels", createLabelRoutes(h.db))
  return { ...h, app: a }
}

type Boot = Awaited<ReturnType<typeof boot>>

async function jsonReq(h: Boot, path: string, method: string, body?: unknown, headers?: Record<string, string>) {
  return h.app.request(path, {
    method,
    headers: { ...h.headers, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function createWatchlist(h: Boot, name = "Tech", description?: string) {
  const res = await jsonReq(h, "/api/watchlists", "POST", { name, description })
  expect(res.status).toBe(201)
  return (await res.json()) as Watchlist
}

async function createLabel(h: Boot, name: string): Promise<Label> {
  const res = await jsonReq(h, "/api/labels", "POST", { name })
  expect(res.status).toBe(201)
  return (await res.json()) as Label
}

describe("#139 — watchlist routes", () => {
  it("create → add → duplicate add is idempotent → label replace → rename → delete cascades items", async () => {
    const h = await boot()
    const wl = await createWatchlist(h, "Tech")

    // add
    const addRes = await jsonReq(h, `/api/watchlists/${wl.id}/items`, "POST", {
      symbol: "sap.us",
      name: "SAP SE",
      assetType: "STOCK",
    })
    expect(addRes.status).toBe(201)
    const afterAdd = (await addRes.json()) as Watchlist
    expect(afterAdd.items!).toHaveLength(1)
    expect(afterAdd.items![0].symbol).toBe("SAP")
    expect(afterAdd.items![0].name).toBe("SAP SE")
    const itemId = afterAdd.items![0].id

    // duplicate add is idempotent — same item, still one
    const dupRes = await jsonReq(h, `/api/watchlists/${wl.id}/items`, "POST", { symbol: "SAP" })
    expect(dupRes.status).toBe(201)
    const afterDup = (await dupRes.json()) as Watchlist
    expect(afterDup.items).toHaveLength(1)
    expect(afterDup.items![0].id).toBe(itemId)

    // label replace
    const label = await createLabel(h, "EU")
    const labelRes = await jsonReq(
      h,
      `/api/watchlists/${wl.id}/items/SAP/labels`,
      "PUT",
      { labelIds: [label.id] },
    )
    expect(labelRes.status).toBe(200)
    const afterLabel = (await labelRes.json()) as Watchlist
    expect(afterLabel.items![0].labels.map((l) => l.id)).toEqual([label.id])

    // rename
    const renameRes = await jsonReq(h, `/api/watchlists/${wl.id}`, "PATCH", { name: "Europe" })
    expect(renameRes.status).toBe(200)
    const renamed = (await renameRes.json()) as Watchlist
    expect(renamed.name).toBe("Europe")

    // delete cascades items
    const delRes = await jsonReq(h, `/api/watchlists/${wl.id}`, "DELETE")
    expect(delRes.status).toBe(204)
    const afterDelete = await jsonReq(h, `/api/watchlists/${wl.id}`, "GET")
    expect(afterDelete.status).toBe(404)
  })

  it("user B cannot read or mutate user A's watchlist (404)", async () => {
    const a = await boot("user-a")
    const b = await boot("user-b")
    const wl = await createWatchlist(a, "Private")

    expect((await jsonReq(b, `/api/watchlists/${wl.id}`, "GET")).status).toBe(404)
    expect(
      (await jsonReq(b, `/api/watchlists/${wl.id}/items`, "POST", { symbol: "AAPL" })).status,
    ).toBe(404)
    expect((await jsonReq(b, `/api/watchlists/${wl.id}`, "PATCH", { name: "X" })).status).toBe(404)
    expect((await jsonReq(b, `/api/watchlists/${wl.id}`, "DELETE")).status).toBe(404)
  })

  it("stores SAP.US as SAP (canonical symbol)", async () => {
    const h = await boot()
    const wl = await createWatchlist(h)
    const res = await jsonReq(h, `/api/watchlists/${wl.id}/items`, "POST", { symbol: "SAP.US" })
    expect(res.status).toBe(201)
    const body = (await res.json()) as Watchlist
    expect(body.items![0].symbol).toBe("SAP")
  })

  it("deleting a label removes its watchlist join rows (filter-visible labels drop)", async () => {
    const h = await boot()
    const wl = await createWatchlist(h)
    await jsonReq(h, `/api/watchlists/${wl.id}/items`, "POST", { symbol: "AAPL" })
    const label = await createLabel(h, "Tech")
    await jsonReq(h, `/api/watchlists/${wl.id}/items/AAPL/labels`, "PUT", { labelIds: [label.id] })

    // delete the label
    const delLabel = await jsonReq(h, `/api/labels/${label.id}`, "DELETE")
    expect(delLabel.status).toBe(204)

    const after = (await (await jsonReq(h, `/api/watchlists/${wl.id}`, "GET")).json()) as Watchlist
    expect(after.items![0].labels).toEqual([])
  })

  it("rejects a label not owned by the caller (404)", async () => {
    const a = await boot("user-a")
    const b = await boot("user-b")
    const wl = await createWatchlist(a)
    await jsonReq(a, `/api/watchlists/${wl.id}/items`, "POST", { symbol: "AAPL" })
    const foreignLabel = await createLabel(b, "Foreign")

    const res = await jsonReq(a, `/api/watchlists/${wl.id}/items/AAPL/labels`, "PUT", {
      labelIds: [foreignLabel.id],
    })
    expect(res.status).toBe(404)
  })
})