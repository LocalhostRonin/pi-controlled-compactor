import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactionResult, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_IDLE_AFTER_MINUTES,
  DEFAULT_IDLE_MIN_CONTEXT_TOKENS,
  describeIdleSource,
  getSessionProfile,
  resolveIdleCompact,
  resolveProfile,
  SESSION_PROFILE_ENTRY,
} from "../core/config.ts";
import type { CompactProfile, IdleCompactConfig, IdleCompactOptions, SessionProfileEntry } from "../core/config.ts";
import { compactStatusLabel } from "../core/status-labels.ts";
import { CompactInputBudgetError, hasPrompt } from "../core/summary.ts";
import { loadProfileConfig, updateUserIdleDefault } from "../store/config-files.ts";
import { createCompactStatusTracker } from "./compact-status.ts";
import type { StatusPort } from "./compact-status.ts";
import { reportConfiguredFailure } from "./diagnostic.ts";
import type { ReportPort } from "./diagnostic.ts";
import type { IdleCompactScheduler, IdlePort } from "./idle-compact.ts";
import { summarizeWithPiPrompt } from "./summary-adapter.ts";
import type { CompactSummaryAdapter, PromptSummaryRequest, SummarizerPort } from "./summary-adapter.ts";

export interface SessionPort extends ReportPort, StatusPort, IdlePort {
  model(): Model<Api> | undefined;
  findModel(provider: string, modelId: string): Model<Api> | undefined;
  cwd(): string;
  isProjectTrusted(): boolean;
  customEntries(): readonly SessionProfileEntry[];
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

export interface Compactor {
  beforeCompact(event: SessionBeforeCompactEvent, session: SessionPort): Promise<BeforeCompactDecision>;
  afterCompact(session: SessionPort): void;
  afterCompactFailed(session: SessionPort): void;
  afterShutdown(session: SessionPort): void;
  profileCommand(args: string, command: CommandPort): Promise<void>;
  idleCommand(args: string, session: SessionPort): Promise<void>;
}

function activeChatModel(session: SessionPort): string | undefined {
  const model = session.model();
  return model ? `${model.provider}/${model.id}` : undefined;
}

function chooseModel(profile: CompactProfile, session: SessionPort): Model<Api> {
  if (!profile.model) {
    const chat = session.model();
    if (!chat) throw new Error("No chat model is available for configured compaction");
    return chat;
  }
  const separator = profile.model.indexOf("/");
  const provider = profile.model.slice(0, separator);
  const modelId = profile.model.slice(separator + 1);
  const model = session.findModel(provider, modelId);
  if (!model) throw new Error(`Configured compaction model ${JSON.stringify(profile.model)} is not available`);
  return model;
}

function validateResult(
  event: SessionBeforeCompactEvent,
  result: Awaited<ReturnType<typeof summarizeWithPiPrompt>>,
): void {
  if (!result.summary.trim()) throw new Error("Compact summary was empty");
  if (result.firstKeptEntryId !== event.preparation.firstKeptEntryId) {
    throw new Error("Compact adapter changed firstKeptEntryId; refusing an unsafe compaction boundary");
  }
  if (result.tokensBefore !== event.preparation.tokensBefore) {
    throw new Error("Compact adapter changed tokensBefore; refusing an inconsistent compaction result");
  }
}

const GENERIC_SUMMARIZER_LABEL = "configured summarizer";

function summarizerStatusDetail(session: SessionPort, profile: CompactProfile): string {
  try {
    return chooseModel(profile, session).id;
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
  profile: CompactProfile,
  adapter: CompactSummaryAdapter,
): Promise<Awaited<ReturnType<typeof summarizeWithPiPrompt>>> {
  let result: Awaited<ReturnType<typeof summarizeWithPiPrompt>>;
  if (hasPrompt(profile)) {
    const model = chooseModel(profile, session);
    const request: PromptSummaryRequest = { event, session: session.summarizer, model, profile };
    result = await adapter.summarize(request);
  } else {
    const model = chooseModel(profile, session);
    result = await summarizeWithPiPrompt({ event, session: session.summarizer, model, profile });
  }
  validateResult(event, result);
  return result;
}

function interceptsCompaction(profile: CompactProfile | undefined): profile is CompactProfile {
  return profile !== undefined && profile.mode !== "native" && (Boolean(profile.model) || Boolean(profile.prompt));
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
  if (requested === "native") {
    command.appendEntry(SESSION_PROFILE_ENTRY, { version: 1, profile: "native" });
    command.notify("This session's compaction now uses Pi's native behavior.", "info");
    return;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(requested)) {
    command.notify("Profile names may contain letters, digits, dot, underscore, and hyphen.", "error");
    return;
  }
  try {
    const config = await loadProfileConfig(agentDir, command.cwd(), command.isProjectTrusted());
    if (!config.project.profiles?.[requested] && !config.user.profiles?.[requested]) {
      throw new Error(`Unknown compaction profile ${JSON.stringify(requested)}`);
    }
    command.appendEntry(SESSION_PROFILE_ENTRY, { version: 1, profile: requested });
    command.notify(`Compaction profile set for this session: ${requested}`, "info");
  } catch (error) {
    command.notify(`Could not set compaction profile: ${configErrorMessage(error)}`, "error");
  }
}

function describeIdle(policy: { afterIdleMinutes: number; minContextTokens: number } | undefined): string {
  return policy ? `on, after ${policy.afterIdleMinutes} min idle, at least ${policy.minContextTokens} context tokens` : "off";
}

function describeGlobalIdle(config: IdleCompactConfig | undefined): string {
  if (!config || config.enabled === false) return "off";
  return describeIdle({
    afterIdleMinutes: config.afterIdleMinutes ?? DEFAULT_IDLE_AFTER_MINUTES,
    minContextTokens: config.minContextTokens ?? DEFAULT_IDLE_MIN_CONTEXT_TOKENS,
  });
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
    const config = await loadProfileConfig(agentDir, session.cwd(), session.isProjectTrusted());
    const sessionProfile = getCurrentSessionProfile(session);
    const chatModel = activeChatModel(session);
    const effective = resolveIdleCompact(config, chatModel, sessionProfile);
    const source = describeIdleSource(config, chatModel, sessionProfile);
    const lines = [
      `Idle compaction for all chats: ${describeGlobalIdle(config.user.default?.idleCompact)}.`,
      `This session (${chatModel ?? "no model"}): ${describeIdle(effective)}${source ? `, set by ${source}` : ""}.`,
    ];
    if (action !== "status") lines.push("It applies from the end of the next turn.");
    session.notify(lines.join("\n"), "info");
  } catch (error) {
    session.notify(`Could not ${action === "status" ? "read" : "change"} idle compaction: ${configErrorMessage(error)}`, "error");
  }
}

export async function resolveIdlePolicy(agentDir: string, session: SessionPort): Promise<IdleCompactOptions | undefined> {
  const sessionProfile = getCurrentSessionProfile(session);
  const config = await loadProfileConfig(agentDir, session.cwd(), session.isProjectTrusted());
  return resolveIdleCompact(config, activeChatModel(session), sessionProfile);
}

export function createCompactor({ agentDir, adapter, idle }: CompactorOptions): Compactor {
  const status = createCompactStatusTracker();
  return {
    async beforeCompact(event, session) {
      const idleTriggered = idle.consumeIdleTrigger();
      let profile: CompactProfile | undefined;
      try {
        const sessionProfile = getCurrentSessionProfile(session);
        if (sessionProfile === "native") {
          status.clearOnNativePassThrough(session);
          return undefined;
        }
        const config = await loadProfileConfig(agentDir, session.cwd(), session.isProjectTrusted());
        profile = resolveProfile(config, activeChatModel(session), sessionProfile);
      } catch (error) {
        status.clearOnNativePassThrough(session);
        if (!event.signal.aborted) {
          reportConfiguredFailure(
            session,
            `Compaction profile configuration is invalid: ${configErrorMessage(error)}. Compaction was canceled. Fix the configuration, or run /compact-profile native to use Pi's native compaction in this session.`,
          );
        }
        return { cancel: true };
      }

      if (!interceptsCompaction(profile)) {
        status.clearOnNativePassThrough(session);
        return undefined;
      }

      status.begin(session, compactStatusLabel(idleTriggered ? "idle" : event.reason, summarizerStatusDetail(session, profile)));
      try {
        const compaction = await runConfiguredSummary(event, session, profile, adapter);
        return { compaction };
      } catch (error) {
        if (event.signal.aborted) return { cancel: true };
        if (profile.failurePolicy === "native") {
          reportConfiguredFailure(
            session,
            "Configured compaction could not produce a summary; using Pi's native summarizer because failurePolicy is native.",
            "warning",
          );
          return undefined;
        }
        const message = error instanceof CompactInputBudgetError
          ? "Configured compaction input exceeds the selected summarizer's context budget; no summary was stored."
          : "Configured compaction could not produce a summary; compaction was canceled instead of silently using Pi's native summarizer. Set failurePolicy to native to opt in to that fallback.";
        reportConfiguredFailure(session, message);
        return { cancel: true };
      }
    },
    afterCompact(session) {
      idle.cancel();
      status.handleCompact(session);
    },
    afterCompactFailed(session) {
      status.handleCompactFailed(session);
    },
    afterShutdown(session) {
      idle.cancel();
      status.handleShutdown(session);
    },
    profileCommand: (args, command) => setSessionProfile(args, command, agentDir),
    idleCommand: (args, session) => runIdleCommand(args, session, agentDir),
  };
}
