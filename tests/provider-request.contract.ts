import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { promptSummaryAdapter, type CustomSummaryRequest } from "../src/pi/summary-adapter.ts";
import { compactEvent, preparation } from "./compaction-fakes.ts";

const sse = (chunk: object): string => `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 0, model: "thinker", ...chunk })}\n\n`;

// The configured thinking level reaches a custom prompt's request, and the reply is not capped at a share of
// reserveTokens. Pi's real provider code builds the body; only the server is local.
test("the summary request Pi's provider code sends carries the thinking level and the model's own output limit", async (t) => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      bodies.push(JSON.parse(text) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { role: "assistant", content: "a note" }, finish_reason: null }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agentDir = await mkdtemp(join(tmpdir(), "psc-provider-"));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(agentDir, { recursive: true, force: true });
  });

  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider("local", {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    api: "openai-completions",
    apiKey: "local-placeholder",
    models: [{ id: "thinker", name: "thinker", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144, maxTokens: 100_000 }],
  });
  const registry = new ModelRegistry(runtime);
  const model = registry.find("local", "thinker");
  assert.ok(model);
  const event = compactEvent({ preparation: preparation({ settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 100 } }) }) as unknown as CustomSummaryRequest["event"];
  const session: CustomSummaryRequest["session"] = { thinkingLevel: () => undefined, streamSimple: registry.streamSimple.bind(registry) };

  for (const prompt of [undefined, "summarize {{conversation}}"]) {
    const result = await promptSummaryAdapter.summarize({ event, session, model, summarizer: { mode: "specified", models: ["local/thinker"], thinkingLevel: "high", ...(prompt ? { prompt } : {}) }, silenceLimitMs: 60_000 });
    assert.match(result.summary, /^a note\n/);
  }

  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.max_completion_tokens ?? body.max_tokens, 100_000);
  }
});
