import { uuidv7 } from "@earendil-works/pi-ai";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { compact, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type {
  CompactionResult,
  ModelRegistry,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel as ConfigThinkingLevel } from "../core/config-schema.ts";
import { ContextWindow } from "../core/context-window.ts";
import {
  appendFileTags,
  CompactInputBudgetError,
  findSingleSplitBoundary,
  formatFileOperations,
  MAX_FILE_TAG_CHARS,
  renderPrompt,
  REPLACEMENT_SYSTEM_PROMPT,
  RETENTION_INSTRUCTIONS,
  SPLIT_TURN_MARKER,
  stripFileTags,
  SummaryRejected,
} from "../core/summary.ts";
import { HANDOVER_PROMPT, HANDOVER_SYSTEM_PROMPT, lengthNote, markUnseenPaths, MAX_SUMMARY_CHARS, shortenPrompt } from "../core/handover.ts";
import { stripRecoveryBlocks } from "../core/recovery.ts";
import { reasonFromReply } from "../core/failure.ts";
import type { ConfiguredSummarizer } from "../core/summary.ts";
import { watchSilence } from "./idle-compact.ts";
import type { QuietNotice, SilenceWatch } from "./idle-compact.ts";
import { readContextWindow } from "./model-window.ts";

type ReplyStream = ReturnType<ModelRegistry["streamSimple"]>;
type CompactResponse = Awaited<ReturnType<ReplyStream["result"]>>;

export interface SummarizerPort {
  thinkingLevel(): ConfigThinkingLevel | undefined;
  streamSimple: ModelRegistry["streamSimple"];
}

export interface CustomSummaryRequest {
  event: SessionBeforeCompactEvent;
  session: SummarizerPort;
  model: Model<Api>;
  summarizer: ConfiguredSummarizer;
  silenceLimitMs: number;
  quiet?: QuietNotice | undefined;
}

export interface CompactSummaryAdapter {
  summarize(request: CustomSummaryRequest): Promise<CompactionResult>;
}

function readReply(watch: SilenceWatch, stream: ReplyStream, result: () => Promise<CompactResponse>): Promise<CompactResponse> {
  return watch.until(async () => {
    for await (const event of stream) {
      if (event.type !== "start") watch.heard();
    }
    return result();
  });
}

function compactReasoningLevel(summarizer: ConfiguredSummarizer, session: SummarizerPort): ThinkingLevel | undefined {
  const level = summarizer.thinkingLevel ?? session.thinkingLevel();
  return level !== undefined && level !== "off" ? level : undefined;
}

function textContent(response: CompactResponse): string {
  return response.content
    .filter((block): block is Extract<(typeof response.content)[number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function assertFinalResponse(response: CompactResponse, label: string): string {
  if (response.stopReason !== "stop") {
    const reason = response.stopReason === "length" ? "the reply was cut off at its length limit" : "the request ended with an error";
    const kind = response.stopReason === "length" ? "cut" : reasonFromReply(response.errorMessage ?? "");
    throw new SummaryRejected(`Compact ${label} summary ended with ${response.stopReason}`, reason, kind);
  }
  if (response.content.some((block) => block.type === "toolCall")) {
    throw new SummaryRejected(`Compact ${label} summary attempted to call a tool`, "the reply tried to call a tool", "errored");
  }
  const text = stripRecoveryBlocks(textContent(response));
  if (!text) throw new SummaryRejected(`Compact ${label} summary was empty`, "the reply was empty", "cut");
  return text;
}

function compactFiles(request: CustomSummaryRequest): { readFiles: string[]; modifiedFiles: string[] } {
  const read = new Set(request.event.preparation.fileOps.read);
  const modified = new Set([
    ...request.event.preparation.fileOps.written,
    ...request.event.preparation.fileOps.edited,
  ]);
  const previous = [...request.event.branchEntries].reverse().find((entry) => entry.type === "compaction");
  if (previous?.details && typeof previous.details === "object") {
    const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown };
    if (Array.isArray(details.readFiles)) {
      for (const path of details.readFiles) if (typeof path === "string") read.add(path);
    }
    if (Array.isArray(details.modifiedFiles)) {
      for (const path of details.modifiedFiles) if (typeof path === "string") modified.add(path);
    }
  }
  return {
    readFiles: [...read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function withCarriedFileOps(request: CustomSummaryRequest): SessionBeforeCompactEvent["preparation"] {
  const current = request.event.preparation.fileOps;
  const read = new Set(current.read);
  const written = new Set(current.written);
  const edited = new Set(current.edited);
  const previous = [...request.event.branchEntries].reverse().find((entry) => entry.type === "compaction");
  if (previous?.details && typeof previous.details === "object") {
    const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown };
    if (Array.isArray(details.readFiles)) {
      for (const path of details.readFiles) if (typeof path === "string") read.add(path);
    }
    if (Array.isArray(details.modifiedFiles)) {
      for (const path of details.modifiedFiles) if (typeof path === "string") edited.add(path);
    }
  }
  return { ...request.event.preparation, fileOps: { read, written, edited } };
}

function piWritesSplitTurnSection(preparation: SessionBeforeCompactEvent["preparation"]): boolean {
  return preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0;
}

function assertNativeModelBudget(request: CustomSummaryRequest, instructions: string): void {
  const { event, model } = request;
  const preparation = event.preparation;
  const reading = readContextWindow(model);
  if (reading.kind === "unknown") throw new CompactInputBudgetError("Pi-prompt summarizer has an invalid context window");
  const maxTokens = (fraction: number) => Math.min(
    Math.floor(fraction * preparation.settings.reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  const check = (label: string, messages: typeof preparation.messagesToSummarize, outputTokens: number, extraChars: number) => {
    const inputChars = serializeConversation(convertToLlm(messages)).length + extraChars;
    const inputBudget = Math.floor((ContextWindow.tokensOf(reading.window) - outputTokens) * 3 - 4096);
    if (inputChars > inputBudget) {
      throw new CompactInputBudgetError(
        `Pi-prompt ${label} estimate is ${inputChars} characters; model input budget is ${Math.max(0, inputBudget)}. Chunking is unavailable.`,
      );
    }
  };

  if (piWritesSplitTurnSection(preparation)) {
    if (preparation.messagesToSummarize.length > 0) {
      check(
        "history",
        preparation.messagesToSummarize,
        maxTokens(0.8),
        (preparation.previousSummary?.length ?? 0) + instructions.length,
      );
    }
    check("turn-prefix", preparation.turnPrefixMessages, maxTokens(0.5), instructions.length);
  } else {
    check(
      "history",
      preparation.messagesToSummarize,
      maxTokens(0.8),
      (preparation.previousSummary?.length ?? 0) + instructions.length,
    );
  }
}

function labelSplitTurnSegments(summary: string, preparation: SessionBeforeCompactEvent["preparation"]): string {
  if (!piWritesSplitTurnSection(preparation)) return summary;
  const boundary = findSingleSplitBoundary(summary);
  if (boundary === undefined) return summary;
  const historyLabel = "> [HISTORY] Summary of messages before the split turn; progress and next steps may be outdated.";
  const turnPrefixLabel = "> [TURN_PREFIX] Summary of the earlier part of the split turn, before retained messages; it may quote older material. Resolve status conflicts using explicit completion evidence and retained messages, not section order alone.";
  return `${summary.slice(0, boundary)}\n\n${historyLabel}${SPLIT_TURN_MARKER}${turnPrefixLabel}\n\n${summary.slice(boundary + SPLIT_TURN_MARKER.length)}`;
}

export async function summarizeWithPiPrompt(request: CustomSummaryRequest): Promise<CompactionResult> {
  const { session, model, summarizer } = request;
  const customInstructions = [request.event.customInstructions, RETENTION_INSTRUCTIONS].filter(Boolean).join("\n\n");
  const event = { ...request.event, customInstructions };
  const stream: Parameters<typeof compact>[7] = (streamModel, providerContext, options) => {
    const watch = watchSilence(request.silenceLimitMs, request.event.signal, request.quiet);
    const resultStream = session.streamSimple(streamModel, providerContext, { ...options, signal: watch.signal });
    const originalResult = resultStream.result.bind(resultStream);
    resultStream.result = async () => {
      const response = await readReply(watch, resultStream, originalResult);
      const text = assertFinalResponse(response, "Pi-prompt");
      return { ...response, content: [{ type: "text" as const, text }] };
    };
    return resultStream;
  };
  event.signal.throwIfAborted();
  assertNativeModelBudget({ ...request, event }, customInstructions);
  const result = await compact(
    withCarriedFileOps(request),
    model,
    undefined,
    undefined,
    event.customInstructions,
    event.signal,
    compactReasoningLevel(summarizer, session),
    stream,
    undefined,
    undefined,
    undefined,
  );
  event.signal.throwIfAborted();
  if (!result.summary.trim()) throw new Error("Compact summary was empty");
  return {
    ...result,
    summary: labelSplitTurnSegments(result.summary, event.preparation),
    details: {
      ...(result.details && typeof result.details === "object" ? result.details : {}),
      strategy: "pi-prompt-v1",
      stages: [{ label: "pi-prompt", provider: model.provider, model: model.id }],
    },
  };
}

interface Reply {
  text: string;
  usage: CompactResponse["usage"];
}

async function ask(request: CustomSummaryRequest, systemPrompt: string, text: string, label: string): Promise<Reply> {
  const { event, session, model, summarizer } = request;
  const reasoningLevel = compactReasoningLevel(summarizer, session);
  event.signal.throwIfAborted();
  const watch = watchSilence(request.silenceLimitMs, event.signal, request.quiet);
  const stream = session.streamSimple(
    model,
    { systemPrompt, messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] },
    {
      signal: watch.signal,
      cacheRetention: "none",
      sessionId: uuidv7(),
      ...(model.reasoning && reasoningLevel ? { reasoning: reasoningLevel } : {}),
    },
  );
  const response = await readReply(watch, stream, () => stream.result());
  event.signal.throwIfAborted();
  const reply = stripFileTags(assertFinalResponse(response, label));
  if (!reply) throw new SummaryRejected(`Compact ${label} summary was empty`, "the reply was empty", "cut");
  return { text: reply, usage: response.usage };
}

async function shorterReply(request: CustomSummaryRequest, systemPrompt: string, draft: string): Promise<Reply | undefined> {
  try {
    return await ask({ ...request, quiet: undefined }, systemPrompt, shortenPrompt(draft), "shortening");
  } catch {
    request.event.signal.throwIfAborted();
    return undefined;
  }
}

function addUsage(first: Reply["usage"], second: Reply["usage"]): Reply["usage"] {
  return {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
    },
  };
}

function assertPromptBudget(request: CustomSummaryRequest, systemPrompt: string, prompt: string): void {
  const { model } = request;
  const replyReserve = Math.min(
    Math.floor(0.8 * request.event.preparation.settings.reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  if (replyReserve <= 0) throw new CompactInputBudgetError("Compact replacement prompt has no output-token budget");
  const reading = readContextWindow(model);
  if (reading.kind === "unknown") throw new CompactInputBudgetError("Compact replacement prompt model has an invalid context window");
  const maxInputChars = Math.max(0, (ContextWindow.tokensOf(reading.window) - replyReserve) * 3 - systemPrompt.length);
  if (prompt.length > maxInputChars) {
    throw new CompactInputBudgetError(`Compact replacement request is ${prompt.length} characters; model input budget is ${maxInputChars}`);
  }
}

export const promptSummaryAdapter: CompactSummaryAdapter = {
  async summarize(request) {
    const { event, model, summarizer } = request;
    const prep = event.preparation;
    const custom = summarizer.prompt;
    const systemPrompt = custom === undefined ? HANDOVER_SYSTEM_PROMPT : REPLACEMENT_SYSTEM_PROMPT;
    const prompt = renderPrompt(custom ?? HANDOVER_PROMPT, {
      conversation: serializeConversation(convertToLlm(prep.messagesToSummarize)),
      previousSummary: stripFileTags(prep.previousSummary ?? ""),
      turnPrefix: serializeConversation(convertToLlm(prep.turnPrefixMessages)),
      customInstructions: event.customInstructions ?? "",
    });
    event.signal.throwIfAborted();
    const files = compactFiles(request);
    const fileTags = formatFileOperations(files.readFiles, files.modifiedFiles, MAX_FILE_TAG_CHARS);
    assertPromptBudget(request, systemPrompt, prompt);

    const label = custom === undefined ? "handover" : "replacement-prompt";
    const draft = await ask(request, systemPrompt, prompt, label);
    const tooLong = draft.text.length > MAX_SUMMARY_CHARS;
    const shorter = tooLong ? await shorterReply(request, systemPrompt, draft.text) : undefined;
    const saved = shorter !== undefined && shorter.text.length < draft.text.length ? shorter.text : draft.text;
    const stage = (name: string, reply: Reply) => ({ label: name, provider: model.provider, model: model.id, usage: reply.usage });

    return {
      summary: appendFileTags(custom === undefined ? markUnseenPaths(saved, prompt) : saved, fileTags),
      firstKeptEntryId: prep.firstKeptEntryId,
      tokensBefore: prep.tokensBefore,
      usage: shorter === undefined ? draft.usage : addUsage(draft.usage, shorter.usage),
      details: {
        strategy: `${label}-v1`,
        stages: [stage("whole-summary", draft), ...(shorter === undefined ? [] : [stage("shortening", shorter)])],
        ...(tooLong ? { lengthNote: lengthNote(draft.text.length, saved.length) } : {}),
        ...files,
      },
    };
  },
};
