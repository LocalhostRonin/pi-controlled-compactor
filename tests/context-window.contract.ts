import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { registerControlledCompactor } from "../src/index.ts";
import { readContextWindow } from "../src/pi/model-window.ts";
import { knownTokens } from "./model-window.checks.ts";
import {
  appendConversation,
  createOfflineCompactionHarness,
  fauxAssistantMessage,
  getCompactionEntries,
  OFFLINE_SUMMARIZER_MODEL_ID,
  OFFLINE_SUMMARIZER_PROVIDER_ID,
} from "./offline-compaction-harness.ts";

function compactorExtension(paths: { cwd: string; agentDir: string }): InlineExtension {
  return {
    name: "controlled-compactor-window",
    hidden: true,
    factory(pi: ExtensionAPI) {
      registerControlledCompactor(pi, undefined, { agentDir: paths.agentDir });
    },
  };
}

async function writeSummarizerConfig(cwd: string): Promise<void> {
  const piDir = join(cwd, ".pi");
  await mkdir(piDir, { recursive: true });
  await writeFile(join(piDir, "settings.json"), "{}", "utf8");
  const config = {
    version: 2,
    default: { summarizer: { mode: "specified", models: [`${OFFLINE_SUMMARIZER_PROVIDER_ID}/${OFFLINE_SUMMARIZER_MODEL_ID}`] } },
  };
  await writeFile(join(piDir, "pi-controlled-compactor.json"), JSON.stringify(config), "utf8");
}

test("a chat model that reports a context window of 0, as pi's virtual models do, reads as unknown", async () => {
  const harness = await createOfflineCompactionHarness({ chatContextWindow: 0 });
  try {
    assert.equal(harness.session.model?.contextWindow, 0);
    assert.deepEqual(readContextWindow(harness.session.model), { kind: "unknown" });
    assert.equal(knownTokens(readContextWindow(harness.summarizerModel)), 32_000);
  } finally {
    await harness.close();
  }
});

test("a chat model with an unknown window still has its compaction written by the configured summarizer", async () => {
  const harness = await createOfflineCompactionHarness({
    chatContextWindow: 0,
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    await writeSummarizerConfig(harness.cwd);
    appendConversation(harness, [
      { user: "EARLY_TASK_ZERO_WINDOW_".repeat(3), assistant: "EARLY_PROGRESS_ZERO_WINDOW_".repeat(3) },
      { user: "RETAINED_TAIL_ZERO_WINDOW_".repeat(3), assistant: "RETAINED_TAIL_ANSWER_ZERO_WINDOW_".repeat(3) },
    ]);
    harness.summarizerProvider.setResponses([
      () => fauxAssistantMessage("ZERO_WINDOW_HISTORY_SUMMARY"),
      () => fauxAssistantMessage("ZERO_WINDOW_SPLIT_PREFIX_SUMMARY"),
    ]);

    const result = await harness.session.compact();

    assert.match(result.summary, /ZERO_WINDOW_HISTORY_SUMMARY/);
    assert.equal(getCompactionEntries(harness).at(-1)?.fromHook, true);
    assert.equal(harness.provider.state.callCount, 0, "the chat model with the unknown window wrote no summary");
    assert.equal(harness.summarizerProvider.state.callCount, 2);
  } finally {
    await harness.close();
  }
});
