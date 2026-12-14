/**
 * The v2 config schema, parser and resolver, run by the node runner. The checks are the ones the vitest suite runs
 * (tests/config-schema.checks.ts), so each runner counts the same three modules against its own coverage floor.
 */

import test from "node:test";
import { checks } from "./config-schema.checks.ts";

for (const { name, run } of checks) test(name, run);
