import { COMPACT_FAILURE_STATUS_KEY, COMPACT_STATUS_KEY } from "../core/status-labels.ts";
import { canTell } from "./diagnostic.ts";

export type RunMode = "tui" | "rpc" | "json" | "print";

export interface StatusPort {
  mode(): RunMode;
  hasUI(): boolean;
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, lines: string[] | undefined): void;
}

export function createCompactStatusTracker() {
  let active = false;

  const bestEffort = (draw: () => void): void => {
    try {
      draw();
    } catch {
      return;
    }
  };

  const bestEffortTui = (port: StatusPort, text: string | undefined): void => {
    if (port.mode() !== "tui") return;
    bestEffort(() => port.setStatus(COMPACT_STATUS_KEY, text));
  };

  const clear = (port: StatusPort): void => {
    if (!active) return;
    active = false;
    bestEffortTui(port, undefined);
  };

  let failureShown = false;
  const setFailure = (port: StatusPort, text: string | undefined): void => {
    failureShown = text !== undefined;
    bestEffort(() => {
      if (canTell(port)) port.setStatus(COMPACT_FAILURE_STATUS_KEY, text);
    });
  };

  let writerShown = false;
  const setWriter = (port: StatusPort, text: string | undefined): void => {
    writerShown = text !== undefined;
    bestEffort(() => port.setWidget(COMPACT_STATUS_KEY, text === undefined ? undefined : [text]));
  };

  return {
    showWriter: setWriter,
    clearWriter(port: StatusPort): void {
      if (writerShown) setWriter(port, undefined);
    },
    showFailure: setFailure,
    clearFailure(port: StatusPort): void {
      const hostMayKeepItAcrossReload = port.mode() === "rpc";
      if (failureShown || hostMayKeepItAcrossReload) setFailure(port, undefined);
    },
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
