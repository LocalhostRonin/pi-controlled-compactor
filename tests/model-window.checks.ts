/**
 * The checks of the context-window boundary, shared by the vitest suite and the node runner so that both measure
 * src/pi/model-window.ts: which of pi's raw values become a context window, and which stay unknown.
 */

import assert from "node:assert/strict";
import { ContextWindow } from "../src/core/context-window.ts";
import type { WindowReading } from "../src/core/context-window.ts";
import { readContextWindow } from "../src/pi/model-window.ts";

export interface Check {
  name: string;
  run(): void;
}

export function knownTokens(reading: WindowReading): number | undefined {
  return reading.kind === "known" ? ContextWindow.tokensOf(reading.window) : undefined;
}

export const checks: readonly Check[] = [
  {
    name: "a positive whole number of tokens is a known context window",
    run() {
      for (const tokens of [1, 8192, 128_000, 1_000_000, Number.MAX_SAFE_INTEGER]) {
        assert.equal(knownTokens(readContextWindow({ contextWindow: tokens })), tokens);
      }
    },
  },
  {
    name: "a fraction of a token is rounded down, so a window below one token stays unknown",
    run() {
      assert.equal(knownTokens(readContextWindow({ contextWindow: 128_000.7 })), 128_000);
      assert.equal(knownTokens(readContextWindow({ contextWindow: 1.5 })), 1);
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
  {
    name: "a window reported as anything but a number is unknown",
    run() {
      for (const reported of ["128000", null, true, {}, [128_000], 128_000n]) {
        assert.deepEqual(ContextWindow.read(reported), { kind: "unknown" }, String(reported));
      }
    },
  },
  {
    name: "a value that read did not make is refused when its tokens are read",
    run() {
      const forgeries: unknown[] = [5, 0, "5", {}, { tokens: 5 }, [5], null, undefined, Object.create(ContextWindow.prototype)];
      for (const forged of forgeries) {
        assert.throws(() => ContextWindow.tokensOf(forged as ContextWindow), TypeError, String(forged));
      }
    },
  },
];
