import { COMPACT_STATUS_KEY } from "../core/status-labels.ts";

export type RunMode = "tui" | "rpc" | "json" | "print";

export interface StatusPort {
  mode(): RunMode;
  setStatus(key: string, text: string | undefined): void;
}

export function createCompactStatusTracker() {
  let active = false;

  const bestEffortTui = (port: StatusPort, text: string | undefined): void => {
    if (port.mode() !== "tui") return;
    try {
      port.setStatus(COMPACT_STATUS_KEY, text);
    } catch {
      return;
    }
  };

  const clear = (port: StatusPort): void => {
    if (!active) return;
    active = false;
    bestEffortTui(port, undefined);
  };

  return {
    begin(port: StatusPort, label: string): void {
      active = true;
      bestEffortTui(port, label);
    },
    clearOnNativePassThrough(port: StatusPort): void {
      clear(port);
    },
    handleCompact(port: StatusPort): void {
      clear(port);
    },
    handleCompactFailed(port: StatusPort): void {
      clear(port);
    },
    handleShutdown(port: StatusPort): void {
      clear(port);
    },
  };
}

export type CompactStatusTracker = ReturnType<typeof createCompactStatusTracker>;
