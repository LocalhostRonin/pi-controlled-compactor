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
