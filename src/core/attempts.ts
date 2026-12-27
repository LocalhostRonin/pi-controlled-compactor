import type { FailureReason } from "./failure.ts";

export interface Attempt {
  model: number;
  retried: number;
}

export interface AttemptLimits {
  models: number;
  retries: number;
}

export const FIRST_ATTEMPT: Attempt = { model: 0, retried: 0 };

export const RETRY_PAUSE_MS = 1_000;

function mayAnswerIfAskedAgain(reason: FailureReason): boolean {
  switch (reason) {
    case "unreachable":
    case "errored":
    case "cut":
      return true;
    case "silent":
    case "stopped":
    case "limit":
    case "credit":
    case "large":
    case "sign-in":
    case "missing":
    case "unsaved":
    case "settings":
    case "settings-unblocked":
      return false;
  }
}

export function attemptAfter(failed: Attempt, reason: FailureReason, limits: AttemptLimits): Attempt | undefined {
  if (mayAnswerIfAskedAgain(reason) && failed.retried < limits.retries) return { model: failed.model, retried: failed.retried + 1 };
  const model = failed.model + 1;
  return model < limits.models ? { model, retried: 0 } : undefined;
}
