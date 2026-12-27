import type { NamedModel } from "../core/failure.ts";
import type { StatusPort } from "./compact-status.ts";
import type { QuietNotice } from "./idle-compact.ts";

export const WAITING_KEY = "Summary model";

export const OFFER_TO_STOP_AFTER_MS = 60_000;

export interface WaitingPort extends StatusPort {
  openWindow(lines: string[], onInput: (data: string, close: () => void) => void): () => void;
}

const ENTER = new Set(["\r", "\n"]);
const ESCAPE = "\x1b";

export function waitingFor(port: WaitingPort) {
  const offered = new Set<string>();
  const shown = port.mode() === "rpc";
  let named = false;

  const bestEffort = (draw: () => void): void => {
    try {
      draw();
    } catch {
      return;
    }
  };

  const offer = (model: NamedModel, next: NamedModel | undefined): QuietNotice => ({
    afterMs: OFFER_TO_STOP_AFTER_MS,
    tell(stopWaiting) {
      if (offered.has(model.key)) return () => undefined;
      offered.add(model.key);
      let withdraw: (() => void) | undefined;
      bestEffort(() => {
        withdraw = port.openWindow(
          [
            `${model.name} has sent nothing for a minute.`,
            "",
            next ? `Enter  stop waiting and ask ${next.name}` : "Enter  stop waiting (no other model is left to ask)",
            "Esc    keep waiting and close this window",
          ],
          (data, close) => {
            if (ENTER.has(data)) stopWaiting();
            if (ENTER.has(data) || data === ESCAPE) close();
          },
        );
      });
      return () => bestEffort(() => withdraw?.());
    },
  });

  return {
    ask(model: NamedModel | undefined, next: NamedModel | undefined): QuietNotice | undefined {
      if (!shown || !model) return undefined;
      named = true;
      bestEffort(() => port.setWidget(WAITING_KEY, [`Waiting for ${model.name} to write the summary.`]));
      return offer(model, next);
    },
    end(): void {
      if (!named) return;
      named = false;
      bestEffort(() => port.setWidget(WAITING_KEY, undefined));
    },
  };
}
