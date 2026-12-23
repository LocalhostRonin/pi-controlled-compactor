import { isRecord } from "./config-parse.ts";

export const RECOVERY_MESSAGE_CHARS = 1_000;
export const RECOVERY_TOTAL_CHARS = 8_000;

const CUT_MARK = " [cut]";
const BLOCK = /\n*^<context-recovery>[ \t]*$[\s\S]*?^<\/context-recovery>[ \t]*$/gm;

export interface BranchEntry {
  id: string;
  type: string;
  message?: unknown;
  targetId?: string;
  replacement?: { content: unknown } | null;
}

export function stripRecoveryBlocks(text: string): string {
  const stripped = text.replace(BLOCK, "");
  return stripped === text ? text : stripped.trim();
}

function userText(message: unknown): string {
  if (!isRecord(message) || message.role !== "user") return "";
  const { content } = message;
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of [content].flat()) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function clip(text: string): string {
  if (text.length <= RECOVERY_MESSAGE_CHARS) return text;
  const head = text.slice(0, RECOVERY_MESSAGE_CHARS - CUT_MARK.length).replace(/[\uD800-\uDBFF]$/, "");
  return `${head}${CUT_MARK}`;
}

export function compactedUserMessages(branch: readonly BranchEntry[], firstKeptEntryId: string): string[] {
  const kept = branch.findIndex((entry) => entry.id === firstKeptEntryId);
  const compacted = kept === -1 ? branch : branch.slice(0, kept);
  const laterContextEdits = new Map(branch.filter((entry) => entry.type === "context_edit").map((entry) => [entry.targetId, entry.replacement]));
  const newestFirst = new Set<string>();
  let total = 0;
  for (let index = compacted.length - 1; index >= 0; index--) {
    const entry = compacted[index];
    if (entry.type !== "message") continue;
    const edit = laterContextEdits.get(entry.id);
    if (edit === null) continue;
    const message = edit === undefined || !isRecord(entry.message) ? entry.message : { ...entry.message, content: edit.content };
    const text = clip(userText(message));
    if (!text.trim() || newestFirst.has(text)) continue;
    if (total + text.length > RECOVERY_TOTAL_CHARS) break;
    total += text.length;
    newestFirst.add(text);
  }
  return [...newestFirst].reverse();
}

const quoted = (text: string): string => text.split("\n").map((line) => `> ${line}`).join("\n");

export function recoverySection(section: { messages: readonly string[]; transcript: string | undefined; writer: string }): string {
  const lines = [
    "<context-recovery>",
    section.transcript === undefined
      ? "Transcript: none, this session is not saved."
      : `Transcript (JSON lines, one entry per line): ${section.transcript}`,
  ];
  if (section.messages.length > 0) {
    lines.push("Compacted user messages, word for word, oldest first:");
    section.messages.forEach((message, index) => lines.push(`[${index + 1}]`, quoted(message)));
  }
  lines.push(`Summary written by ${section.writer}.`, "</context-recovery>");
  return lines.join("\n");
}
