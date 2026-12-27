import { failureWords, NOT_NOW } from "../core/failure.ts";
import type { Failure, FailureWords, NamedModel } from "../core/failure.ts";
import type { CompactStatusTracker, StatusPort } from "./compact-status.ts";
import { canTell, notifyPerson } from "./diagnostic.ts";
import type { ReportPort } from "./diagnostic.ts";
import type { CompactCapability } from "./idle-compact.ts";

export const FAILURE_NOTE_KEY = "Compaction";

export interface FailurePort extends ReportPort, StatusPort {
  choose(title: string, options: string[]): Promise<string | undefined>;
  isIdle(): boolean;
  chatModel(): NamedModel | undefined;
}

export interface FailedCompaction {
  failure: Failure;
  automatic: boolean;
  instructions?: string | undefined;
  detail?: string | undefined;
}

export interface RequestedRun {
  once: boolean;
  instructions: string | undefined;
  advertised: readonly string[];
}

const keysOf = (models: readonly (NamedModel | undefined)[]): string[] => models.flatMap((model) => (model ? [model.key] : []));

export function createCompactFailures(status: CompactStatusTracker) {
  let standing: Failure | undefined;
  let alerted = false;
  let noteShown = false;
  let successes = 0;
  let closed = false;
  let replying = false;
  let compacting = false;
  let armed: RequestedRun | undefined;
  let waiting: RequestedRun | undefined;

  const setNote = (port: FailurePort, lines: string[] | undefined): void => {
    noteShown = lines !== undefined;
    try {
      port.setWidget(FAILURE_NOTE_KEY, lines);
    } catch {
      return;
    }
  };

  const wordsNow = (port: FailurePort): FailureWords | undefined => standing && failureWords(standing, port.chatModel());

  const draw = (port: FailurePort): void => {
    const words = wordsNow(port);
    if (!words) return;
    status.showFailure(port, words.footer);
    setNote(port, words.note);
  };

  const start = (compact: CompactCapability, run: RequestedRun): void => {
    armed = run;
    compact({
      ...(run.instructions === undefined ? {} : { customInstructions: run.instructions }),
      onComplete: () => undefined,
      onError: () => {
        if (armed === run) armed = undefined;
      },
    });
  };

  const request = (port: FailurePort, compact: CompactCapability, run: RequestedRun): void => {
    if (port.isIdle()) {
      start(compact, run);
      return;
    }
    if (!replying || compacting) {
      notifyPerson(port, `Pi is busy. Type ${run.once ? "/compact-once" : "/compact"} when it finishes.`, "info");
      return;
    }
    waiting = run;
    notifyPerson(port, "Compaction starts when this reply ends.", "info");
  };

  const offer = async (port: FailurePort, compact: CompactCapability, failure: Failure, instructions: string | undefined): Promise<void> => {
    const chat = port.chatModel();
    const words = failureWords(failure, chat);
    status.showFailure(port, words.footer);
    const boxIsLostOnHostReload = port.mode() === "rpc";
    setNote(port, boxIsLostOnHostReload ? words.note : undefined);
    const offeredAt = successes;
    const once = words.once === undefined ? [] : [words.once];
    const options = words.again === undefined ? [NOT_NOW, ...once] : [words.again, ...once, NOT_NOW];
    const picked = await port.choose(words.boxTitle, options);
    if (closed) return;
    const chose = picked !== undefined && picked !== NOT_NOW && options.includes(picked);
    if (successes !== offeredAt) {
      if (chose) notifyPerson(port, "This chat is already compacted. Nothing was done.", "info");
      return;
    }
    draw(port);
    if (!chose) return;
    const isOnce = picked === words.once;
    const named = isOnce ? [chat] : (failure.listed ?? [failure.failed]);
    request(port, compact, { once: isOnce, instructions, advertised: keysOf(named) });
  };

  return {
    report(port: FailurePort, compact: CompactCapability, { failure, automatic, instructions, detail }: FailedCompaction): void {
      standing = failure;
      if (!canTell(port)) return;
      if (automatic) {
        const firstSinceSuccess = !alerted;
        alerted = true;
        draw(port);
        if (firstSinceSuccess) notifyPerson(port, detail ?? failureWords(failure, port.chatModel()).alert);
        return;
      }
      if (detail !== undefined) notifyPerson(port, detail);
      offer(port, compact, failure, instructions).catch(() => {
        draw(port);
      });
    },
    compactOnce(port: FailurePort, compact: CompactCapability, instructions: string | undefined): void {
      request(port, compact, { once: true, instructions, advertised: keysOf([port.chatModel()]) });
    },
    takeRequested(): RequestedRun | undefined {
      const run = armed;
      armed = undefined;
      return run;
    },
    standing: (): Failure | undefined => standing,
    compactionStarted(): void {
      compacting = true;
    },
    compactionEnded(): void {
      compacting = false;
    },
    succeeded(port: FailurePort): boolean {
      compacting = false;
      successes++;
      standing = undefined;
      alerted = false;
      const droppedOneTime = waiting?.once === true;
      waiting = undefined;
      armed = undefined;
      const hostMayKeepItAcrossReload = port.mode() === "rpc";
      if (noteShown || hostMayKeepItAcrossReload) setNote(port, undefined);
      status.clearFailure(port);
      return droppedOneTime;
    },
    replyStarted(): void {
      replying = true;
    },
    replyEnded(compact: CompactCapability): void {
      replying = false;
      const run = waiting;
      waiting = undefined;
      if (run) start(compact, run);
    },
    chatModelChanged(port: FailurePort): void {
      if (noteShown) draw(port);
    },
    shutdown(): void {
      closed = true;
      waiting = undefined;
    },
  };
}
