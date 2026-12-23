import { isRecord } from "./config-parse.ts";

export interface PiRun {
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

export function piFailureNotice(chatModel: string, because: string | undefined): string {
  const reason = because === undefined ? "" : `${because}, and `;
  return `No compaction summary was written: ${reason}Pi's own summary by ${chatModel} failed. The chat is unchanged. Pi's error message shows the cause.`;
}

export const failureStatusLine = (why: string): string => `Compaction failed: ${why}`;
