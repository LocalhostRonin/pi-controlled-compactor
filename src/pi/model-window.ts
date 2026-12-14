import type { Api, Model } from "@earendil-works/pi-ai";
import type { ContextWindow } from "../core/config-resolve.ts";

export type WindowReading = { kind: "known"; window: ContextWindow } | { kind: "unknown" };

const isContextWindow = (tokens: number): tokens is ContextWindow => Number.isSafeInteger(tokens) && tokens > 0;

export function readContextWindow(model: Pick<Model<Api>, "contextWindow"> | undefined): WindowReading {
  const tokens = Math.floor(model?.contextWindow ?? Number.NaN);
  return isContextWindow(tokens) ? { kind: "known", window: tokens } : { kind: "unknown" };
}
