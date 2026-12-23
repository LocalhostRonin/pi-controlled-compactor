export const COMPACT_STATUS_KEY = "pi-controlled-compactor";

export const COMPACT_FAILURE_STATUS_KEY = `${COMPACT_STATUS_KEY}:failed`;

export const AUTO_COMPACT_LABEL = "Auto compact";
export const MANUAL_COMPACT_LABEL = "Manual compact";
export const IDLE_COMPACT_LABEL = "Idle compact";

export type CompactStatusReason = "manual" | "threshold" | "overflow" | "idle";

export function compactStatusLabel(reason: CompactStatusReason, summarizerDetail: string): string {
  const prefix = reason === "idle" ? IDLE_COMPACT_LABEL : reason === "manual" ? MANUAL_COMPACT_LABEL : AUTO_COMPACT_LABEL;
  return `${prefix} (${summarizerDetail})`;
}
