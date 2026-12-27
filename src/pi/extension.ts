import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCompactor, resolveIdlePolicy } from "./compactor.ts";
import type { CommandPort, SessionPort } from "./compactor.ts";
import { notifyPerson } from "./diagnostic.ts";
import { createIdleCompactScheduler } from "./idle-compact.ts";
import type { CompactCapability } from "./idle-compact.ts";
import { promptSummaryAdapter } from "./summary-adapter.ts";
import type { CompactSummaryAdapter, SummarizerPort } from "./summary-adapter.ts";

export interface ControlledCompactorOptions {
  agentDir?: string;
}

export function summarizerPortOf(context: ExtensionContext): SummarizerPort {
  return {
    thinkingLevel: () => context.thinkingLevel,
    streamSimple: (model, request, options) => context.modelRegistry.streamSimple(model, request, options),
  };
}

export function sessionPortOf(context: ExtensionContext): SessionPort {
  return {
    hasUI: () => context.hasUI,
    notify: (message, level) => {
      context.ui.notify(message, level);
    },
    mode: () => context.mode,
    setStatus: (key, text) => {
      context.ui.setStatus(key, text);
    },
    setWidget: (key, lines) => {
      context.ui.setWidget(key, lines);
    },
    openWindow: (lines, onInput) => {
      let finish: (() => void) | undefined;
      let closed = false;
      const close = (): void => {
        closed = true;
        finish?.();
      };
      context.ui.custom<undefined>((_tui, _theme, _keys, done) => {
        finish = () => done(undefined);
        if (closed) finish();
        return {
          render: (width) => lines.map((line) => line.slice(0, width)),
          handleInput: (data) => onInput(data, close),
          invalidate: () => undefined,
        };
      }).catch(() => undefined);
      return close;
    },
    isIdle: () => context.isIdle(),
    hasPendingMessages: () => context.hasPendingMessages(),
    getContextUsage: () => context.getContextUsage(),
    model: () => context.model,
    findModel: (provider, modelId) => context.modelRegistry.find(provider, modelId),
    cwd: () => context.cwd,
    sessionId: () => context.sessionManager.getSessionId(),
    isProjectTrusted: () => context.isProjectTrusted(),
    customEntries: () => context.sessionManager.getBranch().filter((entry) => entry.type === "custom"),
    transcriptPath: () => context.sessionManager.getSessionFile(),
    summarizer: summarizerPortOf(context),
    chatModel: () => context.model && { key: `${context.model.provider}/${context.model.id}`, name: context.model.name },
    choose: (title, options) => context.ui.select(title, options),
  };
}

export function commandPortOf(context: ExtensionCommandContext, pi: ExtensionAPI): CommandPort {
  return {
    ...sessionPortOf(context),
    appendEntry: (customType, data) => {
      pi.appendEntry(customType, data);
    },
  };
}

export function compactCapabilityOf(context: ExtensionContext): CompactCapability {
  return (request) => {
    context.compact(request);
  };
}

export function registerControlledCompactor(
  pi: ExtensionAPI,
  adapter: CompactSummaryAdapter = promptSummaryAdapter,
  options: ControlledCompactorOptions = {},
): void {
  const agentDir = options.agentDir ?? getAgentDir();
  const idle = createIdleCompactScheduler<SessionPort>({
    resolve: (session) => resolveIdlePolicy(agentDir, session),
    report: notifyPerson,
  });
  const compactor = createCompactor({ agentDir, adapter, idle });

  pi.on("session_before_compact", (event, context) => compactor.beforeCompact(event, sessionPortOf(context)));
  pi.on("session_compact", (event, context) => compactor.afterCompact(event, sessionPortOf(context)));
  pi.on("session_compact_failed", (event, context) =>
    compactor.afterCompactFailed(event, sessionPortOf(context), compactCapabilityOf(context)));
  pi.on("session_shutdown", (_event, context) => compactor.afterShutdown(sessionPortOf(context)));

  pi.on("agent_end", (_event, context) => idle.schedule(sessionPortOf(context), compactCapabilityOf(context)));
  pi.on("agent_start", () => compactor.beforeReply());
  pi.on("input", (_event, context) => {
    compactor.afterInput(sessionPortOf(context));
  });
  pi.on("agent_settled", (_event, context) => compactor.afterReply(compactCapabilityOf(context)));
  pi.on("model_select", (_event, context) => compactor.afterModelSelect(sessionPortOf(context)));

  pi.registerCommand("compact-profile", {
    description: "Set or clear the current session's controlled-compactor profile",
    handler: async (args, context) => compactor.profileCommand(args, commandPortOf(context, pi)),
  });

  pi.registerCommand("compact-once", {
    description: "Compact this chat once with its own model. Changes no setting",
    handler: (args, context) => {
      compactor.onceCommand(args, sessionPortOf(context), compactCapabilityOf(context));
      return Promise.resolve();
    },
  });

  pi.registerCommand("compact-idle", {
    description: "Turn idle (cold-cache) compaction on or off for all chats, or show its status",
    getArgumentCompletions: (prefix) => [
      { value: "on", label: "on", description: "Turn on for all chats; optionally add minutes, e.g. on 60" },
      { value: "off", label: "off", description: "Turn off for all chats" },
      { value: "status", label: "status", description: "Show the global and this session's setting" },
    ].filter((item) => item.value.startsWith(prefix.trim())),
    handler: async (args, context) => compactor.idleCommand(args, sessionPortOf(context)),
  });
}

export default function (pi: ExtensionAPI): void {
  registerControlledCompactor(pi);
}
