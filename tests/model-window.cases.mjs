/**
 * The context-window boundary, run by the node runner. The checks are the ones the vitest suite runs
 * (tests/model-window.checks.ts), so each runner counts src/pi/model-window.ts against its own coverage floor.
 */

import test from "node:test";
import { checks } from "./model-window.checks.ts";

for (const { name, run } of checks) test(name, run);
