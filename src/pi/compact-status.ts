import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COMPACT_STATUS_KEY } from "../core/status-labels.ts";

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
