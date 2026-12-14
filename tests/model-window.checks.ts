/**
 * The checks of the context-window boundary, shared by the vitest suite and the node runner so that both measure
 * src/pi/model-window.ts: which of pi's raw values become a context window, and which stay unknown.
 */

import assert from "node:assert/strict";
import { readContextWindow } from "../src/pi/model-window.ts";

export interface Check {
  name: string;
  run(): void;
}

export const checks: readonly Check[] = [
  {
    name: "a positive whole number of tokens is a known context window",
    run() {
      for (const tokens of [1, 8192, 128_000, 1_000_000, Number.MAX_SAFE_INTEGER]) {
        assert.deepEqual(readContextWindow({ contextWindow: tokens }), { kind: "known", window: tokens });
      }
    },
  },
  {
    name: "a fraction of a token is rounded down, so a window below one token stays unknown",
    run() {
      assert.deepEqual(readContextWindow({ contextWindow: 128_000.7 }), { kind: "known", window: 128_000 });
      assert.deepEqual(readContextWindow({ contextWindow: 1.5 }), { kind: "known", window: 1 });
      assert.deepEqual(readContextWindow({ contextWindow: 0.5 }), { kind: "unknown" });
    },
  },
  {
    name: "zero, a negative, NaN and infinity are unknown, as pi reports for a virtual model",
    run() {
      for (const tokens of [0, -1, -128_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
        assert.deepEqual(readContextWindow({ contextWindow: tokens }), { kind: "unknown" }, String(tokens));
      }
    },
  },
  {
    name: "no model, or a model that reports no window, is unknown",
    run() {
      assert.deepEqual(readContextWindow(undefined), { kind: "unknown" });
      assert.deepEqual(readContextWindow({} as { contextWindow: number }), { kind: "unknown" });
    },
  },
];
