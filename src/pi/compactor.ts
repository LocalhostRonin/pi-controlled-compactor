import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactionResult, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describeIdleSource, hasProfile, resolveIdle, resolveSummarizer } from "../core/config-resolve.ts";
import type { LoadedConfig, ModelRef, Selection } from "../core/config-resolve.ts";
import { attemptAfter, FIRST_ATTEMPT, RETRY_PAUSE_MS } from "../core/attempts.ts";
import { DEFAULT_SETTINGS } from "../core/config-schema.ts";
import type { ConfigLayer, Summarizer } from "../core/config-schema.ts";
import { getSessionProfile, NATIVE_SESSION_PROFILE, SESSION_PROFILE_ENTRY } from "../core/session-profile.ts";
import type { SessionProfileEntry } from "../core/session-profile.ts";
import { skippedBy, writerNotice } from "../core/outcome.ts";
import type { PiRun } from "../core/outcome.ts";
import { headline, noneWroteWords, reasonFromPiError, reasonFromReply, reasonsOf } from "../core/failure.ts";
import type { Failure, FailureReason, NamedModel, Skipped } from "../core/failure.ts";
import { compactedUserMessages, recoverySection, stripRecoveryBlocks } from "../core/recovery.ts";
import { compactStatusLabel } from "../core/status-labels.ts";
import type { CompactStatusReason } from "../core/status-labels.ts";
import { CompactInputBudgetError, hasPrompt, interceptsCompaction, summarizerModels, SummaryRejected } from "../core/summary.ts";
import type { ConfiguredSummarizer } from "../core/summary.ts";
import { loadConfig, updateUserIdleDefault } from "../store/config-files.ts";
import { createCompactFailures } from "./compact-failure.ts";
import type { FailedCompaction, FailurePort, RequestedRun } from "./compact-failure.ts";
import { createCompactStatusTracker } from "./compact-status.ts";
import { notifyPerson } from "./diagnostic.ts";
import { pause, SilentModelError, StoppedWaitingError } from "./idle-compact.ts";
import type { CompactCapability, IdleCompactOptions, IdleCompactScheduler, IdlePort, QuietNotice } from "./idle-compact.ts";
import { summarizeWithPiPrompt } from "./summary-adapter.ts";
import type { CompactSummaryAdapter, SummarizerPort } from "./summary-adapter.ts";
import { waitingFor } from "./waiting.ts";
import type { WaitingPort } from "./waiting.ts";

export interface SessionPort extends FailurePort, IdlePort, WaitingPort {
  model(): Model<Api> | undefined;
  findModel(provider: string, modelId: string): Model<Api> | undefined;
  cwd(): string;
  sessionId(): string;
  isProjectTrusted(): boolean;
  customEntries(): readonly SessionProfileEntry[];
  transcriptPath(): string | undefined;
  summarizer: SummarizerPort;
}

export interface CommandPort extends SessionPort {
  appendEntry(customType: string, data: unknown): void;
}

export type BeforeCompactDecision = { cancel: true } | { compaction: CompactionResult } | undefined;

export interface CompactorOptions {
  agentDir: string;
  adapter: CompactSummaryAdapter;
  idle: Pick<IdleCompactScheduler<SessionPort>, "cancel" | "consumeIdleTrigger">;
}

export interface CompactedRun {
  fromExtension: boolean;
  compactionEntry: { details?: unknown };
}

export interface FailedRun {
  reason: SessionBeforeCompactEvent["reason"];
  fromExtension: boolean;
  errorMessage?: string | undefined;
}

export interface Compactor {
  beforeCompact(event: SessionBeforeCompactEvent, session: SessionPort): Promise<BeforeCompactDecision>;
  afterCompact(event: CompactedRun, session: SessionPort): void;
  afterCompactFailed(event: FailedRun, session: SessionPort, compact: CompactCapability): void;
  afterInput(session: SessionPort): void;
  beforeReply(): void;
  afterReply(compact: CompactCapability): void;
  afterModelSelect(session: SessionPort): void;
  afterShutdown(session: SessionPort): void;
  profileCommand(args: string, command: CommandPort): Promise<void>;
  idleCommand(args: string, session: SessionPort): Promise<void>;
  onceCommand(args: string, session: SessionPort, compact: CompactCapability): void;
}

function modelRefOf(session: SessionPort): ModelRef | undefined {
  const model = session.model();
  return model ? { provider: model.provider, modelId: model.id } : undefined;
}

function selectionOf(session: SessionPort, profile: string | undefined): Selection {
  return { sessionId: session.sessionId(), profile };
}

function chooseModel(configured: string | undefined, session: SessionPort): Model<Api> {
  if (configured === undefined) {
    const chat = session.model();
    if (!chat) throw new Error("No chat model is available for configured compaction");
    return chat;
  }
  const separator = configured.indexOf("/");
  const provider = configured.slice(0, separator);
  const modelId = configured.slice(separator + 1);
  const model = session.findModel(provider, modelId);
  if (!model) throw new SummaryRejected(`Configured compaction model ${JSON.stringify(configured)} is not available`, "it is not available", "missing");
  return model;
}

function validateResult(
  event: SessionBeforeCompactEvent,
  result: CompactionResult,
): void {
  if (!stripRecoveryBlocks(result.summary).trim()) throw new SummaryRejected("Compact summary was empty", "the reply was empty", "cut");
  if (result.firstKeptEntryId !== event.preparation.firstKeptEntryId) {
    throw new Error("Compact adapter changed firstKeptEntryId; refusing an unsafe compaction boundary");
  }
  if (result.tokensBefore !== event.preparation.tokensBefore) {
    throw new Error("Compact adapter changed tokensBefore; refusing an inconsistent compaction result");
  }
}

const STOPPED_BY_THE_PERSON = { cancel: true } as const;

const VIRTUAL_MODEL_API = "pi-virtual";

function nameOf(model: Model<Api> | undefined): string {
  if (!model) return "an unknown model";
  const name = `${model.provider}/${model.id}`;
  return model.api === VIRTUAL_MODEL_API ? `the route ${name}` : name;
}

interface Rejection {
  kind: FailureReason;
  overBudget: boolean;
  refused: string | undefined;
  message: string;
}

function readRejection(error: unknown): Rejection {
  try {
    const thrown: unknown = error instanceof Error ? error.message : "";
    const message = String(thrown);
    if (error instanceof SilentModelError) return { kind: "silent", overBudget: false, refused: undefined, message };
    if (error instanceof StoppedWaitingError) return { kind: "stopped", overBudget: false, refused: undefined, message };
    if (error instanceof CompactInputBudgetError) return { kind: "large", overBudget: true, refused: undefined, message };
    if (error instanceof SummaryRejected) return { kind: error.kind, overBudget: false, refused: error.reason, message };
    return { kind: reasonFromReply(typeof error === "string" ? error : message), overBudget: false, refused: undefined, message };
  } catch {
    return { kind: "errored", overBudget: false, refused: undefined, message: "" };
  }
}

function failureReason({ kind, overBudget, refused }: Rejection, writer: string): string {
  if (kind === "stopped") return `you stopped waiting for ${writer}`;
  if (overBudget) return `the conversation is too large for ${writer}`;
  if (refused !== undefined) return `${writer} wrote no summary: ${refused}`;
  return `the request to ${writer} failed`;
}

function namedModel(configured: string | undefined, session: SessionPort): NamedModel | undefined {
  try {
    const model = chooseModel(configured, session);
    return { key: `${model.provider}/${model.id}`, name: model.name };
  } catch {
    return configured === undefined ? undefined : { key: configured, name: configured.slice(configured.indexOf("/") + 1) };
  }
}

function listedModels(summarizer: ConfiguredSummarizer, session: SessionPort): NamedModel[] {
  return summarizerModels(summarizer).flatMap((configured) => namedModel(configured, session) ?? []);
}

async function effectiveSummarizer(session: SessionPort, agentDir: string): Promise<Summarizer> {
  const sessionProfile = getCurrentSessionProfile(session);
  if (sessionProfile === NATIVE_SESSION_PROFILE) return { mode: "native" };
  const config = await loadConfig(agentDir, session.cwd(), session.isProjectTrusted());
  if (sessionProfile !== undefined && !hasProfile(config, sessionProfile)) {
    throw new Error(
      `This session selected compaction profile ${JSON.stringify(sessionProfile)}, which is no longer configured. Run /compact-profile reset or choose another profile`,
    );
  }
  return resolveSummarizer(config, modelRefOf(session), selectionOf(session, sessionProfile));
}

async function chatModelSummarizer(session: SessionPort, agentDir: string): Promise<{ summarizer: ConfiguredSummarizer; listed: NamedModel[] | undefined }> {
  let plain: ConfiguredSummarizer = { mode: "same-model" };
  try {
    const resolved = await effectiveSummarizer(session, agentDir);
    if (resolved.mode === "native") return { summarizer: plain, listed: undefined };
    const { silenceTimeoutSeconds, modelSilenceTimeoutSeconds } = resolved;
    plain = {
      mode: "same-model",
      ...(silenceTimeoutSeconds === undefined ? {} : { silenceTimeoutSeconds }),
      ...(modelSilenceTimeoutSeconds === undefined ? {} : { modelSilenceTimeoutSeconds }),
    };
    if (!interceptsCompaction(resolved)) return { summarizer: plain, listed: undefined };
    return {
      summarizer: { ...plain, prompt: resolved.prompt, thinkingLevel: resolved.thinkingLevel },
      listed: resolved.mode === "specified" ? listedModels(resolved, session) : undefined,
    };
  } catch {
    return { summarizer: plain, listed: undefined };
  }
}

function withoutOldRecovery(event: SessionBeforeCompactEvent): SessionBeforeCompactEvent {
  const { previousSummary } = event.preparation;
  if (previousSummary === undefined) return event;
  return { ...event, preparation: { ...event.preparation, previousSummary: stripRecoveryBlocks(previousSummary) } };
}

const GENERIC_SUMMARIZER_LABEL = "configured summarizer";

function summarizerStatusDetail(session: SessionPort, configured: string | undefined): string {
  try {
    return chooseModel(configured, session).id;
  } catch {
    return GENERIC_SUMMARIZER_LABEL;
  }
}

function configErrorMessage(error: unknown): string {
  return readRejection(error).message.trim().replace(/\.$/, "") || "unknown configuration error";
}

async function runConfiguredSummary(
  event: SessionBeforeCompactEvent,
  session: SessionPort,
  summarizer: ConfiguredSummarizer,
  configured: string | undefined,
  adapter: CompactSummaryAdapter,
  piPrompt: boolean,
  skipped: readonly Skipped[],
  quiet: QuietNotice | undefined,
): Promise<CompactionResult> {
  const model = chooseModel(configured, session);
  const silenceSeconds = summarizer.modelSilenceTimeoutSeconds?.[`${model.provider}/${model.id}`]
    ?? summarizer.silenceTimeoutSeconds
    ?? DEFAULT_SETTINGS.attempts.silenceTimeoutSeconds;
  const request = { event: withoutOldRecovery(event), session: session.summarizer, model, silenceLimitMs: silenceSeconds * 1_000, quiet };
  const result = piPrompt
    ? await summarizeWithPiPrompt({ ...request, summarizer })
    : await adapter.summarize({ ...request, summarizer });
  validateResult(event, result);
  const writer = nameOf(model);
  const recovery = recoverySection({
    messages: compactedUserMessages(event.branchEntries, result.firstKeptEntryId),
    transcript: session.transcriptPath(),
    writer,
  });
  const summary = `${stripRecoveryBlocks(result.summary)}\n\n${recovery}`;
  return {
    ...result,
    summary,
    details: {
      ...(result.details && typeof result.details === "object" ? result.details : {}),
      writtenBy: writer,
      ...(skipped.length === 0 ? {} : { skipped: skipped.map((model) => reasonsOf([model])) }),
    },
  };
}

interface NoWriter {
  ok: false;
  last: Rejection;
  failed: NamedModel | undefined;
  skipped: Skipped[];
}

type ChainOutcome = { ok: true; compaction: CompactionResult; writer: NamedModel | undefined } | NoWriter;

interface Chain {
  event: SessionBeforeCompactEvent;
  session: SessionPort;
  summarizer: ConfiguredSummarizer;
  adapter: CompactSummaryAdapter;
  retries: number;
  piPrompt: boolean;
  announce: (configured: string | undefined) => void;
}

async function askInTurn({ event, session, summarizer, adapter, retries, piPrompt, announce }: Chain): Promise<ChainOutcome> {
  const models = summarizerModels(summarizer);
  const skipped: Skipped[] = [];
  const waiting = waitingFor(session);
  let attempt = FIRST_ATTEMPT;
  for (;;) {
    const configured = models[attempt.model];
    announce(configured);
    const after = attempt.model + 1;
    const next = after < models.length ? namedModel(models[after], session) : undefined;
    try {
      const quiet = waiting.ask(namedModel(configured, session), next);
      const compaction = await runConfiguredSummary(event, session, summarizer, configured, adapter, piPrompt, skipped, quiet);
      return { ok: true, compaction, writer: namedModel(configured, session) };
    } catch (error) {
      event.signal.throwIfAborted();
      const rejection = readRejection(error);
      const following = attemptAfter(attempt, rejection.kind, { models: models.length, retries });
      if (following?.model !== attempt.model) skipped.push({ model: namedModel(configured, session), reason: rejection.kind });
      if (following === undefined) return { ok: false, last: rejection, failed: skipped.at(-1)?.model, skipped };
      if (following.model === attempt.model) await pause(RETRY_PAUSE_MS, event.signal);
      attempt = following;
    } finally {
      waiting.end();
    }
  }
}

function nobodyWrote(outcome: NoWriter, listed: readonly NamedModel[]): Failure {
  return {
    reason: outcome.last.kind,
    failed: outcome.failed,
    listed,
    ...(outcome.skipped.length > 1 ? { noneWrote: outcome.skipped } : {}),
  };
}

function handoffReason(outcome: NoWriter, summarizer: ConfiguredSummarizer, session: SessionPort): string {
  if (outcome.skipped.length > 1) {
    const reasons = outcome.skipped.map(({ model, reason }) => headline(reason, model)).join("; ");
    return `${noneWroteWords(outcome.skipped.length)} (${reasons})`;
  }
  return failureReason(outcome.last, summarizerModels(summarizer)[0] ?? nameOf(session.model()));
}

function getCurrentSessionProfile(session: SessionPort): string | undefined {
  return getSessionProfile(session.customEntries());
}

async function setSessionProfile(args: string, command: CommandPort, agentDir: string): Promise<void> {
  const requested = args.trim();
  if (!requested) {
    command.notify("Usage: /compact-profile <native|profile-name|reset>", "info");
    return;
  }
  if (requested === "reset") {
    command.appendEntry(SESSION_PROFILE_ENTRY, { version: 1, profile: null });
    command.notify("Compaction profile override cleared; inherited settings apply.", "info");
    return;
  }
  if (requested === NATIVE_SESSION_PROFILE) {
    command.appendEntry(SESSION_PROFILE_ENTRY, { version: 1, profile: NATIVE_SESSION_PROFILE });
    command.notify("This session's compaction now uses Pi's native behavior.", "info");
    return;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(requested)) {
    command.notify("Profile names may contain letters, digits, dot, underscore, and hyphen.", "error");
    return;
  }
  try {
    const config = await loadConfig(agentDir, command.cwd(), command.isProjectTrusted());
    if (!hasProfile(config, requested)) throw new Error(`Unknown compaction profile ${JSON.stringify(requested)}`);
    command.appendEntry(SESSION_PROFILE_ENTRY, { version: 1, profile: requested });
    command.notify(`Compaction profile set for this session: ${requested}`, "info");
  } catch (error) {
    command.notify(`Could not set compaction profile: ${configErrorMessage(error)}`, "error");
  }
}

function describeIdle(policy: { afterIdleMinutes: number; minContextTokens: number } | undefined): string {
  return policy ? `on, after ${policy.afterIdleMinutes} min idle, at least ${policy.minContextTokens} context tokens` : "off";
}

function describeGlobalIdle(config: ConfigLayer["idle"]): string {
  if (!config || config.enabled === false) return "off";
  return describeIdle({
    afterIdleMinutes: config.afterIdleMinutes ?? DEFAULT_SETTINGS.idle.afterIdleMinutes,
    minContextTokens: config.minContextTokens ?? DEFAULT_SETTINGS.idle.minContextTokens,
  });
}

function idlePolicyFrom(config: LoadedConfig, session: SessionPort, sessionProfile: string | undefined): IdleCompactOptions | undefined {
  if (sessionProfile === NATIVE_SESSION_PROFILE) return undefined;
  if (sessionProfile !== undefined && !hasProfile(config, sessionProfile)) {
    throw new Error(`Unknown compaction profile ${JSON.stringify(sessionProfile)}`);
  }
  const idle = resolveIdle(config, modelRefOf(session), selectionOf(session, sessionProfile));
  return idle.enabled ? { afterIdleMinutes: idle.afterIdleMinutes, minContextTokens: idle.minContextTokens } : undefined;
}

async function runIdleCommand(args: string, session: SessionPort, agentDir: string): Promise<void> {
  const words: Array<string | undefined> = args.trim().split(/\s+/).filter(Boolean);
  const [action = "status", minutesArg, ...rest] = words;
  const usage = "Usage: /compact-idle [on [minutes]|off|status]";
  try {
    if (rest.length > 0 || (action !== "on" && minutesArg !== undefined)) {
      session.notify(usage, "error");
      return;
    }
    if (action === "on" || action === "off") {
      let minutes: number | undefined;
      if (minutesArg !== undefined) {
        minutes = Number(minutesArg);
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
          session.notify("Idle minutes must be a number from 1 to 1440.", "error");
          return;
        }
      }
      await updateUserIdleDefault(agentDir, (current) => ({
        ...(current ?? {}),
        enabled: action === "on",
        ...(minutes !== undefined ? { afterIdleMinutes: minutes } : {}),
      }));
    } else if (action !== "status") {
      session.notify(usage, "error");
      return;
    }
    const config = await loadConfig(agentDir, session.cwd(), session.isProjectTrusted());
    const sessionProfile = getCurrentSessionProfile(session);
    const model = modelRefOf(session);
    const effective = idlePolicyFrom(config, session, sessionProfile);
    const source = sessionProfile === NATIVE_SESSION_PROFILE ? "session profile native" : describeIdleSource(config, model, selectionOf(session, sessionProfile));
    const lines = [
      `Idle compaction for all chats: ${describeGlobalIdle(config.user.default?.idle)}.`,
      `This session (${model ? `${model.provider}/${model.modelId}` : "no model"}): ${describeIdle(effective)}${source ? `, set by ${source}` : ""}.`,
    ];
    if (action !== "status") lines.push("It applies from the end of the next turn.");
    session.notify(lines.join("\n"), "info");
  } catch (error) {
    session.notify(`Could not ${action === "status" ? "read" : "change"} idle compaction: ${configErrorMessage(error)}`, "error");
  }
}

export async function resolveIdlePolicy(agentDir: string, session: SessionPort): Promise<IdleCompactOptions | undefined> {
  const sessionProfile = getCurrentSessionProfile(session);
  const config = await loadConfig(agentDir, session.cwd(), session.isProjectTrusted());
  return idlePolicyFrom(config, session, sessionProfile);
}

export function createCompactor({ agentDir, adapter, idle }: CompactorOptions): Compactor {
  const status = createCompactStatusTracker();
  const failures = createCompactFailures(status);
  let piRun: (PiRun & { chat: NamedModel | undefined; listed?: readonly NamedModel[] | undefined; triedFirst?: readonly Skipped[] }) | undefined;
  let focus: string | undefined;
  let writtenModels: Pick<Failure, "failed" | "listed"> | undefined;
  let canceled: FailedCompaction | undefined;
  let automatic = false;
  const passToPi = (session: SessionPort, because?: string, listed?: readonly NamedModel[], triedFirst?: readonly Skipped[]): void => {
    status.clearOnNativePassThrough(session);
    piRun = {
      writer: nameOf(session.model()),
      chat: session.chatModel(),
      ...(because === undefined ? {} : { because }),
      ...(listed === undefined ? {} : { listed }),
      ...(triedFirst === undefined ? {} : { triedFirst }),
    };
  };
  const summarize = async (
    event: SessionBeforeCompactEvent,
    session: SessionPort,
    summarizer: ConfiguredSummarizer,
    trigger: CompactStatusReason,
    retries: number,
    piPrompt = false,
  ): Promise<ChainOutcome> =>
    askInTurn({
      event,
      session,
      summarizer,
      adapter,
      retries,
      piPrompt,
      announce: (configured) => status.begin(session, compactStatusLabel(trigger, summarizerStatusDetail(session, configured))),
    });
  const refuseStaleRequest = (
    event: SessionBeforeCompactEvent,
    session: SessionPort,
    listed: readonly NamedModel[] | undefined,
    settingsResolved = false,
  ): BeforeCompactDecision => {
    const standing = failures.standing();
    const repaired = settingsResolved && standing?.reason === "settings";
    const settingsReason: FailureReason = settingsResolved ? "settings-unblocked" : "settings";
    const aboutSettings = standing?.reason === "settings" || standing?.reason === "settings-unblocked";
    const failure = standing && aboutSettings ? { ...standing, reason: settingsReason } : standing;
    const detail = repaired
      ? "The compactor settings no longer block a retry. Nothing was compacted. Type /compact to try again."
      : "The models changed after you asked for that. Nothing was compacted.";
    if (failure) {
      canceled = {
        failure: listed === undefined ? failure : { ...failure, listed, triedFirst: undefined },
        automatic: false,
        instructions: event.customInstructions,
        detail,
      };
    } else {
      notifyPerson(session, detail, "info");
    }
    return { cancel: true };
  };
  const compactWithChatModel = async (event: SessionBeforeCompactEvent, session: SessionPort): Promise<BeforeCompactDecision> => {
    const { summarizer, listed } = await chatModelSummarizer(session, agentDir);
    try {
      const noSummaryModelSet = listed === undefined && !hasPrompt(summarizer);
      const outcome = await summarize(event, session, summarizer, "manual", 0, noSummaryModelSet);
      const chat = session.chatModel();
      if (outcome.ok) {
        writtenModels = { failed: chat, listed };
        return { compaction: outcome.compaction };
      }
      if (outcome.last.overBudget) {
        passToPi(session, failureReason(outcome.last, nameOf(session.model())), listed);
        return undefined;
      }
      canceled = {
        failure: { reason: outcome.last.kind, failed: chat, listed },
        automatic: false,
        instructions: event.customInstructions,
      };
      return { cancel: true };
    } catch {
      return STOPPED_BY_THE_PERSON;
    }
  };
  return {
    async beforeCompact(event, live) {
      const chatModelPiAlreadyFixed = live.model();
      const chatAlreadyFixed = live.chatModel();
      const session: SessionPort = { ...live, model: () => chatModelPiAlreadyFixed, chatModel: () => chatAlreadyFixed };
      const idleTriggered = idle.consumeIdleTrigger();
      const taken = failures.takeRequested();
      failures.compactionStarted();
      const requested: RequestedRun | undefined = event.reason === "manual" ? taken : undefined;
      automatic = idleTriggered || event.reason !== "manual";
      piRun = undefined;
      writtenModels = undefined;
      canceled = undefined;
      focus = event.customInstructions;
      status.clearWriter(session);
      if (requested?.once) {
        const shown = requested.advertised;
        const stale = shown.length > 0 && (chatAlreadyFixed === undefined || !shown.includes(chatAlreadyFixed.key));
        return stale ? refuseStaleRequest(event, session, undefined, await effectiveSummarizer(session, agentDir).then(() => true, () => false)) : compactWithChatModel(event, session);
      }
      let summarizer: Summarizer;
      try {
        summarizer = await effectiveSummarizer(session, agentDir);
      } catch (error) {
        status.clearOnNativePassThrough(session);
        if (!event.signal.aborted) {
          canceled = {
            failure: { reason: "settings" },
            automatic,
            instructions: event.customInstructions,
            detail: `Compaction profile configuration is invalid: ${configErrorMessage(error)}. Compaction was canceled. Fix the configuration, or type /compact-once to compact with this chat's model.`,
          };
        }
        return { cancel: true };
      }

      const listing = interceptsCompaction(summarizer) && summarizer.mode === "specified" ? summarizer : undefined;
      const chatOnly = chatAlreadyFixed ? [chatAlreadyFixed] : [];
      const asked = listing ? listing.models : chatOnly.map(({ key }) => key);
      if (requested && asked.some((key) => !requested.advertised.includes(key))) {
        const named = listing ? listedModels(listing, session) : chatOnly;
        return refuseStaleRequest(event, session, named, true);
      }

      if (!interceptsCompaction(summarizer)) {
        passToPi(session);
        return undefined;
      }

      try {
        const retries = summarizer.summaryRetries ?? DEFAULT_SETTINGS.attempts.summaryRetries;
        const outcome = await summarize(event, session, summarizer, idleTriggered ? "idle" : event.reason, retries);
        if (outcome.ok) {
          writtenModels = { failed: outcome.writer, listed: listedModels(summarizer, session) };
          return { compaction: outcome.compaction };
        }
        const listed = listedModels(summarizer, session);
        if (summarizer.failurePolicy === "native") {
          passToPi(session, handoffReason(outcome, summarizer, session), listed, outcome.skipped);
          return undefined;
        }
        canceled = { failure: nobodyWrote(outcome, listed), automatic, instructions: event.customInstructions };
        return { cancel: true };
      } catch {
        return STOPPED_BY_THE_PERSON;
      }
    },
    afterCompact(event, session) {
      idle.cancel();
      status.handleCompact(session);
      const droppedOneTime = failures.succeeded(session);
      canceled = undefined;
      const line = writerNotice({
        fromExtension: event.fromExtension,
        details: event.compactionEntry.details,
        chatModel: piRun?.writer ?? nameOf(session.model()),
        because: piRun?.because,
      });
      const notice = droppedOneTime ? `${line} This chat was compacted first, so the waiting one-time compaction was dropped.` : line;
      const fellBack = piRun?.because !== undefined || (event.fromExtension && skippedBy(event.compactionEntry.details) !== "");
      const level = fellBack ? "warning" : "info";
      piRun = undefined;
      if (session.mode() === "tui") status.showWriter(session, notice);
      else notifyPerson(session, notice, level);
    },
    afterCompactFailed(event, session, compact) {
      status.handleCompactFailed(session);
      failures.takeRequested();
      failures.compactionEnded();
      let failed = canceled;
      canceled = undefined;
      if (event.errorMessage !== undefined) {
        const unprompted = automatic || event.reason !== "manual";
        if (event.fromExtension) {
          failed = { failure: { reason: "unsaved", ...writtenModels }, automatic: unprompted, instructions: focus };
        } else if (piRun) {
          const reason = reasonFromPiError(event.errorMessage);
          failed = {
            failure: { reason, failed: piRun.chat, listed: piRun.listed, triedFirst: piRun.triedFirst },
            automatic: unprompted,
            instructions: focus,
          };
        }
      }
      piRun = undefined;
      if (failed) failures.report(session, compact, failed);
    },
    afterInput(session) {
      idle.cancel();
      status.clearWriter(session);
    },
    beforeReply() {
      idle.cancel();
      failures.replyStarted();
    },
    afterReply(compact) {
      failures.replyEnded(compact);
    },
    afterModelSelect(session) {
      idle.cancel();
      failures.chatModelChanged(session);
    },
    afterShutdown(session) {
      idle.cancel();
      failures.shutdown();
      status.clearWriter(session);
      status.handleShutdown(session);
    },
    profileCommand: (args, command) => setSessionProfile(args, command, agentDir),
    idleCommand: (args, session) => runIdleCommand(args, session, agentDir),
    onceCommand(args, session, compact) {
      failures.compactOnce(session, compact, args.trim() || undefined);
    },
  };
}
