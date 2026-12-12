/**
 * Plain-data stand-ins for what pi hands the compactor and what a summarizer model answers, shared by the node cases.
 */

export function fakeModel(provider, id, overrides = {}) {
  return {
    provider,
    id,
    name: `${provider}/${id}`,
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
    ...overrides,
  };
}

export function usage(input = 12, output = 4) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: input / 1000, output: output / 1000, cacheRead: 0, cacheWrite: 0, total: (input + output) / 1000 },
  };
}

export function assistantResponse(text, stopReason = "stop", content = undefined) {
  return {
    role: "assistant",
    content: content ?? [{ type: "text", text }],
    api: "openai-completions",
    provider: "summarizer",
    model: "offline-fixture",
    usage: usage(),
    stopReason,
    isError: stopReason === "error",
    timestamp: 1,
  };
}

export function preparation(overrides = {}) {
  return {
    firstKeptEntryId: "keep-1",
    messagesToSummarize: [{ role: "user", content: "Implement the compact-only extension", timestamp: 1 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 128,
    previousSummary: undefined,
    fileOps: { read: new Set(["src/a.ts"]), written: new Set(["src/b.ts"]), edited: new Set() },
    settings: { enabled: true, reserveTokens: 1024, keepRecentTokens: 100 },
    ...overrides,
  };
}

export function compactEvent(overrides = {}) {
  return {
    type: "session_before_compact",
    preparation: preparation(),
    branchEntries: [],
    customInstructions: undefined,
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}
