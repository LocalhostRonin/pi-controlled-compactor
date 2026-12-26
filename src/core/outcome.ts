import { isRecord } from "./config-parse.ts";

export interface PiRun {
  writer: string;
  because?: string;
}

export function writtenBy(details: unknown): string | undefined {
  return isRecord(details) && typeof details.writtenBy === "string" ? details.writtenBy : undefined;
}

function lengthNoteOf(details: unknown): string {
  return isRecord(details) && typeof details.lengthNote === "string" ? ` ${details.lengthNote}` : "";
}

export function skippedBy(details: unknown): string {
  if (!isRecord(details) || !Array.isArray(details.skipped)) return "";
  return details.skipped.filter((reason): reason is string => typeof reason === "string").join(" ");
}

export function writerNotice(written: { fromExtension: boolean; details: unknown; chatModel: string; because: string | undefined }): string {
  if (written.fromExtension) {
    const skipped = skippedBy(written.details);
    const why = skipped && ` Skipped: ${skipped}`;
    return `Compaction summary written by ${writtenBy(written.details) ?? "another extension"}.${why}${lengthNoteOf(written.details)}`;
  }
  const reason = written.because === undefined ? "" : `, because ${written.because}`;
  return `Compaction summary written by ${written.chatModel}, the chat model (Pi's own summary)${reason}.`;
}
