import type { RunMode } from "./compact-status.ts";

export type ReportLevel = "error" | "warning" | "info";

export const canTell = (port: { mode(): RunMode; hasUI(): boolean }): boolean =>
  port.mode() !== "print" && port.mode() !== "json" && port.hasUI();

export interface ReportPort {
  mode(): RunMode;
  hasUI(): boolean;
  notify(message: string, level: ReportLevel): void;
}

export function notifyPerson(port: ReportPort, message: string, level: ReportLevel = "error"): void {
  try {
    if (canTell(port)) port.notify(message, level);
  } catch {
    return;
  }
}
