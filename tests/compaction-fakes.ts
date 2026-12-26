/**
 * Plain-data stand-ins for what pi hands the compactor and what a summarizer model answers, the one definition shared
 * by the vitest file and the node cases.
 */

type Handler = (event: unknown, context: unknown) => unknown;

export function fakeModel(provider: string, id: string, overrides: Record<string, unknown> = {}) {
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

export function assistantResponse(text: string, stopReason: string = "stop", content?: unknown[]) {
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

/** The shape of pi's reply stream: the events the silence watch listens to, then the finished reply. */
export function replyStream<Reply>(result: () => Promise<Reply>, events: () => AsyncIterable<{ type: string }> = async function* () {}) {
  return { [Symbol.asyncIterator]: () => events()[Symbol.asyncIterator](), result };
}

export function preparation(overrides: Record<string, unknown> = {}) {
  return {
    firstKeptEntryId: "keep-1",
    messagesToSummarize: [{ role: "user", content: "Implement the compact-only extension", timestamp: 1 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 128,
    previousSummary: undefined,
    fileOps: { read: new Set(["src/a.ts"]), written: new Set(["src/b.ts"]), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 1024, keepRecentTokens: 100 },
    ...overrides,
  };
}

export function compactEvent(overrides: Record<string, unknown> = {}) {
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

export function abortedSignal() {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

export function fakePi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, unknown>();
  const entries: Array<{ customType: string; data: unknown }> = [];
  const api = {
    on: (name: string, handler: Handler) => { handlers.set(name, handler); return () => undefined; },
    registerCommand: (name: string, command: unknown) => { commands.set(name, command); },
    appendEntry: (customType: string, data: unknown) => { entries.push({ customType, data }); },
  };
  return { api, handlers, commands, entries };
}
