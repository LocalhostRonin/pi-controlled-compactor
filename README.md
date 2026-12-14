# pi-controlled-compactor

Choose the model and the prompt [Pi](https://pi.dev) uses when it compacts a session, and optionally
compact an idle session once its prompt cache has gone cold. Nothing else changes. With no configuration this
extension does nothing at all: Pi compacts exactly as it always does.

```bash
pi install npm:pi-controlled-compactor
```

## Why

Compaction summarizes old history so a long session fits the context window again. Pi runs it with your
current chat model and its built-in prompt. That is a good default, but sometimes you want something else:

- **A different summarizer.** Chat with a strong, expensive model and compact with a fast, cheap one, or use a model
  with a bigger context window for the summary.
- **Your own prompt.** Keep the details your work depends on, in the shape you want.
- **Cold-cache compaction.** Provider prompt caches expire while you are away. The next message then resends the
  whole context at the uncached price, which for a long session on a frontier model can cost dollars per turn.
  [Idle compaction](#idle-compaction) compacts the session while it sits idle after the cache has gone cold, so you
  come back to a short summary instead. Turn it on with `/compact-idle on`.

pi-controlled-compactor does this **only inside compaction**. It never changes your chat model, thinking level, Pi's own
trigger thresholds, tools, session history, `/tree` branch summaries or any other hook. The one trigger it adds,
idle compaction, is off until you turn it on.

## How it works

```
 Pi decides to compact (/compact, threshold or overflow)
   or idle compaction calls Pi's compact after the cache went cold (opt-in)
            │
            ▼
 session_before_compact ──► resolve summarizer ──► none / native ──► return nothing: Pi compacts natively
                                   │
                                   ├── model only ────────► Pi's own compact() with another model
                                   └── prompt ────────────► one request with your prompt
                                   │
                                   ▼
               one summary + Pi's own boundary ──► Pi stores it as a normal compaction entry
```

Pi still prepares the compaction: which messages are summarized, where the retained tail starts and how many tokens
were used. The extension only produces the summary text. Raw history stays in Pi's session file, and the result is
an ordinary Pi compaction entry.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`). Tested with 0.87.1 and 1.1.0; other versions are untested.
- Node.js 22.16 or newer.

## Install

```bash
pi install npm:pi-controlled-compactor
```

Use `-l` to install into the current project (`.pi/settings.json`) instead of your personal settings, or try it
for one run with `pi -e npm:pi-controlled-compactor`. Pin versions with `npm:pi-controlled-compactor@0.2.0`.

Nothing changes until you add a profile.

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
credentials. Run `/compact` and the summary comes from Gemini through Pi's own compaction prompt, while chat stays on
astra. During the compaction the footer shows `Manual compact (gemini-3.8-flash)` (`Auto compact (...)` for automatic
ones). Use `default` instead of `models` to compact every chat model this way.

Then, to stop paying for a cold cache after a break, run:

```
/compact-idle on 60
```

From now on, a session left idle for 60 minutes is compacted before you come back (see
[Idle compaction](#idle-compaction)).

> **Privacy.** A configured summarizer receives the history being compacted, including tool calls and tool output,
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
| `mode` | `native`: Pi compacts, as it does with no configuration. `same-model`: the current chat model writes the summary. `specified`: the model named in `models` writes it. |
| `models` | `specified` only, required: `provider/modelId` strings. The first one is used. |
| `prompt` | Replace Pi's compaction prompt (see [Replacement prompt](#replacement-prompt)). |
| `thinkingLevel` | Summarizer reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Compaction only. |
| `failurePolicy` | `fail` (default) or `native`. See [Failures](#failures). |

A `same-model` summarizer with no `prompt` does not intercept compaction: Pi compacts as usual, so a
`thinkingLevel` or `failurePolicy` on its own changes nothing. It only adjusts a summarizer that runs.

The file also accepts `limits`, `due`, `compactNow` (in any layer), `memoryDir`, and a `sessions` table in the user
file. This release checks `limits`, `due`, `compactNow` and `memoryDir` and does not act on them yet. In a `sessions`
entry, the `overrides` layer does apply to that session, for `summarizer` and `idle`, at position 2 of the
[precedence](#precedence) below. The entry's `label`, `memoryDir` and `replacedBy` are checked and not acted on. Any
other key is refused.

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

With a `specified` summarizer and no `prompt` (and optionally a `thinkingLevel`), the extension calls Pi's exported `compact()` helper with that
model. Pi's prompt, split-turn handling, file tracking and result format stay exactly as they are.

When Pi splits a turn, it summarizes the history and the beginning of the split turn separately and joins the two
parts. The extension adds a `[HISTORY]` and a `[TURN_PREFIX]` label to Pi's separator. The labels say where each part
came from, not which one is more reliable: a turn prefix can quote old tasks. Each label tells the model to resolve
conflicting status from explicit completion evidence and the retained messages. If the separator is missing or
appears more than once, the summary passes through unchanged.

### Replacement prompt

`prompt` replaces Pi's compaction prompt with one request to the summarizer. A `same-model` summarizer with a
`prompt` sends it to the current chat model; a `specified` one sends it to the named model. Placeholders:

| Placeholder | Value |
|---|---|
| `{{conversation}}` | the messages being summarized, serialized the way Pi does it |
| `{{previousSummary}}` | the previous compaction summary, if any |
| `{{turnPrefix}}` | the beginning of a split turn, if any |
| `{{customInstructions}}` | the text after `/compact`, if any |

A placeholder you leave out is appended in a labeled block when it has a value, so the conversation is always
included. Unknown placeholders are rejected when the configuration is loaded. Read and modified files are appended as `<read-files>` and
`<modified-files>` tags, like Pi does.

## Idle compaction

Off unless configured. Provider prompt caches expire after a period without requests. After that, the next turn
resends the whole context at the uncached price. With `idle`, the extension compacts the session while it
sits idle after the cache has gone cold, so your next message resends a short summary instead.

For example, a `gpt-6-astra` session at 600k tokens costs about $12 to resend uncached (input above 272k tokens is
$20/M, against $2/M from cache). Compacting it with `gemini-3.8-flash` costs about $0.20, and the next turn starts
from a summary of a few tens of thousands of tokens. Compacting while the cache is still warm would save nothing on
the summary itself, because Pi's summary requests do not use the prompt cache. The extension therefore waits for the
cache to go cold.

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

- **`failurePolicy: "fail"` (default).** Compaction is canceled and a short notice explains why. Pi does not
  silently fall back to its native summarizer, because that would send your history to a model you did not choose
  for compaction. Pi reports this cancellation as `aborted` in `session_compact_failed`; the public hook result has
  no way to report an error message.
- **`failurePolicy: "native"`.** Pi runs its native compaction instead, and a warning says so. A real cancellation
  (Escape) never falls back.
- **Invalid configuration** cancels compaction with a notice that names the file and, where possible, the line and
  column or the field, never its contents. A file with many errors shows the first five and how many more there are.
  A file without `"version": 2` was written for an earlier release: it is refused, nothing is migrated, and the notice
  says to add `"version": 2` and write the settings as shown here. Fix the file or run `/compact-profile native`.

The model-only and replacement-prompt strategies are not split into parts. If the history does not fit the
summarizer's context window, they fail before any request. Pick a summarizer with
a large enough window, or set `failurePolicy: "native"`.

## Status in the TUI

While a configured compaction runs, the footer shows `Manual compact (<model>)`, `Auto compact (<model>)` or, for
[idle compaction](#idle-compaction), `Idle compact (<model>)`. The status
disappears when compaction finishes, fails or is canceled. Native compaction never shows it, and print, JSON and RPC
modes are not affected.

## Data and privacy

- The extension makes model requests only when a profile asks for them, and only during compaction.
- It sends only the material of the compaction being run, and only to the providers you configured.
- Notices and diagnostics contain no conversation text, provider responses or credentials.
- It stores only the per-session profile choice and the compaction result Pi already stores.

## Status

0.2 is an early release.

- **Tested automatically:** every strategy, profile precedence, project trust gating, session profiles across
  restarts, failures, cancellation and status cleanup. The tests use a real Pi `AgentSession` and fake
  providers. A tmux suite drives the real Pi TUI with offline providers through native, model-only, failing,
  broken-config, automatic-threshold, idle-compaction (`/compact-idle on`, then an idle compaction after one
  minute) and restart scenarios. The offline suites run against Pi 0.87.1 and
  1.1.0.
- **Tested by hand:** a few real providers, including a cross-provider summarizer. Other
  providers have not been tried. Overflow-triggered compaction has not been reproduced with a real provider. Idle compaction has not yet been run
  against a real provider's cache expiry; `afterIdleMinutes` is your statement of the cache retention.
- **Not included:** a reconciliation pass that resolves contradictions between the two parts of a split-turn summary.
  The labels only mark which part is which.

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
Pi, run `pi -e ./src/index.ts`. See [AGENTS.md](AGENTS.md) for conventions and the release flow.

## License

[MIT](LICENSE)
