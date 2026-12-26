import { SUMMARY_SYSTEM_PROMPT } from "./summary.ts";

export const HANDOVER_SYSTEM_PROMPT = `${SUMMARY_SYSTEM_PROMPT} When you keep a fact that has a context-evidence:<sha256> reference, copy the reference with it.`;

export const HANDOVER_PROMPT = `<previous-summary>
{{previousSummary}}
</previous-summary>

<conversation>
{{conversation}}

{{turnPrefix}}
</conversation>

Write a handover note for the assistant that will continue this work.
Write one new note from the texts above. Do not copy the previous summary and add to it.

That assistant also gets the newest messages, the user's recent messages, lists of the
files used, and the path of the full transcript. Do not try to save everything.
Save what the open steps need.

Use these headings. Leave out a heading that has nothing under it.

## Read first
Memory files only: notes, plans or logs where the conversation shows progress or decisions
being written down for later. Code, tests and other files being worked on do not belong here.
If there is no memory file, leave this heading out.
One line each: the path in backticks, copied exactly as it appears above, then what the file holds,
naming the topics this note leaves out.
Do not repeat details that the conversation shows were saved there.
If you cannot see that a detail was saved, treat it as not saved.

## Goal and rules
What the user wants now.
Then take every rule, limit, permission and standing preference in the previous summary and the conversation, one at a time.
Write each on its own short line, also when no open step needs it and when you think a file holds it.
Leave one out only if it was withdrawn or replaced, or was only for work that is finished.
"Do not try to save everything" does not apply to this section.

## Where things stand
All finished work together in one short paragraph: what exists now and where it is.
Then one line for each thing that is half done or blocked.

## Next steps
The open steps, in order. Under each step, put what it needs: decisions that limit it and why,
exact paths, exact error messages, and what was already tried and failed.
If no open step needs a detail, leave the detail out.

The number of open steps sets the length. A long conversation or a long previous summary
is not a reason for a long note.`;

export const MAX_SUMMARY_CHARS = 50_000;

const SHORTEN_INSTRUCTIONS = `This handover note is too long. Rewrite it to at most half its length.
Keep the headings, the file paths under "Read first", the user's rules and every open step.
Cut finished work first, then explanations, then details that no open step needs.
Output only the note.`;

export function shortenPrompt(note: string): string {
  return `<note>\n${note}\n</note>\n\n${SHORTEN_INSTRUCTIONS}`;
}

const chars = (count: number): string => count.toLocaleString("en-US");

export function lengthNote(first: number, saved: number): string {
  const limit = `the ${chars(MAX_SUMMARY_CHARS)} character limit`;
  if (saved === first) return `The summary is ${chars(saved)} characters, over ${limit}. Asking once for a shorter one gave none, so it was saved whole.`;
  const still = saved > MAX_SUMMARY_CHARS ? `, still over ${limit}` : "";
  return `The summary was shortened from ${chars(first)} to ${chars(saved)} characters${still}.`;
}

const PATH_NOT_SEEN = " (path not found in the conversation)";
const MARKED_PATH = /`[^`\n]*` \(path not found in the conversation\)/g;
const LISTED_PATH = /`([^`\n]+)`(?: \(path not found in the conversation\))?/;
const HEADING = /^#{1,6}\s/;
const READ_FIRST_HEADING = /^#{1,6}\s+Read first\s*$/i;

function occursIn(path: string, input: string): boolean {
  if (input.includes(path)) return true;
  const trimmed = path.replace(/[/\\]+$/, "");
  return [...trimmed.matchAll(/[/\\]/g)].some(({ index }) =>
    index > 0 && input.includes(trimmed.slice(0, index)) && input.includes(trimmed.slice(index + 1)));
}

export function markUnseenPaths(summary: string, input: string): string {
  const seen = input.replace(MARKED_PATH, "");
  let underReadFirst = false;
  const lines = summary.split("\n").map((line) => {
    if (HEADING.test(line)) {
      underReadFirst = READ_FIRST_HEADING.test(line);
      return line;
    }
    if (!underReadFirst) return line;
    return line.replace(LISTED_PATH, (_, path: string) => (occursIn(path, seen) ? `\`${path}\`` : `\`${path}\`${PATH_NOT_SEEN}`));
  });
  return lines.join("\n");
}
