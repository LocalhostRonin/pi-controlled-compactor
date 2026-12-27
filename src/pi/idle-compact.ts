import type { ResolvedIdle } from "../core/config-resolve.ts";
import type { RunMode } from "./compact-status.ts";

export type IdleCompactOptions = Pick<ResolvedIdle, "afterIdleMinutes" | "minContextTokens">;

export interface IdlePort {
  mode(): RunMode;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  getContextUsage(): { readonly tokens: number | null } | undefined;
}

export interface CompactRequest {
  customInstructions?: string;
  onComplete(): void;
  onError(error: Error): void;
}

export type CompactCapability = (request: CompactRequest) => void;

export interface IdleCompactSchedulerOptions<Session extends IdlePort> {
  resolve(session: Session): Promise<IdleCompactOptions | undefined>;
  report(session: Session, message: string, level: "info" | "warning"): void;
}

export interface IdleCompactScheduler<Session extends IdlePort> {
  schedule(session: Session, requestCompaction: CompactCapability): Promise<void>;
  cancel(): void;
  consumeIdleTrigger(): boolean;
}

const MAX_REPORTED_ERROR_CHARS = 300;

const isFailClosedCancellation = (error: Error): boolean => /cancel/i.test(error.message);

const exitsAfterItsPrompt = (session: IdlePort): boolean => session.mode() === "print" || session.mode() === "json";

const unrefSoProcessCanExit = (timer: ReturnType<typeof setTimeout>): void => {
  (timer as { unref?: () => void }).unref?.();
};

export class SilentModelError extends Error {
  constructor() {
    super("The summary model sent nothing within the silence limit");
    this.name = "SilentModelError";
  }
}

export class StoppedWaitingError extends Error {
  constructor() {
    super("The person stopped waiting for the summary model");
    this.name = "StoppedWaitingError";
  }
}

export interface QuietNotice {
  afterMs: number;
  tell(stopWaiting: () => void): () => void;
}

export interface SilenceWatch {
  signal: AbortSignal;
  heard(): void;
  until<T>(reading: () => Promise<T>): Promise<T>;
}

export function watchSilence(limitMs: number, stop: AbortSignal, quiet?: QuietNotice): SilenceWatch {
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let withdraw: (() => void) | undefined;
  let over = false;
  let stoppedByPerson = false;
  const given = new Promise<never>((_resolve, reject) => {
    const give = (): void => reject(stoppedByPerson ? new StoppedWaitingError() : new SilentModelError());
    request.signal.addEventListener("abort", give, { once: true });
  });
  const end = (): void => {
    over = true;
    clearTimeout(timer);
    clearTimeout(quietTimer);
    stop.removeEventListener("abort", abandon);
    withdraw?.();
    withdraw = undefined;
  };
  const abandon = (): void => {
    end();
    request.abort();
  };
  const stopWaiting = (): void => {
    stoppedByPerson = true;
    abandon();
  };
  const heard = (): void => {
    if (over) return;
    clearTimeout(timer);
    timer = setTimeout(abandon, limitMs);
    if (!quiet) return;
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      withdraw ??= quiet.tell(stopWaiting);
    }, quiet.afterMs);
  };
  given.catch(() => undefined);
  if (stop.aborted) abandon();
  else {
    stop.addEventListener("abort", abandon, { once: true });
    heard();
  }
  return {
    signal: request.signal,
    heard,
    until<T>(reading: () => Promise<T>): Promise<T> {
      return Promise.race([given, reading()])
        .catch((error: unknown) => {
          stop.throwIfAborted();
          throw error;
        })
        .finally(end);
    },
  };
}

export function pause(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stopped = (): void => {
      clearTimeout(timer);
      reject(new Error("Stopped"));
    };
    const timer = setTimeout(() => {
      stop.removeEventListener("abort", stopped);
      resolve();
    }, ms);
    stop.addEventListener("abort", stopped, { once: true });
  });
}

export function createIdleCompactScheduler<Session extends IdlePort>(options: IdleCompactSchedulerOptions<Session>): IdleCompactScheduler<Session> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pendingIdleCompact = false;

  const cancel = (): void => {
    generation++;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const fire = (session: Session, requestCompaction: CompactCapability, policy: IdleCompactOptions): void => {
    timer = undefined;
    try {
      if (!session.isIdle() || session.hasPendingMessages()) return;
      const usage = session.getContextUsage();
      if (!usage || usage.tokens === null || usage.tokens < policy.minContextTokens) return;
      pendingIdleCompact = true;
      options.report(
        session,
        `Idle for ${policy.afterIdleMinutes} min; the prompt cache is likely cold. Compacting ${usage.tokens} context tokens before the next turn.`,
        "info",
      );
      requestCompaction({
        onComplete: () => {
          pendingIdleCompact = false;
        },
        onError: (error) => {
          const hookNeverRan = pendingIdleCompact;
          pendingIdleCompact = false;
          if (!hookNeverRan || isFailClosedCancellation(error)) return;
          options.report(session, `Idle compaction failed: ${error.message.slice(0, MAX_REPORTED_ERROR_CHARS)}`, "warning");
        },
      });
    } catch {
      pendingIdleCompact = false;
    }
  };

  return {
    async schedule(session: Session, requestCompaction: CompactCapability): Promise<void> {
      cancel();
      const scheduled = generation;
      let policy: IdleCompactOptions | undefined;
      try {
        if (exitsAfterItsPrompt(session)) return;
        policy = await options.resolve(session);
      } catch {
        return;
      }
      if (!policy || scheduled !== generation) return;
      timer = setTimeout(() => fire(session, requestCompaction, policy), policy.afterIdleMinutes * 60_000);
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
