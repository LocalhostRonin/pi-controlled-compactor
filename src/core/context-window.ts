export type WindowReading = { kind: "known"; window: ContextWindow } | { kind: "unknown" };

export class ContextWindow {
  readonly #tokens: number;

  private constructor(tokens: number) {
    this.#tokens = tokens;
  }

  static read(raw: unknown): WindowReading {
    const tokens = typeof raw === "number" ? Math.floor(raw) : Number.NaN;
    return Number.isSafeInteger(tokens) && tokens > 0 ? { kind: "known", window: new ContextWindow(tokens) } : { kind: "unknown" };
  }

  static tokensOf(window: ContextWindow): number {
    return window.#tokens;
  }
}
