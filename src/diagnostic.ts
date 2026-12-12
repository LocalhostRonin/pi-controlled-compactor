import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function reportConfiguredFailure(context: ExtensionContext, message: string, level: "error" | "warning" | "info" = "error"): void {
  try {
    if (context.hasUI) context.ui.notify(message, level);
    else console.error(`[pi-controlled-compactor] ${message}`);
  } catch {
    // Diagnostics must not turn a fail-closed cancellation into an implicit native fallback.
  }
}
