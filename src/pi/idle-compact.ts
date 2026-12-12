import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IdleCompactOptions } from "../core/config.ts";

export interface IdleCompactSchedulerOptions {
  resolve(context: ExtensionContext): Promise<IdleCompactOptions | undefined>;
  report(context: ExtensionContext, message: string, level: "info" | "warning"): void;
}

const MAX_REPORTED_ERROR_CHARS = 300;

const isFailClosedCancellation = (error: Error): boolean => /cancel/i.test(error.message);

const exitsAfterItsPrompt = (context: ExtensionContext): boolean => context.mode === "print" || context.mode === "json";

const unrefSoProcessCanExit = (timer: ReturnType<typeof setTimeout>): void => {
  (timer as { unref?: () => void }).unref?.();
};

export function createIdleCompactScheduler(options: IdleCompactSchedulerOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pendingIdleCompact = false;

  const cancel = (): void => {
    generation++;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const fire = (context: ExtensionContext, policy: IdleCompactOptions): void => {
    timer = undefined;
    try {
      if (!context.isIdle() || context.hasPendingMessages()) return;
      const usage = context.getContextUsage();
      if (!usage || usage.tokens === null || usage.tokens < policy.minContextTokens) return;
      pendingIdleCompact = true;
      options.report(
        context,
        `Idle for ${policy.afterIdleMinutes} min; the prompt cache is likely cold. Compacting ${usage.tokens} context tokens before the next turn.`,
        "info",
      );
      context.compact({
        onComplete: () => {
          pendingIdleCompact = false;
        },
        onError: (error) => {
          pendingIdleCompact = false;
          if (isFailClosedCancellation(error)) return;
          options.report(context, `Idle compaction failed: ${error.message.slice(0, MAX_REPORTED_ERROR_CHARS)}`, "warning");
        },
      });
    } catch {
      pendingIdleCompact = false;
    }
  };

  return {
    async schedule(context: ExtensionContext): Promise<void> {
      cancel();
      const scheduled = generation;
      let policy: IdleCompactOptions | undefined;
      try {
        if (exitsAfterItsPrompt(context)) return;
        policy = await options.resolve(context);
      } catch {
        return;
      }
      if (!policy || scheduled !== generation) return;
      timer = setTimeout(() => fire(context, policy), policy.afterIdleMinutes * 60_000);
      unrefSoProcessCanExit(timer);
    },
    cancel,
    consumeIdleTrigger(): boolean {
      const value = pendingIdleCompact;
      pendingIdleCompact = false;
      return value;
    },
  };
}

export type IdleCompactScheduler = ReturnType<typeof createIdleCompactScheduler>;
