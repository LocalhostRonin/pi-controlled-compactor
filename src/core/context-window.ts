export type WindowReading = { kind: "known"; window: ContextWindow } | { kind: "unknown" };

const isWindowSize = (tokens: number): boolean => Number.isSafeInteger(tokens) && tokens > 0;

export class ContextWindow {
  readonly #tokens: number;

  private constructor(tokens: number) {
    if (!isWindowSize(tokens)) throw new TypeError("a ContextWindow holds a positive whole number of tokens");
    this.#tokens = tokens;
    Object.freeze(this);
  }

  static read(raw: unknown): WindowReading {
    const tokens = typeof raw === "number" ? Math.floor(raw) : Number.NaN;
    return isWindowSize(tokens) ? { kind: "known", window: new ContextWindow(tokens) } : { kind: "unknown" };
  }

  static tokensOf(window: ContextWindow): number {
    return window.#tokens;
  }

  [Symbol.toPrimitive](): never {
    throw new TypeError("read a ContextWindow with ContextWindow.tokensOf");
  }

  static {
    Object.freeze(this.prototype);
    Object.freeze(this);
  }
}
