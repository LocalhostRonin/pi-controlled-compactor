import type { Summarizer } from "./config-schema.ts";
import type { FailureReason } from "./failure.ts";

export type ConfiguredSummarizer = Extract<Summarizer, { mode: "same-model" | "specified" }>;

export function hasPrompt(summarizer: ConfiguredSummarizer): boolean {
  return Boolean(summarizer.prompt);
}

export function interceptsCompaction(summarizer: Summarizer): summarizer is ConfiguredSummarizer {
  return summarizer.mode === "specified" || (summarizer.mode === "same-model" && hasPrompt(summarizer));
}

export function summarizerModels(summarizer: ConfiguredSummarizer): readonly (string | undefined)[] {
  return summarizer.mode === "specified" ? summarizer.models : [undefined];
}

export class CompactInputBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactInputBudgetError";
  }
}

export class SummaryRejected extends Error {
  readonly reason: string;
  readonly kind: FailureReason;

  constructor(message: string, reason: string, kind: FailureReason) {
    super(message);
    this.name = "SummaryRejected";
    this.reason = reason;
    this.kind = kind;
  }
}

export const RETENTION_INSTRUCTIONS =
  "Keep the user's goals, constraints and permissions; verified facts and how they were verified; exact file paths, symbols and error messages; open items and next steps; and every context-evidence:<sha256> reference, copied verbatim with the claim it supports. Do not copy a <context-recovery> block: it is rebuilt after every compaction.";

export const MAX_FILE_TAG_CHARS = 8_000;
export const SUMMARY_SYSTEM_PROMPT =
  "You are a compaction summarizer. Write a concise, accurate summary of the supplied conversation that lets the assistant continue the user's work. Do not answer the conversation or continue it; output only the summary.";
export const REPLACEMENT_SYSTEM_PROMPT = `${SUMMARY_SYSTEM_PROMPT}\n\n${RETENTION_INSTRUCTIONS}`;
const TEMPLATE_KEYS = new Set([
  "conversation",
  "previousSummary",
  "turnPrefix",
  "customInstructions",
]);

export function renderPrompt(
  template: string,
  values: {
    conversation: string;
    previousSummary: string;
    turnPrefix: string;
    customInstructions: string;
  },
): string {
  for (const match of template.matchAll(/\{\{([^{}]+)\}\}/g)) {
    if (!TEMPLATE_KEYS.has(match[1])) throw new Error(`Unsupported compact prompt placeholder {{${match[1]}}}`);
  }
  let rendered = template.replace(/\{\{(conversation|previousSummary|turnPrefix|customInstructions)\}\}/g, (_whole, key: keyof typeof values) => values[key]);
  if (!template.includes("{{conversation}}")) {
    rendered += `\n\n<conversation>\n${values.conversation}\n</conversation>`;
  }
  if (values.previousSummary && !template.includes("{{previousSummary}}")) {
    rendered += `\n\n<previous-summary>\n${values.previousSummary}\n</previous-summary>`;
  }
  if (values.turnPrefix && !template.includes("{{turnPrefix}}")) {
    rendered += `\n\n<split-turn-prefix>\n${values.turnPrefix}\n</split-turn-prefix>`;
  }
  if (values.customInstructions && !template.includes("{{customInstructions}}")) {
    rendered += `\n\n<manual-compact-instructions>\n${values.customInstructions}\n</manual-compact-instructions>`;
  }
  return rendered;
}

const FILE_TAGS = /\n*^<(read-files|modified-files)>[ \t]*$[\s\S]*?^<\/\1>[ \t]*$/gm;

export function stripFileTags(text: string): string {
  const stripped = text.replace(FILE_TAGS, "");
  return stripped === text ? text : stripped.trim();
}

export function appendFileTags(summary: string, fileTags: string): string {
  return `${summary.trim()}${fileTags}`;
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[], maxChars = Number.POSITIVE_INFINITY): string {
  const render = (read: string[], modified: string[], omittedRead: number, omittedModified: number) => {
    const sections: string[] = [];
    const omitted = (count: number) => (count > 0 ? `\n[${count} more not shown]` : "");
    if (read.length > 0 || omittedRead > 0) sections.push(`<read-files>\n${read.join("\n")}${omitted(omittedRead)}\n</read-files>`);
    if (modified.length > 0 || omittedModified > 0) {
      sections.push(`<modified-files>\n${modified.join("\n")}${omitted(omittedModified)}\n</modified-files>`);
    }
    return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
  };
  const full = render(readFiles, modifiedFiles, 0, 0);
  if (full.length <= maxChars) return full;
  const total = readFiles.length + modifiedFiles.length;
  const renderOmittingReadFilesFirst = (omitted: number) => {
    const read = Math.max(0, readFiles.length - omitted);
    const modified = Math.max(0, modifiedFiles.length - Math.max(0, omitted - readFiles.length));
    return render(readFiles.slice(0, read), modifiedFiles.slice(0, modified), readFiles.length - read, modifiedFiles.length - modified);
  };
  let low = 1;
  let high = total;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (renderOmittingReadFilesFirst(middle).length <= maxChars) high = middle;
    else low = middle + 1;
  }
  const fewestOmissions = low;
  const text = renderOmittingReadFilesFirst(fewestOmissions);
  return text.length <= maxChars ? text : "";
}

export const SPLIT_TURN_MARKER = "\n\n---\n\n**Turn Context (split turn):**\n\n";

export function findSingleSplitBoundary(summary: string): number | undefined {
  const boundary = summary.indexOf(SPLIT_TURN_MARKER);
  if (boundary < 0 || summary.indexOf(SPLIT_TURN_MARKER, boundary + SPLIT_TURN_MARKER.length) >= 0) return undefined;
  return boundary;
}
