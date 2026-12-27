import { test, vi } from "vitest";
import { defineFallbackFacts } from "./fallback-facts.ts";

defineFallbackFacts(test, {
  fake: () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }),
  tick: (ms) => vi.advanceTimersByTime(ms),
  real: () => vi.useRealTimers(),
});
