import { describe, it } from "vitest";
import { checks } from "./model-window.checks.ts";

describe("context window boundary", () => {
  for (const { name, run } of checks) it(name, run);
});
