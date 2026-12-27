export type FailureReason =
  | "unreachable"
  | "silent"
  | "stopped"
  | "errored"
  | "missing"
  | "sign-in"
  | "limit"
  | "credit"
  | "cut"
  | "large"
  | "unsaved"
  | "settings"
  | "settings-unblocked";

export interface NamedModel {
  key: string;
  name: string;
}

export interface Skipped {
  model: NamedModel | undefined;
  reason: FailureReason;
}

export interface Failure {
  reason: FailureReason;
  failed?: NamedModel | undefined;
  listed?: readonly NamedModel[] | undefined;
  triedFirst?: readonly Skipped[] | undefined;
  noneWrote?: readonly Skipped[] | undefined;
}

const REPLY_ERRORS: ReadonlyArray<readonly [RegExp, FailureReason]> = [
  [/\b429\b|rate[ _-]?limit|usage[ _-]?limit|quota|\bThrottling error:/i, "limit"],
  [/api[ _-]?key|authentication|unauthorized|provider is not configured|\/login|\b40[13]\b/i, "sign-in"],
  [/context[ _-]?(length|window)|maximum context|exceeds the available context size|(prompt|request|input) (is )?too (long|large)/i, "large"],
  [/(?:^|: |status(?: code)?:? )402\b|\bAPI error \(402\):|credit balance is too low|extra usage/i, "credit"],
  [/token cap/i, "cut"],
  [/connection error|connection refused|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|fetch failed|timed? ?out|socket hang up|other side closed|premature close|(?:^|failed: )terminated\.?$|network|\b50[234]\b/i, "unreachable"],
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

export function headline(reason: FailureReason, model: NamedModel | undefined): string {
  const name = model?.name ?? "the summary model";
  switch (reason) {
    case "unreachable":
      return `${name} is not answering`;
    case "silent":
      return `${name} sent nothing in time`;
    case "stopped":
      return `you stopped waiting for ${name}`;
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
    case "unsaved":
      return "the summary could not be saved";
    case "settings":
      return "the compactor settings are invalid";
    case "settings-unblocked":
      return "the compactor settings no longer block a retry";
  }
}

export function reasonsOf(skipped: readonly Skipped[]): string {
  return skipped
    .map(({ model, reason }) => {
      const words = headline(reason, model);
      return `${words.replace(/^(this|you) /, (start) => `${start.charAt(0).toUpperCase()}${start.slice(1)}`)}.`;
    })
    .join(" ");
}

export function noneWroteWords(count: number): string {
  return `none of your ${count} summary models could write it`;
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
  const { noneWrote, triedFirst } = failure;
  const title = `Not compacted: ${noneWrote ? noneWroteWords(noneWrote.length) : headline(failure.reason, failure.failed)}`;
  const askedAndFailed = [failure.failed, ...(noneWrote ?? []).map(({ model }) => model)];
  const chatFailed = chat !== undefined && failure.reason !== "unsaved" && askedAndFailed.some((model) => model?.key === chat.key);
  const onceChat = chatFailed || failure.reason === "unsaved" ? undefined : chat;
  const retry = failure.listed ?? (failure.failed ? [failure.failed] : []);
  const only = retry.length === 1 ? retry[0] : undefined;
  const untriedChat = chat !== undefined && failure.failed?.key !== chat.key && only?.key === chat.key;
  const retryName = retry.length > 1 ? `all ${retry.length}` : only?.name;
  const again = untriedChat ? undefined : retryName === undefined ? "Try again" : `Try ${retryName} again`;
  const reasons = noneWrote ? [reasonsOf(noneWrote)] : [];
  const boxLines = [title, ...reasons];
  if (triedFirst) boxLines.push(`Tried first: ${reasonsOf(triedFirst)}`);
  const reasoned = new Set([...(noneWrote ?? []), ...(triedFirst ?? [])].map(({ model }) => model?.key));
  if (again && retry.length > 1 && retry.some(({ key }) => !reasoned.has(key))) {
    boxLines.push(`Try all asks: ${retry.map(({ name }) => name).join(", ")}.`);
  }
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
    const listedIsAnother = retry.some((model) => model.key !== chat.key);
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
    alert: [`${title}.`, ...reasons, "Your chat is unchanged.", wayOut.alert].join(" "),
  };
}
