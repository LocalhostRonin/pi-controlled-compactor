export type FailureReason =
  | "unreachable"
  | "errored"
  | "missing"
  | "sign-in"
  | "limit"
  | "credit"
  | "cut"
  | "large"
  | "too-long"
  | "unsaved"
  | "settings"
  | "settings-unblocked";

export interface NamedModel {
  key: string;
  name: string;
}

export interface Failure {
  reason: FailureReason;
  failed?: NamedModel | undefined;
  listed?: NamedModel | undefined;
  listedReason?: FailureReason | undefined;
}

const REPLY_ERRORS: ReadonlyArray<readonly [RegExp, FailureReason]> = [
  [/\b429\b|rate[ _-]?limit|usage[ _-]?limit|quota/i, "limit"],
  [/api[ _-]?key|authentication|unauthorized|\/login|\b40[13]\b/i, "sign-in"],
  [/context[ _-]?(length|window)|maximum context|exceeds the available context size|(prompt|request|input) (is )?too (long|large)/i, "large"],
  [/\b402\b|credit balance is too low/i, "credit"],
  [/token cap/i, "cut"],
  [/connection error|connection refused|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|fetch failed|timed? ?out|socket hang up|other side closed|premature close|(?:^|: )terminated\.?$|network|\b50[234]\b/i, "unreachable"],
];

const STORAGE_FAULT = /\b(ENOSPC|EDQUOT|EROFS|EACCES|EPERM|EIO)\b/;
const PI_REPEATS_A_PROVIDER_REPLY = /summarization failed/i;

export function reasonFromReply(reply: string): FailureReason {
  return REPLY_ERRORS.find(([pattern]) => pattern.test(reply))?.[1] ?? "errored";
}

export function reasonFromPiError(errorMessage: string): FailureReason {
  if (!PI_REPEATS_A_PROVIDER_REPLY.test(errorMessage) && STORAGE_FAULT.test(errorMessage)) return "unsaved";
  return reasonFromReply(errorMessage);
}

function headline(reason: FailureReason, model: NamedModel | undefined): string {
  const name = model?.name ?? "the summary model";
  switch (reason) {
    case "unreachable":
      return `${name} is not answering`;
    case "errored":
      return `${name} answered with an error`;
    case "missing":
      return `${name} is not in your model list`;
    case "sign-in":
      return `${name} has no sign-in`;
    case "limit":
      return `${name} hit its usage limit`;
    case "credit":
      return `${name} is out of credit`;
    case "cut":
      return `${name}'s reply was cut off or empty`;
    case "large":
      return `this chat is too large for ${name}`;
    case "too-long":
      return `${name}'s summary was too long`;
    case "unsaved":
      return "the summary could not be saved";
    case "settings":
      return "the compactor settings are invalid";
    case "settings-unblocked":
      return "the compactor settings no longer block a retry";
  }
}

export const NOT_NOW = "Not now";

export interface FailureWords {
  boxTitle: string;
  again: string | undefined;
  once: string | undefined;
  note: string[];
  footer: string;
  alert: string;
}

const SWITCH_MODEL = "Switch this chat's model, then type /compact-once.";
const RETRY_WITH_CURRENT_SETTINGS = "To try again: /compact";

export function failureWords(failure: Failure, chat: NamedModel | undefined): FailureWords {
  const title = `Not compacted: ${headline(failure.reason, failure.failed)}`;
  const chatFailed = chat !== undefined && failure.reason !== "unsaved" && failure.failed?.key === chat.key;
  const onceChat = chatFailed || failure.reason === "unsaved" ? undefined : chat;
  const retry = failure.listed ?? failure.failed;
  const untriedChat = chat !== undefined && failure.failed?.key !== chat.key && retry?.key === chat.key;
  const tried = untriedChat ? undefined : retry;
  const again = untriedChat ? undefined : tried ? `Try ${tried.name} again` : "Try again";
  const boxLines = [title];
  if (failure.listed && failure.listedReason) boxLines.push(`Tried first: ${headline(failure.listedReason, failure.listed)}.`);
  if (onceChat) boxLines.push(`Your chat is unchanged. Compacting once with ${onceChat.name} changes no setting.`);
  else if (chatFailed) boxLines.push(`Your chat is unchanged. ${SWITCH_MODEL}`);
  else boxLines.push("Your chat is unchanged.");

  let wayOut: { note: string[]; footer: string; alert: string };
  if (onceChat) {
    wayOut = {
      note: [`To compact now with ${onceChat.name}: /compact-once`, RETRY_WITH_CURRENT_SETTINGS],
      footer: "Not compacted: type /compact-once",
      alert: `To compact now with ${onceChat.name}, type /compact-once.`,
    };
  } else if (chatFailed) {
    const listedIsAnother = retry !== undefined && retry.key !== chat.key;
    wayOut = { note: [SWITCH_MODEL, ...(listedIsAnother ? [RETRY_WITH_CURRENT_SETTINGS] : [])], footer: "Not compacted: switch chat model", alert: SWITCH_MODEL };
  } else {
    wayOut = { note: [RETRY_WITH_CURRENT_SETTINGS], footer: "Not compacted: type /compact", alert: "To try again, type /compact." };
  }
  return {
    boxTitle: boxLines.join("\n"),
    again,
    once: onceChat && `Compact once with ${onceChat.name}, this chat's own model`,
    note: [`${title}.`, ...wayOut.note],
    footer: wayOut.footer,
    alert: `${title}. Your chat is unchanged. ${wayOut.alert}`,
  };
}
