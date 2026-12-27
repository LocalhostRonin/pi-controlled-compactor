import test, { mock } from "node:test";
import { defineFallbackFacts } from "./fallback-facts.ts";

defineFallbackFacts(test, {
  fake: () => mock.timers.enable({ apis: ["setTimeout"] }),
  tick: (ms) => mock.timers.tick(ms),
  real: () => mock.timers.reset(),
});
