import { isRecord } from "./config-parse.ts";

export interface PiRun {
  writer: string;
  because?: string;
}

export function writtenBy(details: unknown): string | undefined {
  return isRecord(details) && typeof details.writtenBy === "string" ? details.writtenBy : undefined;
}

export function writerNotice(written: { fromExtension: boolean; details: unknown; chatModel: string; because: string | undefined }): string {
  if (written.fromExtension) return `Compaction summary written by ${writtenBy(written.details) ?? "another extension"}.`;
  const reason = written.because === undefined ? "" : `, because ${written.because}`;
  return `Compaction summary written by ${written.chatModel}, the chat model (Pi's own summary)${reason}.`;
}

const CAUSES_SAFE_TO_REPEAT: ReadonlyArray<readonly [RegExp, string]> = [
  [/token cap/i, "its reply was cut off at the token limit"],
  [/call a tool/i, "its reply tried to call a tool"],
  [/api key|authentication|\/login/i, "no usable sign-in or API key"],
  [/\b(ENOSPC|EDQUOT|EROFS|EACCES|EPERM|EIO)\b/, "the summary could not be saved"],
];

export function piFailureReason(run: PiRun, errorMessage: string): string {
  const cause = CAUSES_SAFE_TO_REPEAT.find(([pattern]) => pattern.test(errorMessage))?.[1] ?? "the request failed";
  const own = `Pi's own summary by ${run.writer} failed (${cause})`;
  return run.because === undefined ? own : `${run.because}, and ${own}`;
}

export const piFailureNotice = (why: string): string =>
  `No compaction summary was written: ${why}. The chat is unchanged. Pi's error message shows the details.`;

export const UNSAVED_SUMMARY = "the summary could not be saved";

export const unsavedNotice = `No compaction summary was stored: ${UNSAVED_SUMMARY}. Pi's error message shows the cause.`;

export const failureStatusLine = (why: string): string => `Compaction failed: ${why}`;
