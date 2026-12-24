import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactionResult, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describeIdleSource, hasProfile, resolveIdle, resolveSummarizer } from "../core/config-resolve.ts";
import type { LoadedConfig, ModelRef, Selection } from "../core/config-resolve.ts";
import { DEFAULT_SETTINGS } from "../core/config-schema.ts";
import type { ConfigLayer, Summarizer } from "../core/config-schema.ts";
import { getSessionProfile, NATIVE_SESSION_PROFILE, SESSION_PROFILE_ENTRY } from "../core/session-profile.ts";
import type { SessionProfileEntry } from "../core/session-profile.ts";
import { failureStatusLine, piFailureNotice, piFailureReason, UNSAVED_SUMMARY, unsavedNotice, writerNotice } from "../core/outcome.ts";
import type { PiRun } from "../core/outcome.ts";
import { compactedUserMessages, recoverySection, stripRecoveryBlocks } from "../core/recovery.ts";
import { compactStatusLabel } from "../core/status-labels.ts";
import { CompactInputBudgetError, hasPrompt, interceptsCompaction, MAX_REPLACEMENT_SUMMARY_CHARS, summarizerModel, SummaryRejected } from "../core/summary.ts";
import type { ConfiguredSummarizer } from "../core/summary.ts";
import { loadConfig, updateUserIdleDefault } from "../store/config-files.ts";
import { createCompactStatusTracker } from "./compact-status.ts";
import type { StatusPort } from "./compact-status.ts";
import { notifyPerson } from "./diagnostic.ts";
import type { ReportPort } from "./diagnostic.ts";
import type { IdleCompactOptions, IdleCompactScheduler, IdlePort } from "./idle-compact.ts";
import { summarizeWithPiPrompt } from "./summary-adapter.ts";
import type { CompactSummaryAdapter, SummarizerPort } from "./summary-adapter.ts";

export interface SessionPort extends ReportPort, StatusPort, IdlePort {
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
  fromExtension: boolean;
  errorMessage?: string | undefined;
}

export interface Compactor {
  beforeCompact(event: SessionBeforeCompactEvent, session: SessionPort): Promise<BeforeCompactDecision>;
  afterCompact(event: CompactedRun, session: SessionPort): void;
  afterCompactFailed(event: FailedRun, session: SessionPort): void;
  afterInput(session: SessionPort): void;
  afterShutdown(session: SessionPort): void;
  profileCommand(args: string, command: CommandPort): Promise<void>;
  idleCommand(args: string, session: SessionPort): Promise<void>;
}

function modelRefOf(session: SessionPort): ModelRef | undefined {
  const model = session.model();
  return model ? { provider: model.provider, modelId: model.id } : undefined;
}

function selectionOf(session: SessionPort, profile: string | undefined): Selection {
  return { sessionId: session.sessionId(), profile };
}

function chooseModel(summarizer: ConfiguredSummarizer, session: SessionPort): Model<Api> {
  const configured = summarizerModel(summarizer);
  if (configured === undefined) {
    const chat = session.model();
    if (!chat) throw new Error("No chat model is available for configured compaction");
    return chat;
  }
  const separator = configured.indexOf("/");
  const provider = configured.slice(0, separator);
  const modelId = configured.slice(separator + 1);
  const model = session.findModel(provider, modelId);
  if (!model) throw new SummaryRejected(`Configured compaction model ${JSON.stringify(configured)} is not available`, "it is not available");
  return model;
}

function validateResult(
  event: SessionBeforeCompactEvent,
  result: Awaited<ReturnType<typeof summarizeWithPiPrompt>>,
): void {
  if (!stripRecoveryBlocks(result.summary).trim()) throw new SummaryRejected("Compact summary was empty", "the reply was empty");
  if (result.firstKeptEntryId !== event.preparation.firstKeptEntryId) {
    throw new Error("Compact adapter changed firstKeptEntryId; refusing an unsafe compaction boundary");
  }
  if (result.tokensBefore !== event.preparation.tokensBefore) {
    throw new Error("Compact adapter changed tokensBefore; refusing an inconsistent compaction result");
  }
}

const VIRTUAL_MODEL_API = "pi-virtual";

function nameOf(model: Model<Api> | undefined): string {
  if (!model) return "an unknown model";
  const name = `${model.provider}/${model.id}`;
  return model.api === VIRTUAL_MODEL_API ? `the route ${name}` : name;
}

function failureReason(error: unknown, writer: string): string {
  if (error instanceof CompactInputBudgetError) return `the conversation is too large for ${writer}`;
  if (error instanceof SummaryRejected) return `${writer} wrote no summary: ${error.reason}`;
  return `the request to ${writer} failed`;
}

function withoutOldRecovery(event: SessionBeforeCompactEvent): SessionBeforeCompactEvent {
  const { previousSummary } = event.preparation;
  if (previousSummary === undefined) return event;
  return { ...event, preparation: { ...event.preparation, previousSummary: stripRecoveryBlocks(previousSummary) } };
}

const GENERIC_SUMMARIZER_LABEL = "configured summarizer";
const NATIVE_WAY_OUT = "To use Pi's own summary in this chat instead, type /compact-profile native, then /compact; /compact-profile reset restores inherited settings, so reselect any named profile.";

function summarizerStatusDetail(session: SessionPort, summarizer: ConfiguredSummarizer): string {
  try {
    return chooseModel(summarizer, session).id;
  } catch {
    return GENERIC_SUMMARIZER_LABEL;
  }
}

function configErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return message.trim() ? message.trim().replace(/\.$/, "") : "unknown configuration error";
}

async function runConfiguredSummary(
  event: SessionBeforeCompactEvent,
  session: SessionPort,
  summarizer: ConfiguredSummarizer,
  adapter: CompactSummaryAdapter,
): Promise<CompactionResult> {
  const model = chooseModel(summarizer, session);
  const request = { event: withoutOldRecovery(event), session: session.summarizer, model };
  const result = hasPrompt(summarizer)
    ? await adapter.summarize({ ...request, summarizer })
    : await summarizeWithPiPrompt({ ...request, summarizer });
  validateResult(event, result);
  const writer = nameOf(model);
  const recovery = recoverySection({
    messages: compactedUserMessages(event.branchEntries, result.firstKeptEntryId),
    transcript: session.transcriptPath(),
    writer,
  });
  const summary = `${stripRecoveryBlocks(result.summary)}\n\n${recovery}`;
  if (hasPrompt(summarizer) && summary.length > MAX_REPLACEMENT_SUMMARY_CHARS) {
    throw new SummaryRejected("Compact replacement summary exceeds the output limit", "the summary was over the length limit");
  }
  return {
    ...result,
    summary,
    details: { ...(result.details && typeof result.details === "object" ? result.details : {}), writtenBy: writer },
  };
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
  let piRun: PiRun | undefined;
  const passToPi = (session: SessionPort, because?: string): void => {
    status.clearOnNativePassThrough(session);
    piRun = { writer: nameOf(session.model()), ...(because === undefined ? {} : { because }) };
  };
  const reportFailure = (session: SessionPort, notice: string, why: string): void => {
    notifyPerson(session, notice);
    status.showFailure(session, failureStatusLine(why));
  };
  return {
    async beforeCompact(event, live) {
      const chatModelPiAlreadyFixed = live.model();
      const session: SessionPort = { ...live, model: () => chatModelPiAlreadyFixed };
      const idleTriggered = idle.consumeIdleTrigger();
      piRun = undefined;
      status.clearWriter(session);
      let summarizer: Summarizer;
      try {
        const sessionProfile = getCurrentSessionProfile(session);
        if (sessionProfile === NATIVE_SESSION_PROFILE) {
          passToPi(session);
          return undefined;
        }
        const config = await loadConfig(agentDir, session.cwd(), session.isProjectTrusted());
        if (sessionProfile !== undefined && !hasProfile(config, sessionProfile)) {
          throw new Error(
            `This session selected compaction profile ${JSON.stringify(sessionProfile)}, which is no longer configured. Run /compact-profile reset or choose another profile`,
          );
        }
        summarizer = resolveSummarizer(config, modelRefOf(session), selectionOf(session, sessionProfile));
      } catch (error) {
        status.clearOnNativePassThrough(session);
        if (!event.signal.aborted) {
          reportFailure(
            session,
            `Compaction profile configuration is invalid: ${configErrorMessage(error)}. Compaction was canceled. Fix the configuration, or run /compact-profile native to use Pi's native compaction in this session.`,
            "the settings are invalid",
          );
        }
        return { cancel: true };
      }

      if (!interceptsCompaction(summarizer)) {
        passToPi(session);
        return undefined;
      }

      status.begin(session, compactStatusLabel(idleTriggered ? "idle" : event.reason, summarizerStatusDetail(session, summarizer)));
      try {
        const compaction = await runConfiguredSummary(event, session, summarizer, adapter);
        return { compaction };
      } catch (error) {
        if (event.signal.aborted) return { cancel: true };
        const writer = summarizerModel(summarizer) ?? nameOf(session.model());
        const why = failureReason(error, writer);
        if (summarizer.failurePolicy === "native") {
          passToPi(session, why);
          return undefined;
        }
        const notice = error instanceof CompactInputBudgetError
          ? `Configured compaction input exceeds the selected summarizer's context budget (${writer}); no summary was stored. ${NATIVE_WAY_OUT}`
          : `Configured compaction could not produce a summary (${why}); compaction was canceled and the chat is unchanged. ${NATIVE_WAY_OUT} To make that automatic, set failurePolicy to native.`;
        reportFailure(session, notice, why);
        return { cancel: true };
      }
    },
    afterCompact(event, session) {
      idle.cancel();
      status.handleCompact(session);
      status.clearFailure(session);
      const notice = writerNotice({
        fromExtension: event.fromExtension,
        details: event.compactionEntry.details,
        chatModel: piRun?.writer ?? nameOf(session.model()),
        because: piRun?.because,
      });
      const level = piRun?.because === undefined ? "info" : "warning";
      piRun = undefined;
      if (session.mode() === "tui") status.showWriter(session, notice);
      else notifyPerson(session, notice, level);
    },
    afterCompactFailed(event, session) {
      status.handleCompactFailed(session);
      if (event.errorMessage !== undefined) {
        if (event.fromExtension) {
          reportFailure(session, unsavedNotice, UNSAVED_SUMMARY);
        } else if (piRun) {
          const why = piFailureReason(piRun, event.errorMessage);
          reportFailure(session, piFailureNotice(why), why);
        }
      }
      piRun = undefined;
    },
    afterInput(session) {
      idle.cancel();
      status.clearWriter(session);
    },
    afterShutdown(session) {
      idle.cancel();
      status.clearWriter(session);
      status.handleShutdown(session);
    },
    profileCommand: (args, command) => setSessionProfile(args, command, agentDir),
    idleCommand: (args, session) => runIdleCommand(args, session, agentDir),
  };
}
