export type ReportLevel = "error" | "warning" | "info";

export interface ReportPort {
  hasUI(): boolean;
  notify(message: string, level: ReportLevel): void;
}

export function reportConfiguredFailure(port: ReportPort, message: string, level: ReportLevel = "error"): void {
  try {
    if (port.hasUI()) port.notify(message, level);
    else console.error(`[pi-controlled-compactor] ${message}`);
  } catch {
    return;
  }
}
