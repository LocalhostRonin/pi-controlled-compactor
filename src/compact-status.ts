import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const COMPACT_STATUS_KEY = "pi-controlled-compactor";

export const AUTO_COMPACT_LABEL = "Auto compact";
export const MANUAL_COMPACT_LABEL = "Manual compact";
export const IDLE_COMPACT_LABEL = "Idle compact";

export type CompactStatusReason = "manual" | "threshold" | "overflow" | "idle";

export function compactStatusLabel(reason: CompactStatusReason, summarizerDetail: string): string {
  const prefix = reason === "idle" ? IDLE_COMPACT_LABEL : reason === "manual" ? MANUAL_COMPACT_LABEL : AUTO_COMPACT_LABEL;
  return `${prefix} (${summarizerDetail})`;
}

export function createCompactStatusTracker() {
  let active = false;

  const bestEffortTui = (context: ExtensionContext, run: (ui: ExtensionContext["ui"]) => void): void => {
    if (context.mode !== "tui") return;
    try {
      run(context.ui);
    } catch {
      return;
    }
  };

  const clear = (context: ExtensionContext): void => {
    if (!active) return;
    active = false;
    bestEffortTui(context, (ui) => ui.setStatus(COMPACT_STATUS_KEY, undefined));
  };

  return {
    begin(context: ExtensionContext, label: string): void {
      active = true;
      bestEffortTui(context, (ui) => ui.setStatus(COMPACT_STATUS_KEY, label));
    },
    clearOnNativePassThrough(context: ExtensionContext): void {
      clear(context);
    },
    handleCompact(context: ExtensionContext): void {
      clear(context);
    },
    handleCompactFailed(context: ExtensionContext): void {
      clear(context);
    },
    handleShutdown(context: ExtensionContext): void {
      clear(context);
    },
  };
}

export type CompactStatusTracker = ReturnType<typeof createCompactStatusTracker>;
