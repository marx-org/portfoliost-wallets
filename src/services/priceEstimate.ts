/**
 * Price estimate for a held position that has no price series at all (#164).
 *
 * Some instruments have no quote upstream (a permanent 404): the Polish corporate
 * bonds BST0922, INS0922, VOX0224, ... A held position with no price counted as 0 in
 * `value`, so buying one read as a loss and selling it as a recovery (IKE Marek's TWR
 * index fell to 13,6). The only prices that exist for them are the portfolio's own
 * trades, so the estimate is built from those: between two trade prices it moves in a
 * straight line by calendar day; after the last trade, while still held, it stays at
 * that price; with a single trade it is the cost.
 *
 * This is an estimate, not a quote. It is applied only to a symbol with no series at
 * all; a day missing inside a real series keeps the carry-forward of §72.31.
 */

export interface PriceAnchor {
  /** YYYY-MM-DD */
  date: string
  /** Price per unit in the portfolio's base currency. */
  price: number
  /** Units traded, used to weight trades on the same day. */
  quantity: number
}

const DAY_MS = 86_400_000

function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS
}

/** One anchor per date (quantity-weighted mean price), ascending. Rows without a usable price are dropped. */
export function normaliseAnchors(rows: PriceAnchor[]): PriceAnchor[] {
  const byDate = new Map<string, { amount: number; quantity: number }>()
  for (const r of rows) {
    if (!(r.price > 0) || !Number.isFinite(r.price)) continue
    const q = Math.abs(r.quantity) > 0 ? Math.abs(r.quantity) : 1
    const e = byDate.get(r.date) ?? { amount: 0, quantity: 0 }
    e.amount += r.price * q
    e.quantity += q
    byDate.set(r.date, e)
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, e]) => ({ date, price: e.amount / e.quantity, quantity: e.quantity }))
}

/** The estimated price on `day`, or `undefined` when there is no anchor to estimate from. */
export function estimatePrice(anchors: PriceAnchor[], day: string): number | undefined {
  if (anchors.length === 0) return undefined
  if (day <= anchors[0].date) return anchors[0].price
  const last = anchors[anchors.length - 1]
  if (day >= last.date) return last.price
  let i = 0
  while (i + 1 < anchors.length && anchors[i + 1].date <= day) i++
  const a = anchors[i]
  const b = anchors[i + 1]
  const span = dayNumber(b.date) - dayNumber(a.date)
  if (span <= 0) return a.price
  return a.price + ((b.price - a.price) * (dayNumber(day) - dayNumber(a.date))) / span
}
