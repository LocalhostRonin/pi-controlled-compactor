import type { Api, Model } from "@earendil-works/pi-ai";
import { ContextWindow } from "../core/context-window.ts";
import type { WindowReading } from "../core/context-window.ts";

export function readContextWindow(model: Pick<Model<Api>, "contextWindow"> | undefined): WindowReading {
  return ContextWindow.read(model?.contextWindow);
}
