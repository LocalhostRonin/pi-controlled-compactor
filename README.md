# pi-controlled-compactor

[![npm version](https://img.shields.io/npm/v/pi-controlled-compactor)](https://www.npmjs.com/package/pi-controlled-compactor)
[![CI](https://github.com/LocalhostRonin/pi-controlled-compactor/actions/workflows/ci.yml/badge.svg)](https://github.com/LocalhostRonin/pi-controlled-compactor/actions/workflows/ci.yml)

Choose the model and the prompt [Pi](https://pi.dev) uses when it compacts a session, and optionally
compact an idle session once its prompt cache has gone cold. With no configuration Pi compacts exactly as it
always does; the extension says who wrote the summary and, when a compaction fails, [how to compact](#failures).
See [Install](#install).

This is a fork of [Maolon/pi-simple-compact](https://github.com/Maolon/pi-simple-compact), MIT licensed. Its releases are
listed in [CHANGELOG](CHANGELOG.md) under its own name, and its credit is in [Credit and repository](#credit-and-repository).

## Why

Compaction summarizes old history so a long session fits the context window again. Pi runs it with your
current chat model and its built-in prompt. That is a good default, but sometimes you want something else:

- **A different summarizer.** Chat with a strong, expensive model and compact with a fast, cheap one, or use a model
  with a bigger context window for the summary.
- **Fallbacks.** List several models; when one cannot write the summary, the next one does
  ([Fallback order](#fallback-order)). Each one asked receives the history being compacted.
- **Your own prompt.** Keep the details your work depends on, in the shape you want.
- **Cold-cache compaction.** Provider prompt caches expire while you are away. The next message then resends the
  whole context at the uncached price, which for a long session on a frontier model can cost a lot per turn.
  [Idle compaction](#idle-compaction) compacts the session while it sits idle after the cache has gone cold, so you
  come back to a short summary instead. Turn it on with `/compact-idle on`.

pi-controlled-compactor works **only around compaction**. It never changes your chat model, thinking level, Pi's own
trigger thresholds, tools, session history, `/tree` branch summaries or any other hook. The only compaction it starts
unasked is idle compaction, which is off until you turn it on. [`/compact-once`](#compact-once) and the choices
offered after a failed compaction start one when you ask.

## How it works

```
 Pi decides to compact (/compact, threshold or overflow)
   or idle compaction calls Pi's compact after the cache went cold (opt-in)
            │
            ▼
 session_before_compact ──► resolve summarizer ──► none / native ──► return nothing: Pi compacts natively
                                   │
                                   ├── model only ────────► one request with the plugin's handover prompt
                                   └── prompt ────────────► one request with your prompt
                                   │
                                   ▼
               one summary + Pi's own boundary ──► Pi stores it as a normal compaction entry

 /compact-once or the one-time choice ──► the chat's own model instead of a listed one, stored the same way
```

Pi still prepares the compaction: which messages are summarized, where the retained tail starts and how many tokens
were used. The extension produces the summary text, which ends with its own
[recovery section](#after-a-compaction). Raw history stays in Pi's session file, and the result is an ordinary Pi
compaction entry.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`). Tested with 1.11.0; other versions are untested.
- Node.js 22.19 or newer, as Pi 1.11.0 requires.
- macOS or Linux. Windows is not tested.

## Install

From npm:

```bash
pi install npm:pi-controlled-compactor
```

Then restart Pi. Use `pi install -l npm:pi-controlled-compactor` to install into the current project
(`.pi/settings.json`) instead of your personal settings.

Or build from the GitHub repository:

```bash
git clone https://github.com/LocalhostRonin/pi-controlled-compactor.git
cd pi-controlled-compactor
npm ci
npm run build
pi install /absolute/path/to/pi-controlled-compactor
```

Do not use `pi install git:...` with this repository. Pi reports success but loads nothing, because the built
`dist/` folder is not in the repository. Use the npm line, or the clone and build steps above.

After updating a clone, run `npm ci && npm run build` again, then restart Pi. To try it for one run without
installing, use `pi -e /absolute/path/to/pi-controlled-compactor`.

Until you add a profile, compaction itself is unchanged. You see the notice described under
[After a compaction](#after-a-compaction) and, after a failed compaction, what [Failures](#failures) describes.

## Quick start

Chat with an expensive model and compact with a fast, cheap one. For example, while you chat with
`openai-codex/gpt-6-astra`, let `google/gemini-3.8-flash` write the summaries. Create
`~/.pi/agent/pi-controlled-compactor.json`:

```json
{
  "version": 2,
  "models": {
    "openai-codex/gpt-6-astra": {
      "summarizer": { "mode": "specified", "models": ["google/gemini-3.8-flash"], "thinkingLevel": "high" }
    }
  }
}
```

Models are exact, case-sensitive `provider/modelId` values from `pi --list-models`. Pi's registry provides their
credentials. Run `/compact` and Gemini writes the summary as a short [handover note](#model-only), while chat stays on
astra. During the compaction the footer shows `Manual compact (gemini-3.8-flash)` (`Auto compact (...)` for automatic
ones). Use `default` instead of `models` to compact every chat model this way.

Then, to stop paying for a cold cache after a break, run:

```
/compact-idle on 60
```

From now on, a session left idle for 60 minutes is compacted before you come back (see
[Idle compaction](#idle-compaction)).

> **Privacy.** A configured summarizer, and each fallback you list after it, receives the history being compacted, including tool calls and tool output,
> from the session. If you choose a different provider from your chat provider, that data goes to it. Configure only
> providers you trust with that data.

## Configuration

Profiles live in JSON files:

| File | Read when |
|---|---|
| `~/.pi/agent/pi-controlled-compactor.json` (or `$PI_CODING_AGENT_DIR/pi-controlled-compactor.json`) | always |
| `<project>/.pi/pi-controlled-compactor.json` | only when Pi trusts the project **and** `<project>/.pi/settings.json` exists |

A project file on its own cannot opt itself in: Pi must have granted project trust, and the project must have the
Pi settings file that trust covers.

### File shape

```json
{
  "version": 2,
  "default": {
    "summarizer": { "mode": "specified", "models": ["google/gemini-3.8-flash"] }
  },
  "models": {
    "openai-codex/gpt-6-astra": {
      "summarizer": { "mode": "specified", "models": ["google/gemini-3.8-flash"], "thinkingLevel": "high" },
      "idle": { "afterIdleMinutes": 60 }
    }
  },
  "profiles": {
    "focused": {
      "summarizer": {
        "mode": "specified",
        "models": ["google/gemini-3.8-flash"],
        "prompt": "Summarize this coding session.\n{{conversation}}\nPrior summary: {{previousSummary}}\nFocus: {{customInstructions}}"
      }
    }
  }
}
```

- `version`: always `2`. A file without it was written for an earlier release and is refused (see [Failures](#failures)).
- `default`: applies to every chat model.
- `providers`: applies when the current chat model's provider is exactly that name, for example `openai-codex`.
- `models`: applies when the **current chat model** is exactly that `provider/modelId`.
- `profiles`: named profiles you select per session with `/compact-profile <name>`.

Every one of these entries is a **layer**. A layer can set:

| Field | Meaning |
|---|---|
| `summarizer` | Who writes the summary: an object with a `mode` and the fields below. Default: `native`. |
| `idle` | Compact an idle session once the chat provider's prompt cache has gone cold (see [Idle compaction](#idle-compaction)). |

A `summarizer` has a `mode` and, depending on it, more fields:

| Field | Meaning |
|---|---|
| `mode` | `native`: Pi compacts, as it does with no configuration. `same-model`: the current chat model writes the summary. `specified`: a model named in `models` writes it. |
| `models` | `specified` only, required: `provider/modelId` strings, asked in this order (see [Fallback order](#fallback-order)). |
| `prompt` | Replace the plugin's handover prompt (see [Replacement prompt](#replacement-prompt)). |
| `thinkingLevel` | Summarizer reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Compaction only. |
| `failurePolicy` | `fail` (default) or `native`. See [Failures](#failures). |
| `summaryRetries` | How many more times a failed model is asked before the next one: 0 or more, default 2. Some failures are never retried (see [Fallback order](#fallback-order)). |
| `silenceTimeoutSeconds` | How long a model may send nothing before it counts as hanging: 1 to 86400, default 120. |
| `modelSilenceTimeoutSeconds` | A longer or shorter wait for single models, as `"provider/modelId": seconds` (see [One model's wait](#one-models-wait)). |

A `same-model` summarizer with no `prompt` does not intercept compaction: Pi compacts as usual, so a
`thinkingLevel` or `failurePolicy` on its own changes nothing. It only adjusts a summarizer that runs.

The file also accepts a `sessions` table in the user file. Each entry has one key, `overrides`, which applies to that
session for `summarizer` and `idle`, at position 2 of the [precedence](#precedence) below. Any key the file does not
define is refused, and the message names it.

### Fallback order

```json
{
  "version": 2,
  "default": {
    "summarizer": {
      "mode": "specified",
      "models": ["provider-a/first-model", "provider-b/second-model"]
    }
  }
}
```

The names above are an example: the extension ships with no model names, and asks only the models you list, in the
order you list them. Each model asked receives the history being compacted, and each try sends it again, so list only
providers you trust with that data and expect each try to count against that provider's bill or limits.

- A model that is not answering, answers with an error, or whose reply is cut off is asked again, `summaryRetries`
  times, one second apart. Then the next model is asked.
- A model that hits a usage limit, a short rate limit included, or is out of credit is not asked again: the next model
  is asked at once.
- A complete summary is never refused for its length, and its length never moves on to the next model: a long one is
  shortened by the model that wrote it (see [Model only](#model-only)).
- A model that is not in your model list or has no sign-in, or for which the chat is too large, is passed over at once.
- A model that sends nothing for `silenceTimeoutSeconds` is passed over without a retry. The clock starts again with
  everything the model sends, so a long summary that keeps arriving is never cut off, and total time is not limited.
  Pi's own `httpIdleTimeoutMs` setting (5 minutes by default) can end a silent request sooner than a longer value here.
  Some models need [their own wait](#one-models-wait).
- Escape stops the current request and starts no other.
- Only a complete summary is stored. The line after a compaction names the model that wrote it and why each earlier
  one was skipped.

### One model's wait

Some providers send nothing until the whole reply is finished, so a model that is still writing looks the same as one
that hangs. Give such a model a longer wait. Every model without its own entry keeps `silenceTimeoutSeconds`:

```json
{
  "version": 2,
  "default": {
    "summarizer": {
      "mode": "specified",
      "models": ["provider-a/first-model", "provider-b/second-model"],
      "modelSilenceTimeoutSeconds": { "provider-b/second-model": 600 }
    }
  }
}
```

The price is that a model with a long wait is also waited for that long when it really does hang, unless you stop it.

### Stopping the wait

In the terminal UI, Escape stops the compaction, and the status line names the model being asked. RPC hosts show
`Waiting for <model> to write the summary.` above the input. When that model has sent nothing for 60 seconds, a window
opens, once per model in one compaction: Enter stops waiting for it and asks the next listed model, Escape or closing
the window keeps waiting. The window closes by itself when the request ends. The later request that shortens a long note
gets no window. It needs a host that draws Pi's custom components; elsewhere only the waiting line shows.

### Precedence

Layers are looked up in this order, highest priority first:

1. the named profile selected in this session (the project's over the user's);
2. the session's own overrides (`sessions`, user file only);
3. project `models` entry for the current chat model;
4. user `models` entry for the current chat model;
5. project `providers` entry for the current provider;
6. user `providers` entry for the current provider;
7. project `default`;
8. user `default`;
9. Pi's native behavior.

The `summarizer` comes **whole** from the highest layer that sets one. Its fields are never mixed with a lower
layer's: a `thinkingLevel` or `prompt` in a lower layer is not inherited by a higher layer's summarizer, and a
`native` summarizer in a higher layer ends the search. `idle` settings merge **per field**: each of `enabled`,
`afterIdleMinutes` and `minContextTokens` comes from the highest layer that sets it.

### Per-session selection

```
/compact-profile focused    use the named profile in this session
/compact-profile native     use Pi's native compaction in this session
/compact-profile reset      go back to the inherited settings
```

The choice is stored as a small custom entry in the session. It follows the active branch, survives restarts and
`--continue`, and never enters model context. `/compact-profile native` works even when a configuration file is
broken, so you always have a way back to Pi's own compaction.

## Summarization strategies

### Model only

With a `specified` summarizer and no `prompt` (and optionally a `thinkingLevel`), the extension sends that model one
request with its own prompt, the same for every model. It asks for a new handover note for the assistant that
continues the work, not a longer copy of the previous summary, under these headings:

- **Read first**: memory files the conversation shows being written to, such as notes, plans and logs. Left out when
  there is none.
- **Goal and rules**: what you want now, and every rule, limit, permission and standing preference of yours that still
  applies.
- **Where things stand**: finished work in one paragraph, then what is half done or blocked.
- **Next steps**: the open steps, each with the decisions, paths and error messages it needs.

The prompt asks the model to leave out what no open step needs and what the conversation shows was saved in a listed
memory file. Your rules and standing preferences are the exception: it asks for each one still in force, also when no
open step needs it or a file seems to hold it. A model can still miss one. The prompt names no length: the open work and
your rules decide it. Text typed after `/compact` is sent along. A split turn goes in the same request.

A path under **Read first** that appears nowhere in what was sent is kept and marked
`(path not found in the conversation)`. A path also counts as found when the folder part and the rest of it each appear,
split at any separator. The check does not read your disk, and it checks no other section.

The file lists of the previous summary are not sent back to the model. The current lists are appended once as
`<read-files>` and `<modified-files>` tags, each summary's lists shortened to at most 8,000 characters.

A note over 50,000 characters is sent back to the same model once, with a request to halve it. The shorter complete
note is saved. If that attempt fails, sends nothing for `silenceTimeoutSeconds` or comes back no shorter, the first one
is saved whole. No other model is asked. Either way the line
naming the writer says so. A complete summary is never refused for its length.

The reply is limited by the model's own output limit and context window. `thinkingLevel` is sent with the request.

### Replacement prompt

`prompt` replaces the plugin's handover prompt in that request. A `same-model` summarizer with a
`prompt` sends it to the current chat model; a `specified` one sends it to the listed models in turn. Placeholders:

| Placeholder | Value |
|---|---|
| `{{conversation}}` | the messages being summarized, serialized the way Pi does it |
| `{{previousSummary}}` | the previous compaction summary, if any |
| `{{turnPrefix}}` | the beginning of a split turn, if any |
| `{{customInstructions}}` | the text after `/compact`, if any |

A placeholder you leave out is appended in a labeled block when it has a value, so the conversation is always
included. Unknown placeholders are rejected when the configuration is loaded. Read and modified files are appended as `<read-files>` and
`<modified-files>` tags, and a note over 50,000 characters is shortened, as under [Model only](#model-only). Paths
are not checked in the reply to your own prompt.

## After a compaction

In the terminal UI and in RPC hosts, every saved compaction is followed by one line naming the model that wrote
the summary, including Pi's own summaries. A virtual model is named as a route (`the route router/auto`), because
the model behind it can differ:

```
Compaction summary written by google/gemini-3.8-flash.
Compaction summary written by google/gemini-3.8-flash. The summary was shortened from 61,204 to 28,950 characters.
Compaction summary written by openai-codex/gpt-6-astra, the chat model (Pi's own summary).
```

In the terminal UI the line sits above the input box until your next message or the next compaction; RPC hosts
receive it as a notification. JSON and print runs show nothing.

![The terminal UI after a compaction, with the line that names the model that wrote the summary](docs/compact-writer.png)

The picture is the terminal UI after `/compact` in an offline test run with fake models. It keeps the real spacing between the
result, the writer line and the input box; only the local folder path in the footer is blanked.

A summary written through this extension also carries two things Pi's own summaries do not:

- **A request to keep what later turns need**: the [handover prompt](#model-only) asks for your rules, the open
  steps with their exact paths and errors, and any `context-evidence:<sha256>` reference of a kept fact. A
  [replacement prompt](#replacement-prompt) gets the request in its system prompt.
- **One recovery section** at the end, between `<context-recovery>` tags: the path of the session transcript, the
  newest compacted user messages word for word (oldest first, without duplicates, at most 1,000 characters each and
  8,000 in total), and the name of the model that wrote the summary. It is rebuilt on every compaction, from the
  active branch, and the previous one is removed before the summarizer sees the previous summary. A message you
  deleted is left out, and an edited one is listed as it now reads.

## Idle compaction

Off unless configured. Provider prompt caches expire after a period without requests. After that, the next turn
resends the whole context at the uncached price. With `idle`, the extension compacts the session while it
sits idle after the cache has gone cold, so your next message resends a short summary instead.

Resending a long context at the uncached price costs more on every turn than resending a short summary, and a summary
written by a cheaper model costs less again. The extension waits for the cache to go cold before it compacts, and
your next turn starts from the summary.

The quickest way to turn it on for all chats is a command:

| Command | Effect |
|---|---|
| `/compact-idle on [minutes]` | Turns it on in `~/.pi/agent/pi-controlled-compactor.json` (`default.idle`), optionally with a new wait. |
| `/compact-idle off` | Turns it off there. Your minutes and token floor stay in the file for the next `on`. |
| `/compact-idle` or `/compact-idle status` | Shows the global setting and what applies to this session, naming any model or session setting that overrides it. |

The command edits only `default.idle`, keeps the rest of the file and its permissions, and refuses to touch
a file that does not parse. It takes effect from the end of the next turn. Model and session settings still win
over the global one.

`idle` is a layer field like the others, so it works for all chats (`default`), per chat model (`models`)
and per session (a named profile selected with `/compact-profile`):

```json
{
  "version": 2,
  "default": { "idle": { "afterIdleMinutes": 60 } },
  "models": {
    "openai-codex/gpt-6-astra": {
      "summarizer": { "mode": "specified", "models": ["google/gemini-3.8-flash"] },
      "idle": { "minContextTokens": 200000 }
    },
    "zai/glm-5.3": { "idle": { "enabled": false } }
  },
  "profiles": {
    "no-idle": { "idle": { "enabled": false } },
    "idle-fast": { "idle": { "afterIdleMinutes": 10 } }
  }
}
```

| Field | Meaning |
|---|---|
| `enabled` | `true` or `false`. Defaults to `true` once any layer sets `idle`. |
| `afterIdleMinutes` | 1 to 1440, default 60. How long after a run ends to wait. Set it to your provider's cache retention: the extension cannot see when a cache actually expires. |
| `minContextTokens` | Default 50000. Smaller contexts are left alone; resending them costs less than a summary. |

Fields merge one at a time through the same layers as the [precedence](#precedence) list, from the named profile
down to the user `default`: session profile, session overrides, then the `models`, `providers` and `default` entries,
the project's over the user's at each level. In the example, astra waits 60 minutes (from `default`) and needs
200000 tokens (from its model entry). `/compact-profile no-idle` turns it off for the current session only, and
`/compact-profile reset` restores the inherited setting. `/compact-profile native` also turns it off for the
session, because Pi's own behavior has no idle compaction. A `summarizer` of mode `native` in a layer says nothing
about idle compaction: only the `idle` fields of the layers decide.

`idle` is a trigger, not a summarizer choice. A layer with only `idle` compacts with Pi's native summarizer; add a
`specified` summarizer or a `prompt` to use a configured one, exactly as for `/compact`.

The timer starts when a run ends. Any new prompt, input, model switch, compaction or shutdown cancels it. When it
fires, the extension compacts only if Pi is idle, has no queued messages and reports at least `minContextTokens`
of context. One idle period compacts at most once. Print and JSON runs never schedule it.

## Failures

A configured compaction is rejected when the summarizer returns no text, stops because of a length limit, errors,
is aborted or tries to call a tool. A partial summary is never stored.

With several models listed, the next one is asked first (see [Fallback order](#fallback-order)); what follows happens
when none of them could write the summary.

With the default `failurePolicy: "fail"`, compaction is canceled and the chat is unchanged. Pi does not silently fall
back to its native summarizer, because that would send your history to a model you did not choose for compaction.
Pi reports this cancellation as `aborted` in `session_compact_failed`.

### After a typed `/compact` fails

A box says what happened and offers a way to compact right then:

```
Not compacted: gemini-3.8-flash is not answering
Your chat is unchanged. Compacting once with gpt-6-astra changes no setting.

  Try gemini-3.8-flash again
  Compact once with gpt-6-astra, this chat's own model
  Not now
```

With several models listed, the box names each one's reason:

```
Not compacted: none of your 2 summary models could write it
gemini-3.8-flash is not answering. gpt-6-mini has no sign-in.
Your chat is unchanged. Compacting once with gpt-6-astra changes no setting.

  Try all 2 again
  Compact once with gpt-6-astra, this chat's own model
  Not now
```

When the box does not already give each listed model's reason, a line such as `Try all asks: A, B.` names the models
the choice will ask.

Until a compaction succeeds, a note above the input and a footer line stay in the chat. The footer line reads
`Not compacted: type /compact-once`. When the model that failed is the chat's own, it reads
`Not compacted: switch chat model`, and when the summary could not be saved, `Not compacted: type /compact`.

The reason is one of a fixed set: the model is not answering, sent nothing in time, answered with an error, is not in your model list, has
no sign-in, hit its usage limit or is out of credit; its reply was cut off or empty; the chat is too large for it; the summary could not be saved; or the compactor settings are invalid, or no longer block a
retry. The plugin's own messages never contain provider text.
When the model that failed is the chat's own, there is no one-time choice: switch this chat's model, then type
`/compact-once`. A choice that would ask a model the box did not name asks nothing, and the box is shown again naming
the current one. One case names none: after a summary could not be saved and compaction was then switched to native, the
box shown again can offer only Not now.

### `/compact-once`

Compacts this chat once with its own model, whether or not anything failed. It changes no setting and no profile
choice, and Pi saves the summary like any other compaction. The next compaction asks your listed models again. With
a summary model or a `prompt` configured, the chat model gets the same request a listed model would, with the same
`thinkingLevel`. With neither, it
writes the summary with Pi's own prompt. When Pi splits a turn there, the extension adds a `[HISTORY]` and a
`[TURN_PREFIX]` label to Pi's separator, saying where each part came from. If the plugin's size check finds the chat too large for that request,
Pi's own summary by the chat model is tried instead. If that fails too, Pi prints its own error, which can include
the provider's reply. Text typed after the command is passed on like text after `/compact`. Typed during a
reply, it waits for the reply to end; if the chat's model changes before then, nothing is compacted. If Pi compacts
the chat first, the waiting run is dropped, and the line naming the summary's writer says so. While Pi is already
compacting, it asks you to type it again when that finishes. Escape stops the compaction.

### Automatic and idle compaction

No box opens. One error message says how to compact, the first time only until a compaction succeeds, and the note
and footer line stay.

### Other cases

- **`failurePolicy: "native"`.** Pi runs its native compaction instead, and the line after it says that Pi wrote the
  summary and why. It does so only after every listed model has failed. A real cancellation (Escape) never falls back.
- **Invalid configuration** cancels compaction. A notice names the file and, where possible, the line and
  column or the field, never its contents. A file with many errors shows the first five and how many more there are.
  A file without `"version": 2` was written for an earlier release: it is refused, nothing is migrated, and the notice
  says to add `"version": 2` and write the settings as shown here. Fix the file, or type `/compact-once`.
  `/compact-profile native` still returns the session to Pi's own compaction.
- **Pi's own summary fails.** The same box, note and footer line are shown. The model that failed is then the
  chat's own, so the box has no one-time choice.

The note and footer line are not saved in the session, so restarting Pi drops them. A host that keeps them across an
extension reload shows them until the next compaction succeeds. JSON and print runs show no box, note or notice.

The handover prompt and a replacement prompt are not split into parts. If the history does not fit a model's
context window, that model is passed over before any request. List a model with a large enough window, or set
`failurePolicy: "native"`.

## Status in the TUI

While a configured compaction runs, the footer shows `Manual compact (<model>)`, `Auto compact (<model>)` or, for
[idle compaction](#idle-compaction), `Idle compact (<model>)`. The status
disappears when compaction finishes, fails or is canceled. Native compaction never shows it, and print, JSON and RPC
modes never show the running status. The writer line and the failure note are described under
[After a compaction](#after-a-compaction) and [Failures](#failures).

## Data and privacy

- The extension makes model requests only during a compaction: the compactions a profile asks for, and one
  compaction by the chat's own model when you type `/compact-once` or choose it in the box. A listed model can be
  tried up to 1 + `summaryRetries` times before the next one is asked. A compaction takes a second request when the
  reply is over 50,000 characters, or when Pi's own prompt is used and Pi splits a turn. Each try sends your history
  again, and each request may be billed.
- It sends only the material of the compaction being run, and only to the providers you configured.
- The extension's notices and status lines contain no conversation text, provider responses or credentials. When Pi's
  own summary fails, Pi prints its own error, which can include the provider's reply.
- The recovery section repeats your own messages and the transcript path inside the summary, so the chat model
  receives them with the summary.
- It stores only the per-session profile choice. The summary is saved by Pi as part of the compaction result, also
  for a one-time compaction.

## Status

0.1.5 is an early release of this fork. Built and tested as described below. Untested with real providers: overflow-triggered compaction, idle compaction against a provider's cache expiry, and falling back to a later model. Not included: the reconciliation pass named below. New in 0.1.5: when a listed summary model cannot write, the next listed one is asked, so each listed model can receive the history being compacted. 0.1.4 was tagged on GitHub but never reached npm, and 0.1.5 carries its changes. Since 0.1.3, a summary model without a `prompt` of your own writes a short handover note. It can still miss a rule.

- **Tested automatically:** every strategy, profile precedence, project trust gating, session profiles across
  restarts, failures, cancellation and status cleanup. The tests use a real Pi `AgentSession` and fake
  providers. A tmux suite drives the real Pi TUI with offline providers through native, model-only, failing (the box,
  `/compact-once`, failed automatic and idle compactions), broken-config, automatic-threshold, idle-compaction (`/compact-idle on`, then an idle compaction after one
  minute), edited-model-name and restart scenarios. The offline suites run against Pi 1.11.0.
- **Tested with real models:** in a trial, the maintainer compacted constructed Claude and GPT trial chats with a local Qwen model
  writing the summaries, on Pi 1.11.0, on an earlier build, before the failure box and `/compact-once` were added. The trial chats were built for the test, not
  taken from everyday use, and no real-model run on Linux is recorded yet. The upstream project tried a few real providers.
  Overflow-triggered compaction has not been reproduced with a real provider. Idle compaction has not yet been run against a real
  provider's cache expiry; `afterIdleMinutes` is your statement of the cache retention.
- **Not included:** a reconciliation pass that resolves contradictions between the two parts of a split-turn summary
  that Pi's own prompt wrote. The labels only mark which part is which.

## Development

```bash
npm install
npm run lint             # ESLint, type-aware on src
npm run check            # typecheck, unit, cases and Pi SDK contract tests (offline)
npm run build            # dist/
npm run test:package     # pack, leak scan, clean install, load with plain Node
npm run test:e2e         # real Pi TUI in tmux with offline fake providers (needs tmux)
```

`PSC_E2E_ENTRY=dist npm run test:e2e` runs the tmux suite against the built package. To load your working copy in
Pi, run `pi -e ./src/index.ts`.

## License

[MIT](LICENSE)

## Credit and repository

This project is a fork of [Maolon/pi-simple-compact](https://github.com/Maolon/pi-simple-compact), MIT licensed. The upstream license and copyright line are kept in [LICENSE](LICENSE). The source for this fork is at [LocalhostRonin/pi-controlled-compactor](https://github.com/LocalhostRonin/pi-controlled-compactor).
