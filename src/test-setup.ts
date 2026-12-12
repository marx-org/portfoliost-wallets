import { beforeEach } from "vitest"
import { clearFxCache } from "./services/instruments-fx.js"

// The FX cache is process-wide; tests stub `fetch` with different rates for the
// same pair, so none may inherit another test's cached answer.
beforeEach(() => {
  clearFxCache()
})
