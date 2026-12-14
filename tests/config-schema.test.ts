import { describe, it } from "vitest";
import { checks } from "./config-schema.checks.ts";

describe("config schema v2", () => {
  for (const { name, run } of checks) it(name, run);
});
