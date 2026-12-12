import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import crypto from "node:crypto"
import { eq } from "drizzle-orm"
import { makeHarness, type Harness } from "../routes/test-utils.js"
import { portfolios, portfolioTransactions, portfolioCashTransactions } from "../db/schema.js"
import { mockInstrumentsFx, unmockInstrumentsFx } from "../test-fx-mock.js"
import { clearFxCache } from "./instruments-fx.js"
import { crossRate } from "@marx-org/contracts/fx"
import {
  tradeCashEffects,
  cashRowLegs,
  normalizeConversionLegs,
  cashBalances,
  cashBalanceSeries,
  dailyExternalFlows,
  externalCashInvested,
  ledgerCurrency,
  ledgerMode,
} from "./cashLedger.js"

beforeEach(() => mockInstrumentsFx({ table: { USD: 1.08, EUR: 1.08, PLN: 4.3 }, asOf: "2024-12-31" }))
afterEach(() => unmockInstrumentsFx())

let h: Harness
let userId = "user-1"
let portfolioId: string
let other = ""

async function seedPortfolio() {
  portfolioId = crypto.randomUUID()
  await h.db.insert(portfolios).values({ userId, id: portfolioId, name: "P", baseCurrency: "PLN" })
}

async function trade(row: {
  type: "BUY" | "SELL" | "DIVIDEND"
  totalAmount: string | number
  feesSettled?: string | number
  currency: string
  feeCurrency?: string
  exchangeRate?: string | number | null
  rateSource?: "automatic" | "manual"
  feeExchangeRate?: string | number | null
  feeRateSource?: "automatic" | "manual"
  executedAt: string
}) {
  await h.db.insert(portfolioTransactions).values({
    userId,
    portfolioId,
    type: row.type,
    instrumentSymbol: "AAPL",
    currency: row.currency,
    feeCurrency: row.feeCurrency,
    totalAmount: String(row.totalAmount),
    feesSettled: row.feesSettled != null ? String(row.feesSettled) : null,
    exchangeRate: row.exchangeRate != null ? String(row.exchangeRate) : null,
    rateSource: row.rateSource,
    feeExchangeRate: row.feeExchangeRate != null ? String(row.feeExchangeRate) : null,
    feeRateSource: row.feeRateSource,
    executedAt: new Date(row.executedAt),
  })
}

async function ext(row: {
  type: "DEPOSIT" | "WITHDRAWAL" | "TRANSFER" | "INTEREST" | "FEE" | "FX_CONVERSION"
  amount: string | number
  currency: string
  toCurrency?: string
  toAmount?: string | number
  transactionDate: string
  exchangeRate?: string | number | null
  rateSource?: "automatic" | "manual"
}) {
  await h.db.insert(portfolioCashTransactions).values({
    userId,
    portfolioId,
    type: row.type,
    amount: String(row.amount),
    currency: row.currency,
    toCurrency: row.toCurrency ?? null,
    toAmount: row.toAmount != null ? String(row.toAmount) : null,
    transactionDate: row.transactionDate,
    exchangeRate: row.exchangeRate != null ? String(row.exchangeRate) : null,
    rateSource: row.rateSource,
  })
}

describe("tradeCashEffects (pure)", () => {
  it("BUY debits both the principal and the fee (a fee is a cost)", () => {
    const m = tradeCashEffects({ type: "BUY", totalAmount: 1000, feesSettled: 10, currency: "USD" })
    // principal −1000 + fee −10, same ccy → net −1010
    expect(m.get("USD")).toBeCloseTo(-1010)
    expect(m.size).toBe(1)
  })

  it("BUY with a fee in a different currency keeps both legs", () => {
    const m = tradeCashEffects({ type: "BUY", totalAmount: 1000, feesSettled: 10, currency: "USD", feeCurrency: "EUR" })
    expect(m.get("USD")).toBeCloseTo(-1000)
    expect(m.get("EUR")).toBeCloseTo(-10)
  })

  it("SELL credits the principal and debits the fee leg", () => {
    const m = tradeCashEffects({ type: "SELL", totalAmount: 1200, feesSettled: 5, currency: "USD" })
    expect(m.get("USD")).toBeCloseTo(1195)
  })

  it("DIVIDEND credits net (totalAmount is net of tax, §49) and debits the fee", () => {
    const m = tradeCashEffects({ type: "DIVIDEND", totalAmount: 225.48, feesSettled: 0, currency: "EUR" })
    expect(m.get("EUR")).toBeCloseTo(225.48)
  })

  it("empty notional + fee → empty map", () => {
    expect(tradeCashEffects({ type: "BUY", totalAmount: 0, feesSettled: 0, currency: "USD" }).size).toBe(0)
  })
})

describe("cashRowLegs (pure)", () => {
  it("a deposit, an interest credit and a charge are each one leg", () => {
    expect(cashRowLegs({ type: "DEPOSIT", amount: 500, currency: "USD" })).toEqual(new Map([["USD", 500]]))
    expect(cashRowLegs({ type: "INTEREST", amount: -0.26, currency: "USD" })).toEqual(new Map([["USD", -0.26]]))
    expect(cashRowLegs({ type: "FEE", amount: -1.25, currency: "USD" })).toEqual(new Map([["USD", -1.25]]))
  })

  it("a conversion is two legs, in two currencies", () => {
    const m = cashRowLegs({ type: "FX_CONVERSION", amount: -1000, currency: "EUR", toCurrency: "USD", toAmount: 1150.4 })
    expect(m.get("EUR")).toBe(-1000)
    expect(m.get("USD")).toBe(1150.4)
    expect(m.size).toBe(2)
  })

  it("a conversion with no second leg is a correction: the amount is the whole effect", () => {
    expect(cashRowLegs({ type: "FX_CONVERSION", amount: -60.515636, currency: "USD" })).toEqual(new Map([["USD", -60.515636]]))
  })

  it("a same-currency conversion nets both legs into one balance", () => {
    // IBKR's "Net Amount in Base from Forex Trade": the account never held the
    // foreign currency, so the broker's own conversion residual is a correction
    // of the one balance it does hold.
    const m = cashRowLegs({
      type: "FX_CONVERSION", amount: -1093.53, currency: "USD", toCurrency: "USD", toAmount: 1094.44,
    })
    expect(m.size).toBe(1)
    expect(m.get("USD")).toBeCloseTo(0.91, 8)
  })

  it("a zero leg does not invent a currency", () => {
    expect(cashRowLegs({ type: "FX_CONVERSION", amount: 0, currency: "USD", toCurrency: "PLN", toAmount: 0 }).size).toBe(0)
  })
})

describe("normalizeConversionLegs (pure)", () => {
  it("a real exchange keeps two legs", () => {
    expect(normalizeConversionLegs({ currency: "eur", amount: -1000, toCurrency: "usd", toAmount: 1150.4 }))
      .toEqual({ currency: "EUR", amount: -1000, toCurrency: "USD", toAmount: 1150.4 })
  })

  it("same-currency legs collapse into one signed amount", () => {
    const n = normalizeConversionLegs({ currency: "USD", amount: -1093.53, toCurrency: "USD", toAmount: 1094.44 })
    expect(n?.currency).toBe("USD")
    expect(n?.toAmount).toBeNull()
    expect(n?.amount).toBeCloseTo(0.91, 8)
  })

  it("nothing handed over means the credit belongs to the currency that receives it", () => {
    expect(normalizeConversionLegs({ currency: "USD", amount: 0, toCurrency: "EUR", toAmount: 5 }))
      .toEqual({ currency: "EUR", amount: 5, toCurrency: null, toAmount: null })
  })

  it("legs that cancel out are not a row at all", () => {
    expect(normalizeConversionLegs({ currency: "USD", amount: 0, toAmount: 0 })).toBeNull()
    expect(normalizeConversionLegs({ currency: "USD", amount: -5, toCurrency: "USD", toAmount: 5 })).toBeNull()
  })
})

describe("#64: INTEREST, FEE and FX_CONVERSION in the replay", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
  })

  it("a conversion moves both currencies in a multi-currency ledger", async () => {
    await ext({ type: "INTEREST", amount: 25, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "FEE", amount: -5, currency: "EUR", transactionDate: "2024-01-02" })
    await ext({ type: "FX_CONVERSION", amount: -1000, currency: "EUR", toCurrency: "USD", toAmount: 1150.4, transactionDate: "2024-01-03" })

    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.get("USD")).toBeCloseTo(25 + 1150.4, 8)
    expect(b.get("EUR")).toBeCloseTo(-5 - 1000, 8)
  })

  it("a correction lands on the one balance it names", async () => {
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "FX_CONVERSION", amount: -60.515636, currency: "USD", transactionDate: "2024-01-02" })

    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.get("USD")).toBeCloseTo(39.484364, 6)
  })

  it("both legs of a conversion reach the settlement currency at the event date", async () => {
    // EUR/USD = 1.1504, so 1 000 EUR handed over buys 1 151 USD: the row nets
    // 0.6 USD, which is the point of booking a conversion at all.
    mockInstrumentsFx({ table: { USD: 1.1504, EUR: 1, PLN: 4.6 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true, cashCurrency: "USD" }).where(eq(portfolios.id, portfolioId))
    await ext({ type: "FX_CONVERSION", amount: -1000, currency: "EUR", toCurrency: "USD", toAmount: 1151, transactionDate: "2024-01-03" })

    const b = await cashBalances(h.db, null, portfolioId)
    expect([...b.keys()]).toEqual(["USD"])
    expect(b.get("USD")).toBeCloseTo(-1000 * 1.1504 + 1151, 6)
  })

  it("the row's manual rate applies to its own currency only, not the leg received", async () => {
    // The sheet stores one rate: EUR -> PLN, 4.6. Applying it to the USD leg too
    // would value 1 150.40 USD at 4.6 PLN, inventing 691.84 PLN out of a row that
    // nets 1.6 PLN.
    mockInstrumentsFx({ table: { USD: 1.15, EUR: 1, PLN: 4.6 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await ext({
      type: "FX_CONVERSION", amount: -1000, currency: "EUR", toCurrency: "USD", toAmount: 1150.4,
      transactionDate: "2024-01-03", exchangeRate: 4.6, rateSource: "manual",
    })

    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.get("PLN")).toBeCloseTo(-1000 * 4.6 + 1150.4 * (4.6 / 1.15), 6)
  })

  it("the daily series carries a conversion through every day of the window", async () => {
    await ext({ type: "FX_CONVERSION", amount: -1000, currency: "EUR", toCurrency: "USD", toAmount: 1150.4, transactionDate: "2024-01-03" })
    const s = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-05", "PLN")
    expect(s.get("2024-01-02")).toBe(0)
    // EUR is the implicit 1 in the mock table, so EUR→PLN is 4.3 and USD→PLN is 4.3/1.08.
    const total = -1000 * 4.3 + 1150.4 * (4.3 / 1.08)
    expect(s.get("2024-01-03")).toBeCloseTo(total, 4)
    expect(s.get("2024-01-05")).toBeCloseTo(total, 4)
  })

  it("adding interest, a fee and a conversion leaves the capital basis untouched", async () => {
    await ext({ type: "DEPOSIT", amount: 1000, currency: "USD", transactionDate: "2024-01-01" })
    const before = await externalCashInvested(h.db, null, portfolioId, "PLN")

    await ext({ type: "INTEREST", amount: 29.248076, currency: "USD", transactionDate: "2024-02-01" })
    await ext({ type: "FEE", amount: -6.831295, currency: "USD", transactionDate: "2024-02-02" })
    await ext({ type: "FX_CONVERSION", amount: -14.908623, currency: "USD", transactionDate: "2024-02-03" })

    expect(await externalCashInvested(h.db, null, portfolioId, "PLN")).toBeCloseTo(before, 8)

    // …but the balance they belong to did move.
    const balances = await cashBalances(h.db, null, portfolioId)
    expect(balances.get("USD")).toBeCloseTo(1000 + 29.248076 - 6.831295 - 14.908623, 6)
  })

  it("§29 shares one FX lookup per from>to@day across calls", async () => {
    // Two rows, same pair and date: a call-local cache already collapses them
    // to one lookup. The defect was across calls — every portfolio replayed the
    // same dated pair again — so the shared cache must collapse those too.
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[] } }

    // The process-wide cache in resolvedFxRate would hide the request-local
    // layer under test, so it is emptied before each call here.
    const shared = new Map<string, number>()
    fetchMock.mock.calls.length = 0
    clearFxCache()
    await externalCashInvested(h.db, null, portfolioId, "PLN", undefined, shared)
    clearFxCache()
    await externalCashInvested(h.db, null, portfolioId, "PLN", undefined, shared)
    const withShared = fetchMock.mock.calls.length

    fetchMock.mock.calls.length = 0
    clearFxCache()
    await externalCashInvested(h.db, null, portfolioId, "PLN")
    clearFxCache()
    await externalCashInvested(h.db, null, portfolioId, "PLN")
    const withoutShared = fetchMock.mock.calls.length

    expect(withShared).toBe(1)
    expect(withoutShared).toBe(2)
    expect(shared.size).toBe(1)
  })

  it("single-flight: concurrent replays of one portfolio share the work and get independent Maps", async () => {
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[] } }

    // Each caller brings its own empty request-local cache, as two HTTP requests
    // would. The process-wide FX cache already shares the rate fetches, so the
    // thing single-flight must prove is that the ledger rows are read once.
    const selects = vi.spyOn(h.db, "select")
    const [a, b] = await Promise.all([
      cashBalances(h.db, null, portfolioId, undefined, new Map()),
      cashBalances(h.db, null, portfolioId, undefined, new Map()),
    ])
    const balanceSelects = selects.mock.calls.length
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
    a.set("USD", 999)
    expect(b.get("USD")).toBe(100)

    selects.mockClear()
    await cashBalances(h.db, null, portfolioId, undefined, new Map())
    expect(balanceSelects).toBe(selects.mock.calls.length) // two concurrent = the cost of one

    selects.mockClear()
    const [x, y] = await Promise.all([
      externalCashInvested(h.db, null, portfolioId, "PLN", undefined, new Map()),
      externalCashInvested(h.db, null, portfolioId, "PLN", undefined, new Map()),
    ])
    const extSelects = selects.mock.calls.length
    expect(x).toBe(y)
    selects.mockClear()
    await externalCashInvested(h.db, null, portfolioId, "PLN", undefined, new Map())
    expect(extSelects).toBe(selects.mock.calls.length)
    selects.mockRestore()
  })

  it("single-flight: nothing is served after the replay settled — a new row shows up on the next call", async () => {
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    expect((await cashBalances(h.db, null, portfolioId)).get("USD")).toBe(100)
    const first = await externalCashInvested(h.db, null, portfolioId, "PLN")

    await ext({ type: "DEPOSIT", amount: 50, currency: "USD", transactionDate: "2024-01-02" })
    expect((await cashBalances(h.db, null, portfolioId)).get("USD")).toBe(150)
    expect(await externalCashInvested(h.db, null, portfolioId, "PLN")).toBeGreaterThan(first)
  })

  it("single-flight: a failing replay reaches every waiter and is not kept", async () => {
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"))
    vi.stubGlobal("fetch", fetchMock)
    clearFxCache()
    const strict = { strict: true }
    const results = await Promise.allSettled([
      externalCashInvested(h.db, null, portfolioId, "PLN", strict, new Map()),
      externalCashInvested(h.db, null, portfolioId, "PLN", strict, new Map()),
    ])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])

    mockInstrumentsFx({ table: { USD: 1.08, PLN: 4.3 }, asOf: "2024-01-01" })
    clearFxCache()
    await expect(externalCashInvested(h.db, null, portfolioId, "PLN", strict)).resolves.toBeGreaterThan(0)
  })
})

describe("cashBalances", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
  })

  it("replays trade + external effects per currency", async () => {
    await trade({ type: "BUY", totalAmount: 1000, feesSettled: 10, currency: "USD", executedAt: "2024-01-15T10:00:00.000Z" })
    await trade({ type: "SELL", totalAmount: 480, feesSettled: 4, currency: "USD", executedAt: "2024-02-15T10:00:00.000Z" })
    await ext({ type: "DEPOSIT", amount: 500, currency: "USD", transactionDate: "2024-01-01" })

    const b = await cashBalances(h.db, null, portfolioId)
    // BUY −1010 + SELL +476 + DEPOSIT +500 = −34
    expect(b.get("USD")).toBeCloseTo(-34)
  })

  it("reinvested dividend followed by a buy leaves no cash balance", async () => {
    await trade({ type: "DIVIDEND", totalAmount: 225.48, currency: "EUR", executedAt: "2024-01-15T10:00:00.000Z" })
    await trade({ type: "BUY", totalAmount: 225.48, currency: "EUR", executedAt: "2024-01-15T10:01:00.000Z" })

    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.get("EUR")).toBeCloseTo(0, 8)
  })

  it("isolate: no rows → empty map", async () => {
    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.size).toBe(0)
  })

  it("asOf cuts off later rows", async () => {
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "DEPOSIT", amount: 200, currency: "USD", transactionDate: "2024-06-01" })

    const b = await cashBalances(h.db, null, portfolioId, "2024-03-31")
    expect(b.get("USD")).toBeCloseTo(100)
  })

  it("cash-base-only replay converts every leg at event-date FX and returns only base cash", async () => {
    const tablesByDate = {
      "2024-01-01": { USD: 1.25, PLN: 5 },
      "2024-01-02": { USD: 1.2, PLN: 5.4 },
      "2024-01-03": { USD: 0.9, PLN: 5.4 },
    }
    mockInstrumentsFx({ table: tablesByDate["2024-01-03"], tablesByDate })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "BUY",
      totalAmount: 100,
      feesSettled: 5,
      currency: "USD",
      feeCurrency: "EUR",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    await ext({ type: "DEPOSIT", amount: 50, currency: "USD", transactionDate: "2024-01-02" })

    const current = await cashBalances(h.db, null, portfolioId)
    expect([...current.keys()]).toEqual(["PLN"])
    expect(current.get("PLN")).toBeCloseTo(-200, 8)
    expect((await cashBalances(h.db, null, portfolioId, "2024-01-01")).get("PLN")).toBe(-425)
    expect((await cashBalances(h.db, null, portfolioId, "2024-01-02")).get("PLN")).toBeCloseTo(-200, 8)

    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-03", "PLN")
    expect(history.get("2024-01-01")).toBe(-425) // −100 USD × 4 − 5 EUR × 5
    expect(history.get("2024-01-02")).toBeCloseTo(-200, 8) // +50 USD × 4.5
    expect(history.get("2024-01-03")).toBeCloseTo(-200, 8) // no revaluation at the later 6:1 rate
    expect(history.get("2024-01-03")).toBeCloseTo(current.get("PLN")!, 8)

    // Replay is read-only: no synthetic FX conversion cash or trade rows.
    const cashRows = await h.db.select().from(portfolioCashTransactions)
    const tradeRows = await h.db.select().from(portfolioTransactions)
    expect(cashRows).toHaveLength(1)
    expect(tradeRows).toHaveLength(1)
  })

  it("#46: manual principal and external cash rates override event-date FX once", async () => {
    mockInstrumentsFx({
      table: { USD: 1, EUR: 1.25, PLN: 5 },
      asOf: "2024-01-04",
    })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "BUY", totalAmount: 100, currency: "USD", exchangeRate: 4.1, rateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    await trade({
      type: "SELL", totalAmount: 40, currency: "EUR", exchangeRate: 5, rateSource: "manual",
      executedAt: "2024-01-02T10:00:00.000Z",
    })
    await trade({
      type: "DIVIDEND", totalAmount: 10, currency: "USD", exchangeRate: 3.9, rateSource: "manual",
      executedAt: "2024-01-03T10:00:00.000Z",
    })
    await ext({
      type: "DEPOSIT", amount: 20, currency: "USD", transactionDate: "2024-01-04",
      exchangeRate: 4.2, rateSource: "manual",
    })

    const current = await cashBalances(h.db, null, portfolioId)
    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-04", "PLN")
    expect(current.get("PLN")).toBeCloseTo(-87, 8)
    expect(history.get("2024-01-01")).toBeCloseTo(-410, 8)
    expect(history.get("2024-01-02")).toBeCloseTo(-210, 8)
    expect(history.get("2024-01-03")).toBeCloseTo(-171, 8)
    expect(history.get("2024-01-04")).toBeCloseTo(current.get("PLN")!, 8)
  })

  it("#46: manual fee FX is the fee currency's rate to the base currency, with same-currency fees at 1:1", async () => {
    mockInstrumentsFx({ table: { USD: 1, EUR: 2, GBP: 2, CHF: 1, PLN: 4 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "BUY", totalAmount: 100, currency: "USD", exchangeRate: 4, rateSource: "manual",
      feesSettled: 2, feeCurrency: "EUR", feeExchangeRate: 1.2, feeRateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    await trade({
      type: "SELL", totalAmount: 10, currency: "USD", exchangeRate: 4, rateSource: "manual",
      feesSettled: 1, feeCurrency: "USD", feeExchangeRate: 999, feeRateSource: "manual",
      executedAt: "2024-01-02T10:00:00.000Z",
    })
    await trade({
      type: "BUY", totalAmount: 10, currency: "GBP", exchangeRate: 999, rateSource: "automatic",
      feesSettled: 2, feeCurrency: "CHF", feeExchangeRate: 0.5, feeRateSource: "manual",
      executedAt: "2024-01-03T10:00:00.000Z",
    })

    const current = await cashBalances(h.db, null, portfolioId)
    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-03", "PLN")
    // The stored manual fee rate is PLN per unit of the FEE currency (sheets-sync
    // col 32 "Kurs waluty opłaty"), not fee → trade currency: row 233 of the
    // workbook books a 1.25 USD commission on a EUR SAP.DE sale at 4.44, which is
    // the PLN/USD quote of that day, not USD per EUR.
    // BUY: -100 USD × 4 - 2 EUR × 1.2 PLN/EUR.
    // SELL: +10 USD × 4 - 1 USD × 4; the same-currency fee rate is 1, not 999.
    // Final BUY: -10 GBP × event-date 2 and -2 CHF × 0.5 PLN/CHF.
    expect(current.get("PLN")).toBeCloseTo(-387.4, 8)
    expect(history.get("2024-01-03")).toBeCloseTo(current.get("PLN")!, 8)
  })

  it("#48: a fee already in the base currency is debited at face value, not at the trade rate", async () => {
    mockInstrumentsFx({ table: { USD: 1, EUR: 2, GBP: 2, CHF: 1, PLN: 4 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    // The exact shape sheets-sync emits for a PLN-denominated commission on a
    // foreign trade (transakcje-mapper feeFields): feeCurrency = PLN, rate 1, manual.
    await trade({
      type: "BUY", totalAmount: 625.8, currency: "GBP", exchangeRate: 5.3913, rateSource: "manual",
      feesSettled: 35.87, feeCurrency: "PLN", feeExchangeRate: 1, feeRateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    await trade({
      type: "SELL", totalAmount: 100, currency: "USD", exchangeRate: 4, rateSource: "manual",
      feesSettled: 19, feeCurrency: "PLN", feeExchangeRate: 1, feeRateSource: "manual",
      executedAt: "2024-01-02T10:00:00.000Z",
    })
    // A third-currency fee converts by its own PLN rate, not through the trade.
    await trade({
      type: "BUY", totalAmount: 10, currency: "GBP", exchangeRate: 9, rateSource: "manual",
      feesSettled: 2, feeCurrency: "CHF", feeExchangeRate: 0.5, feeRateSource: "manual",
      executedAt: "2024-01-03T10:00:00.000Z",
    })

    const current = await cashBalances(h.db, null, portfolioId)
    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-03", "PLN")
    // BUY: -625.8 × 5.3913 - 35.87.  SELL: +100 × 4 - 19.  Final BUY: -10 × 9 - 2 × 0.5.
    const expected = -625.8 * 5.3913 - 35.87 + 400 - 19 - 90 - 1
    expect(current.get("PLN")).toBeCloseTo(expected, 8)
    expect(history.get("2024-01-01")).toBeCloseTo(-625.8 * 5.3913 - 35.87, 8)
    expect(history.get("2024-01-02")).toBeCloseTo(current.get("PLN")! + 91, 8)
    expect(history.get("2024-01-03")).toBeCloseTo(current.get("PLN")!, 8)
  })

  it("#48: a base-currency fee stays its own leg in a multi-currency portfolio", async () => {
    await trade({
      type: "BUY", totalAmount: 100, currency: "USD", exchangeRate: 4.2, rateSource: "manual",
      feesSettled: 19, feeCurrency: "PLN", feeExchangeRate: 1, feeRateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    const current = await cashBalances(h.db, null, portfolioId)
    expect(current.get("USD")).toBe(-100)
    expect(current.get("PLN")).toBe(-19)
    expect(current.size).toBe(2)
  })

  it("#46: automatic trade, fee, and external FX remain event-date resolved", async () => {
    mockInstrumentsFx({
      table: { USD: 2, EUR: 1, PLN: 5 },
      asOf: "2024-05-03",
      tablesByDate: {
        "2024-05-01": { USD: 1, EUR: 1, PLN: 2 },
        "2024-05-02": { USD: 1, EUR: 1, PLN: 4 },
      },
    })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "BUY", totalAmount: 100, currency: "USD", exchangeRate: 99, rateSource: "automatic",
      feesSettled: 5, feeCurrency: "EUR", feeExchangeRate: 99, feeRateSource: "automatic",
      executedAt: "2024-05-01T10:00:00.000Z",
    })
    await ext({
      type: "DEPOSIT", amount: 10, currency: "USD", transactionDate: "2024-05-02",
      exchangeRate: 99, rateSource: "automatic",
    })

    const current = await cashBalances(h.db, null, portfolioId)
    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-05-01", "2024-05-02", "PLN")
    // May 1: -100 USD × 2 and -5 EUR × 2. May 2: +10 USD × 4.
    expect(current.get("PLN")).toBeCloseTo(-170, 8)
    expect(history.get("2024-05-01")).toBeCloseTo(-210, 8)
    expect(history.get("2024-05-02")).toBeCloseTo(current.get("PLN")!, 8)
  })

  it("#46: multi-currency replay keeps native legs and ignores stored conversion rates", async () => {
    await trade({
      type: "BUY", totalAmount: 100, currency: "USD", exchangeRate: 4.2, rateSource: "manual",
      feesSettled: 5, feeCurrency: "EUR", feeExchangeRate: 1.5, feeRateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })

    const current = await cashBalances(h.db, null, portfolioId)
    expect(current.get("USD")).toBe(-100)
    expect(current.get("EUR")).toBe(-5)
    expect(current.size).toBe(2)
  })

  it("cash-base-only replay fails instead of inventing 1:1 when event-date FX is missing", async () => {
    mockInstrumentsFx({ table: {}, empty: true })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-06-01" })

    await expect(cashBalances(h.db, null, portfolioId)).rejects.toThrow(/instruments answered 404/u)
    await expect(
      cashBalanceSeries(h.db, null, portfolioId, "2024-06-01", "2024-06-02", "PLN"),
    ).rejects.toThrow(/instruments answered 404/u)
  })
})

describe("cashCurrency: a single settlement currency", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
  })

  it("ledgerCurrency: the settlement currency wins over the base-currency flag", () => {
    expect(ledgerCurrency(null)).toBe(null)
    expect(ledgerCurrency({ baseCurrency: "PLN" })).toBe(null)
    expect(ledgerCurrency({ baseCurrency: "PLN", cashBaseCurrencyOnly: true })).toBe("PLN")
    expect(ledgerCurrency({ baseCurrency: "PLN", cashBaseCurrencyOnly: true, cashCurrency: "usd" })).toBe("USD")
    expect(ledgerCurrency({ baseCurrency: "PLN", cashCurrency: "USD" })).toBe("USD")
    expect(ledgerCurrency({ baseCurrency: "PLN", cashCurrency: null })).toBe(null)
    expect(ledgerCurrency({ baseCurrency: "", cashBaseCurrencyOnly: true })).toBe(null)
  })

  it("replays every leg into the settlement currency and returns exactly one balance", async () => {
    const tablesByDate = { "2024-01-01": { USD: 1.08, PLN: 4.3 } }
    mockInstrumentsFx({ table: tablesByDate["2024-01-01"], tablesByDate, asOf: "2024-01-01" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true, cashCurrency: "USD" }).where(eq(portfolios.id, portfolioId))

    // A EUR buy whose commission the sheet recorded in PLN (feeRateSource=manual,
    // rate 1): the principal must not carry the fee, and the PLN fee must not be
    // read as 10 USD.
    await trade({
      type: "BUY", totalAmount: 100, feesSettled: 10, currency: "EUR",
      feeCurrency: "PLN", feeExchangeRate: 1, feeRateSource: "manual",
      executedAt: "2024-01-01T10:00:00.000Z",
    })
    await ext({ type: "DEPOSIT", amount: 215, currency: "PLN", transactionDate: "2024-01-01" })

    const plnToUsd = 1.08 / 4.3
    const balances = await cashBalances(h.db, null, portfolioId)
    expect([...balances.keys()]).toEqual(["USD"])
    expect(balances.get("USD")).toBeCloseTo(-108 - 10 * plnToUsd + 215 * plnToUsd, 6)
  })

  it("the balance stays in the settlement currency and is revalued to the display base per day", async () => {
    const tablesByDate = {
      "2024-01-01": { USD: 1, PLN: 4 },
      "2024-01-02": { USD: 1, PLN: 5 },
    }
    mockInstrumentsFx({ table: tablesByDate["2024-01-02"], tablesByDate, asOf: "2024-01-02" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true, cashCurrency: "USD" }).where(eq(portfolios.id, portfolioId))
    await trade({ type: "SELL", totalAmount: 100, currency: "USD", executedAt: "2024-01-01T10:00:00.000Z" })

    const balances = await cashBalances(h.db, null, portfolioId)
    expect(balances.get("USD")).toBe(100)

    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-02", "PLN")
    expect(history.get("2024-01-01")).toBe(400)
    expect(history.get("2024-01-02")).toBe(500)
  })

  it("a manual trade rate is used only when the ledger is the base currency", async () => {
    // IBKR-shaped row: EUR principal, the sheet's own 2-dp PLN rate, USD ledger.
    mockInstrumentsFx({ table: { USD: 1.1, PLN: 4.4 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true, cashCurrency: "USD" }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "SELL", totalAmount: 100, currency: "EUR", exchangeRate: 4.3, rateSource: "manual",
      executedAt: "2024-01-03T10:00:00.000Z",
    })
    const balances = await cashBalances(h.db, null, portfolioId)
    // 100 EUR x 1.1, not 100 EUR x 4.3 (which would be 4.3/1.1 = 3.909 USD).
    expect(balances.get("USD")).toBeCloseTo(110, 8)
  })

  it("#57: a fee in the ledger currency debits its native amount, never a re-conversion", async () => {
    // Workbook row 233 replayed against a USD settlement ledger: a 1.25 USD
    // commission on a EUR SAP.DE sale, fee rate 4.44 (PLN per USD), trade rate
    // 4.67 (PLN per EUR). The fee is already in the ledger currency, so chaining
    // it through fee -> base -> ledger would debit 4.44 / 1.0518 = 4.22 USD.
    const eurToUsd = 4.67 / 4.44
    mockInstrumentsFx({ table: { EUR: 1, USD: eurToUsd, PLN: 4.67 }, asOf: "2022-06-20" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true, cashCurrency: "USD" }).where(eq(portfolios.id, portfolioId))
    await trade({
      type: "SELL", totalAmount: 2069.95, currency: "EUR", exchangeRate: 4.67, rateSource: "manual",
      feesSettled: 1.25, feeCurrency: "USD", feeExchangeRate: 4.44, feeRateSource: "manual",
      executedAt: "2022-06-20T10:00:00.000Z",
    })

    const balances = await cashBalances(h.db, null, portfolioId)
    expect([...balances.keys()]).toEqual(["USD"])
    expect(balances.get("USD")).toBeCloseTo(2069.95 * eurToUsd - 1.25, 8)
  })

  it("cashBaseCurrencyOnly alone still replays into the base currency", async () => {
    mockInstrumentsFx({ table: { USD: 1.1, PLN: 4.4 }, asOf: "2024-01-03" })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await trade({ type: "SELL", totalAmount: 100, currency: "USD", executedAt: "2024-01-03T10:00:00.000Z" })
    const balances = await cashBalances(h.db, null, portfolioId)
    expect([...balances.keys()]).toEqual(["PLN"])
    expect(balances.get("PLN")).toBeCloseTo(400, 8)
  })
})

describe("settlement + base (cashBaseCurrencyOnly=false)", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
    await h.db.update(portfolios).set({ cashCurrency: "USD", cashBaseCurrencyOnly: false }).where(eq(portfolios.id, portfolioId))
  })

  it("ledgerMode: the base-only flag false with a settlement means settlement+base", () => {
    expect(ledgerMode({ baseCurrency: "PLN", cashBaseCurrencyOnly: false, cashCurrency: "USD" }))
      .toEqual({ kind: "settlement+base", settlement: "USD", base: "PLN" })
    expect(ledgerMode({ baseCurrency: "PLN", cashBaseCurrencyOnly: true, cashCurrency: "USD" }))
      .toEqual({ kind: "single", currency: "USD" })
    expect(ledgerMode({ baseCurrency: "PLN", cashBaseCurrencyOnly: false }))
      .toEqual({ kind: "native" })
  })

  it("returns the settlement and the base; foreign currencies convert to the settlement", async () => {
    mockInstrumentsFx({ table: { USD: 1.1, PLN: 4.4, EUR: 1 }, asOf: "2024-01-01" })
    await ext({ type: "DEPOSIT", amount: 100, currency: "PLN", transactionDate: "2024-01-01" })
    await trade({ type: "SELL", totalAmount: 50, currency: "USD", executedAt: "2024-01-01T10:00:00.000Z" })
    await trade({ type: "SELL", totalAmount: 100, currency: "EUR", executedAt: "2024-01-01T11:00:00.000Z" })

    const b = await cashBalances(h.db, null, portfolioId)
    expect([...b.keys()].sort()).toEqual(["PLN", "USD"])
    expect(b.get("USD")).toBeCloseTo(50 + 100 * 1.1, 6)
    expect(b.get("PLN")).toBeCloseTo(100, 6)
  })

  it("a base-currency withdrawal reduces the base, not the settlement", async () => {
    mockInstrumentsFx({ table: { USD: 1.1, PLN: 4.4 }, asOf: "2024-01-01" })
    await ext({ type: "DEPOSIT", amount: 100, currency: "PLN", transactionDate: "2024-01-01" })
    await ext({ type: "WITHDRAWAL", amount: -30, currency: "PLN", transactionDate: "2024-01-02" })
    const b = await cashBalances(h.db, null, portfolioId)
    expect(b.get("PLN")).toBeCloseTo(70, 6)
  })

  it("cashBalanceSeries: settlement revalued at the day's rate + native base", async () => {
    const tablesByDate = {
      "2024-01-01": { USD: 1.1, PLN: 4.4 },
      "2024-01-02": { USD: 1.1, PLN: 5.5 },
    }
    mockInstrumentsFx({ table: tablesByDate["2024-01-02"], tablesByDate, asOf: "2024-01-02" })
    await ext({ type: "DEPOSIT", amount: 100, currency: "PLN", transactionDate: "2024-01-01" })
    await trade({ type: "SELL", totalAmount: 50, currency: "USD", executedAt: "2024-01-01T10:00:00.000Z" })

    const s = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-02", "PLN")
    expect(s.get("2024-01-01")).toBeCloseTo(50 * 4 + 100, 4)
    expect(s.get("2024-01-02")).toBeCloseTo(50 * 5 + 100, 4)
  })
})

describe("cashBalanceSeries", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
  })

  it("carries forward per-day base totals with FX", async () => {
    // 1000 USD deposited 2024-01-01, base PLN (USD→PLN = 4.3/1.08)
    await ext({ type: "DEPOSIT", amount: 1000, currency: "USD", transactionDate: "2024-01-01" })
    const usdPln = 4.3 / 1.08

    const s = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-05", "PLN")
    expect(s.get("2024-01-01")).toBeCloseTo(1000 * usdPln, 4)
    // carried forward unchanged on later days
    expect(s.get("2024-01-05")).toBeCloseTo(1000 * usdPln, 4)
    // contiguous
    expect([...s.keys()]).toHaveLength(5)
  })

  it("cash-base-only history does not resolve FX for events after the requested end date", async () => {
    mockInstrumentsFx({ table: {}, empty: true })
    await h.db.update(portfolios).set({ cashBaseCurrencyOnly: true }).where(eq(portfolios.id, portfolioId))
    await ext({ type: "DEPOSIT", amount: 100, currency: "USD", transactionDate: "2024-06-02" })

    const history = await cashBalanceSeries(h.db, null, portfolioId, "2024-06-01", "2024-06-01", "PLN")
    expect(history.get("2024-06-01")).toBe(0)
  })

  it("base currency is 1:1", async () => {
    await ext({ type: "DEPOSIT", amount: 500, currency: "PLN", transactionDate: "2024-01-02" })
    const s = await cashBalanceSeries(h.db, null, portfolioId, "2024-01-01", "2024-01-03", "PLN")
    expect(s.get("2024-01-01")).toBe(0)
    expect(s.get("2024-01-02")).toBeCloseTo(500)
  })

  it("empty window → empty map", async () => {
    const s = await cashBalanceSeries(h.db, null, portfolioId, "2024-02-01", "2024-01-01", "PLN")
    expect(s.size).toBe(0)
  })
})

describe("dailyExternalFlows", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
  })

  it("sums external rows in base currency per day; trades are not flows", async () => {
    await trade({ type: "BUY", totalAmount: 1000, currency: "USD", executedAt: "2024-01-01T10:00:00.000Z" })
    await ext({ type: "DEPOSIT", amount: 1000, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "WITHDRAWAL", amount: -200, currency: "USD", transactionDate: "2024-01-01" })

    const usdPln = 4.3 / 1.08
    const f = await dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-01-31", "PLN")
    // (1000 − 200) USD → base; the BUY trade contributes nothing
    expect(f.get("2024-01-01")).toBeCloseTo(800 * usdPln, 4)
    expect(f.size).toBe(1)
  })

  it("empty rows → empty map", async () => {
    const f = await dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-01-31", "PLN")
    expect(f.size).toBe(0)
  })

  it("INTEREST, FEE and FX_CONVERSION are not flows", async () => {
    await ext({ type: "DEPOSIT", amount: 1000, currency: "USD", transactionDate: "2024-01-01" })
    await ext({ type: "INTEREST", amount: 29.248076, currency: "USD", transactionDate: "2024-01-15" })
    await ext({ type: "FEE", amount: -6.831295, currency: "USD", transactionDate: "2024-01-15" })
    await ext({ type: "FX_CONVERSION", amount: -14.908623, currency: "USD", transactionDate: "2024-01-15" })

    const usdPln = 4.3 / 1.08
    const f = await dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-01-31", "PLN")
    expect(f.get("2024-01-01")).toBeCloseTo(1000 * usdPln, 4)
    expect(f.get("2024-01-15")).toBeUndefined()
  })
})

/**
 * §66.4 — both cash-ledger conversions inlined
 * `(...)?.rate ?? 1`, which degraded a missing FX rate to 1:1 while accepting
 * and then IGNORING the `opts` they were handed. So a multi-currency portfolio's
 * cash balance and its "money actually put in" could each be wrong by an FX
 * factor with nothing logged — even on the historical backfill, which explicitly
 * asks for strict.
 */
describe("§66.4: cash-ledger FX respects opts.strict", () => {
  const prevUrl = process.env.INSTRUMENTS_URL

  beforeEach(async () => {
    // only EUR is known, so every USD>PLN cross-rate 404s
    mockInstrumentsFx({ table: {} })
    h = await makeHarness()
    await seedPortfolio()
  })
  afterEach(() => {
    if (prevUrl === undefined) delete process.env.INSTRUMENTS_URL
    else process.env.INSTRUMENTS_URL = prevUrl
  })

  async function depositUsd() {
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId, type: "DEPOSIT", amount: "100", currency: "USD",
      transactionDate: "2024-06-01",
    })
  }

  it("strict: an unresolvable pair throws instead of silently becoming 1:1", async () => {
    await depositUsd()
    // the base is PLN and the row is USD, with no USD>PLN rate available
    await expect(
      dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-12-31", "PLN", { strict: true }),
    ).rejects.toThrow()
  })

  it("non-strict: an unresolvable pair degrades to 1:1 and does not throw", async () => {
    await depositUsd()
    const flows = await dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-12-31", "PLN")
    expect(flows.get("2024-06-01")).toBe(100) // left unconverted, by design
  })

  it("a resolvable pair is converted and never degraded", async () => {
    // both legs of the cross must exist; the expectation is derived from the same
    // table via the same contract helper the mock uses, so it cannot encode a
    // wrong rate convention
    const table = { USD: 1.08, PLN: 4.3 }
    mockInstrumentsFx({ table })
    await depositUsd()
    const rate = crossRate("USD", "PLN", { EUR: 1, ...table })
    if (rate === undefined) throw new Error("test table cannot resolve USD>PLN")
    const flows = await dailyExternalFlows(h.db, null, portfolioId, "2024-01-01", "2024-12-31", "PLN", { strict: true })
    expect(flows.get("2024-06-01")).toBeCloseTo(100 * rate, 6)
  })
})

/**
 * §68.2 — Total Invested is cash inflow / outflow / TRANSFER, confirmed by the
 * user. `externalCashInvested` already summed every cash row with no type
 * filter, so the definition needed no code change — but the honest consequence
 * did need asserting, because it is easy to believe the number is "capital you
 * put in" when it is not.
 *
 * The route-level counterpart of this lives in portfolio-transactions.test.ts.
 * It is here instead because /total-metrics reads the DENORMALIZED
 * portfolios.total_integrested column, not this function, so a route test would
 * have been asserting the column rather than the basis the contract names.
 */
describe("§68.2: externalCashInvested counts transfers, and they net to zero", () => {
  beforeEach(async () => {
    mockInstrumentsFx({ table: { USD: 1.08, PLN: 4.3 } })
    h = await makeHarness()
    await seedPortfolio()
  })

  async function row(type: "DEPOSIT" | "WITHDRAWAL" | "TRANSFER", amount: string, date = "2024-06-01") {
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId, type, amount, currency: "PLN", transactionDate: date,
    })
  }

  it("deposits and withdrawals net; the sign lives in `amount`", async () => {
    await row("DEPOSIT", "1000")
    await row("WITHDRAWAL", "-400")
    const v = await externalCashInvested(h.db, null, portfolioId, "PLN")
    expect(v).toBe(600)
  })

  it("a transfer leg counts, which is what the user asked for", async () => {
    await row("DEPOSIT", "1000")
    await row("TRANSFER", "250")
    const v = await externalCashInvested(h.db, null, portfolioId, "PLN")
    expect(v).toBe(1250)
  })

  it("the two legs of an internal transfer net to zero at the aggregate", async () => {
    const other = crypto.randomUUID()
    await h.db.insert(portfolios).values({ userId, id: other, name: "To", baseCurrency: "PLN" })
    await row("DEPOSIT", "1000")
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId: other, type: "DEPOSIT", amount: "1000", currency: "PLN", transactionDate: "2024-06-01",
    })
    await row("TRANSFER", "-400") // out of this portfolio...
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId: other, type: "TRANSFER", amount: "400", currency: "PLN", transactionDate: "2024-06-01",
    })
    const from = await externalCashInvested(h.db, null, portfolioId, "PLN")
    const to = await externalCashInvested(h.db, null, other, "PLN")
    expect(from).toBe(600)
    expect(to).toBe(1400)
    // ...and the aggregate is untouched, because the legs cancel. This is exactly
    // the caveat the contract description states rather than hides.
    expect(from + to).toBe(2000)
  })
})

/**
 * §71 — the two cash replays disagreeing on PROD was undebuggable because
 * neither narrated itself; reconciling them meant hand-written `psql` queries
 * that were lossy and gone by the next investigation. These lock the contract
 * that the logs answer the question: with `RECALC_DEBUG=1` on, both replays
 * report their per-currency inputs AND the FX rate each leg was converted at,
 * and with it off they stay silent.
 */
describe("RECALC_DEBUG cash replay logging", () => {
  let logs: string[]
  let spy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
    logs = []
    spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    })
  })

  afterEach(() => {
    spy.mockRestore()
    delete process.env.RECALC_DEBUG
  })

  it("narrates both replays with per-currency balances and the rates used", async () => {
    process.env.RECALC_DEBUG = "1"
    await ext({ type: "DEPOSIT", amount: 1000, currency: "PLN", transactionDate: "2024-06-01" })
    await ext({ type: "DEPOSIT", amount: 500, currency: "USD", transactionDate: "2024-06-01" })
    await trade({ type: "BUY", totalAmount: 200, feesSettled: 5, currency: "USD", executedAt: "2024-06-02T10:00:00.000Z" })

    await cashBalances(h.db, null, portfolioId)
    await cashBalanceSeries(h.db, null, portfolioId, "2024-06-01", "2024-06-02", "PLN")
    await externalCashInvested(h.db, null, portfolioId, "PLN")

    // the live/as-of path: row counts + the per-currency result
    expect(logs).toContainEqual(expect.stringContaining("cash-balances"))
    expect(logs.some((l) => l.includes("cash-balances") && l.includes("PLN 1000.00") && l.includes("USD 295.00"))).toBe(true)
    // the historical path: the rate each leg was converted at, and the total
    expect(logs.some((l) => l.includes("cash-balance-series") && l.includes("day=2024-06-02") && l.includes("PLN 1000.00@1.000000"))).toBe(true)
    // "money actually put in", grouped per currency
    expect(logs.some((l) => l.includes("cash-invested") && l.includes("PLN 1000.00") && l.includes("USD 500.00"))).toBe(true)
  })

  it("stays silent by default", async () => {
    await ext({ type: "DEPOSIT", amount: 1000, currency: "PLN", transactionDate: "2024-06-01" })
    await cashBalances(h.db, null, portfolioId)
    await cashBalanceSeries(h.db, null, portfolioId, "2024-06-01", "2024-06-01", "PLN")
    await externalCashInvested(h.db, null, portfolioId, "PLN")
    expect(logs).toEqual([])
  })
})


/**
 * #43 — a **cash** transfer, as opposed to an in-kind stock transfer.
 *
 * Owner model, event 3: a cash transfer behaves like a deposit/withdrawal. It moves
 * **both** quantities — the cash BALANCE and the deposit/withdrawal flows — in **both**
 * accounts, with opposite signs.
 *
 * This was marked UNVERIFIED rather than correct in the #41 audit, and the reason is
 * visible in this file: the §68.2 block already exercised `TRANSFER` cash rows, but only
 * against `externalCashInvested` (the flows). Nothing covered `cashBalances` for a
 * `TRANSFER` row at all, so half the claim rested on reading the code.
 *
 * That asymmetry is not an accident of coverage. `cashBalances` is the quantity that
 * `totalValue` depends on, so a regression here silently moves the headline valuation.
 */
describe("#43: a cash transfer moves the balance AND the flows, in both accounts", () => {
  beforeEach(async () => {
    h = await makeHarness()
    await seedPortfolio()
    other = crypto.randomUUID()
    await h.db.insert(portfolios).values({ userId, id: other, name: "To", baseCurrency: "PLN" })
    // A matched pair: 400 out of `portfolioId`, 400 into `other`.
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId, type: "TRANSFER", amount: "-400", currency: "PLN", transactionDate: "2024-06-01",
    })
    await h.db.insert(portfolioCashTransactions).values({
      userId, portfolioId: other, type: "TRANSFER", amount: "400", currency: "PLN", transactionDate: "2024-06-01",
    })
  })

  it("moves the sender's cash BALANCE", async () => {
    expect((await cashBalances(h.db, null, portfolioId)).get("PLN")).toBeCloseTo(-400)
  })

  it("moves the receiver's cash BALANCE the other way", async () => {
    expect((await cashBalances(h.db, null, other)).get("PLN")).toBeCloseTo(400)
  })

  it("moves the sender's flows", async () => {
    expect(await externalCashInvested(h.db, null, portfolioId, "PLN")).toBeCloseTo(-400)
  })

  it("moves the receiver's flows", async () => {
    expect(await externalCashInvested(h.db, null, other, "PLN")).toBeCloseTo(400)
  })

  /**
   * The consequence that makes this worth asserting at all: the pair nets to zero in
   * BOTH quantities. A regression that hits one leg, or hits the balance but not the
   * flows, leaves each quantity individually plausible while the aggregate still
   * balances — so asserting only the legs would pass. `/merged` is built on that
   * cancellation, and #37's bug lived precisely in the gap between the two quantities.
   */
  it("both legs cancel in the balance AND in the flows", async () => {
    const bal = async (id: string) => (await cashBalances(h.db, null, id)).get("PLN") ?? 0
    expect((await bal(portfolioId)) + (await bal(other))).toBeCloseTo(0)
    expect(
      (await externalCashInvested(h.db, null, portfolioId, "PLN")) +
        (await externalCashInvested(h.db, null, other, "PLN")),
    ).toBeCloseTo(0)
  })

  /**
   * The distinction from an in-kind transfer, which is the whole reason there are two
   * quantities. A stock transfer moves the FLOWS and not the BALANCE; a cash transfer
   * moves both. Each can be wrong in the opposite direction, and `/merged` balances in
   * either case, so nothing aggregate would reveal the confusion — which is how #38's
   * double count survived a 307k PLN reconciliation delta.
   */
  it("an in-kind stock transfer moves the basis but NOT the balance", async () => {
    const { capitalBasisInvested } = await import("./transferFlows.js")
    const stock = crypto.randomUUID()
    await h.db.insert(portfolios).values({ userId, id: stock, name: "Stock", baseCurrency: "PLN" })
    // A TRANSFER_OUT with its mandatory source id, and deliberately NO cash row.
    await h.db.insert(portfolioTransactions).values({
      userId, portfolioId: stock, type: "TRANSFER_OUT", instrumentSymbol: "X",
      quantity: "2", price: "150", currency: "PLN", instrumentCurrency: "PLN",
      totalAmount: "300", executedAt: new Date("2024-06-01T10:00:00Z"),
      sourceTransactionId: crypto.randomUUID(),
    })

    // Balance: untouched — stock changing custody moves no money.
    expect((await cashBalances(h.db, null, stock)).get("PLN")).toBeUndefined()
    // Flows: moved, at COST (300), which is what capitalBasisInvested reports.
    expect(await capitalBasisInvested(h.db, null, stock, "PLN")).toBeCloseTo(-300)
    // And the genuinely-external figure still does not see it — the three-way split.
    expect(await externalCashInvested(h.db, null, stock, "PLN")).toBeCloseTo(0)
  })
})
