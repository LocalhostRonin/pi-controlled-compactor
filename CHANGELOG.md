# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Before 1.0, minor versions may break.

## [Unreleased]

## [0.1.5] - 2026-12-28

0.1.4 was tagged on GitHub but never reached npm. 0.1.5 carries its changes, listed below; anyone using the extension
sees no difference between the two. The only other change is a fix to one test.

**Every model listed in `models` can now receive the chat history being compacted.** A later model is asked when an
earlier one cannot write the summary. Check your list before updating, and keep only providers you trust with that data.

### Known limits
- Fallbacks are tested with stand-in models; this version has not been tried with real providers.
- In RPC hosts, the window that offers to stop waiting can replace another extension's window, and does not name its
  chat.
- The later request that shortens a very long note gets no such window.
- Version 0.1.3 and older refuse the new settings keys. Update first, then add them.

### Changed
- Every model listed in `models` can now be asked, so the history being compacted can reach a later one. Before, only
  the first was used.
- A listed model that answers with an error is asked twice more before the next one. A usage limit or no credit moves
  to the next one at once.
- The note that stays after a failed compaction no longer repeats each model's reason, so a small page does not cut
  off how to compact. The box and the automatic message still give the reasons.

### Added
- Fallback models: when a listed model cannot write the summary, the next listed one is asked. The line after a
  compaction names the writer and why earlier models were skipped; when all fail, the box and the automatic message name
  each reason.
- `summaryRetries` (default 2) and `silenceTimeoutSeconds` (default 120) summarizer settings.
- `modelSilenceTimeoutSeconds` sets the wait for single models, for providers that send nothing until the reply is
  finished.
- RPC hosts name the summary model being waited for. After 60 seconds of silence a window offers to stop waiting for
  it and ask the next one.

## [0.1.4] - 2026-12-28

Tagged on GitHub and never published to npm. Its changes are listed under 0.1.5.

## [0.1.3] - 2026-12-26

With a summary model set and no `prompt` of your own, compaction now writes a short handover note.

### Known limits
- A summary can still lose a rule now and then. Check the note, or repeat a rule that must not be lost.
- The short note is not much faster to write. On one long chat it took 110 and 115 seconds in two runs with a local
  model, against 123 seconds before.
- A custom adapter written against 0.1.2 and passed to `registerControlledCompactor` can fail: a request's
  `summarizer.prompt` may now be unset, and the session port no longer has `complete`.

### Changed
- **New default summary for everyone who sets a summary model.** A summarizer without `prompt` now gets the plugin's
  own handover prompt in place of Pi's: a new short note (memory files to read first, goal and your rules, where
  things stand, next steps), not a longer copy of the previous summary. With no configuration, or with `native`, Pi
  compacts as before. See [Model only](README.md#model-only).
- A summary over 50,000 characters is sent back to the same model once to be shortened, and the writer line says so.
  A complete summary is no longer refused for its length, including a replacement prompt's over 32,000 characters.
- The summary request no longer caps the reply at 80% of Pi's `reserveTokens`; the model's own output limit applies.
- The previous summary's file lists are no longer sent back to the model, so each list appears once.
- `/compact-once` now uses the configured `thinkingLevel` when a summary model or a `prompt` is set. Before, it used the
  chat's own level. A `thinkingLevel` on its own still changes nothing there.

### Added
- Paths the handover note lists under "Read first" that appear nowhere in what was sent are marked as not found.

### Fixed
- `thinkingLevel` now reaches the request of a replacement `prompt`.

## [0.1.2] - 2026-12-25

### Added
- A choice box after a typed `/compact` fails, also when Pi's own summary fails: try the listed model again, compact
  once with the chat's own model, or not now. When the chat's own model failed, it says to switch models instead
  of offering the one-time choice.
- `/compact-once`: one compaction by the chat's own model, changing no setting or profile choice. Pi saves the
  summary as usual. A run waiting for a reply says so if it is dropped because the chat was compacted first.
- A note above the input that says how to compact, until a compaction succeeds.

### Changed
- A failed compaction says why in a short fixed reason and how to compact, in place of an error notice that named
  `/compact-profile native`. The `Compaction failed: ...` status line now reads `Not compacted: ...`.
- Automatic and idle failures show one error message until a compaction succeeds.

## [0.1.1] - 2026-12-24

### Added
- One line after every saved compaction, in the terminal UI and RPC hosts, naming the model that wrote the summary,
  Pi's own summaries included.
- A `Compaction failed: ...` status line that stays in the chat until a compaction succeeds, also when Pi's own
  summary fails.
- One `<context-recovery>` section at the end of every summary this extension writes: the transcript path, the newest
  compacted user messages word for word and the writer's name.
- The summarizer is asked to keep goals, constraints, verified facts, exact paths, open items and
  `context-evidence:<sha256>` references.

### Changed
- Built and tested against Pi 1.11.0, which needs Node.js 22.19 or newer.
- Failure notices say why. With `failurePolicy: "native"` the fallback is reported after Pi's summary is saved,
  in the line that names its writer.
- Nothing is printed to stderr in JSON and print runs.
- A version tag publishes to npm through trusted publishing, with provenance, after every CI check passes.

### Removed
- The typed pipeline, the built-in `deterministic-facts` reducer and custom reducers. `pipeline` is no longer a
  config key: a profile that contains it is rejected as an unknown field, and compaction is canceled until the key is
  removed. The model-only summarizer and the replacement prompt are unchanged.
- Public exports `BUILTIN_REDUCER_NAMES`, `createCompactReducerRegistry`, the `reducers` option of
  `registerControlledCompactor`, and the types `HistoryItem`, `HistoryKind`, `NonLlmReducer`, `PipelineOptions`,
  `PipelineRoute`, `ReducerInput`, `SummarySharedContext` and `ToolInteraction`.

## Maolon/pi-simple-compact

Releases below this heading are Maolon/pi-simple-compact history, published under that package name before this fork.
Their config filenames are the upstream ones. Their numbers are upstream's own: upstream 0.1.1 is not this fork's 0.1.1.

### 0.2.1 - 2026-10-09

### Changed
- README: idle (cold-cache) compaction is introduced in the opening, Why and How it works sections, with the
  cost case and `/compact-idle on`; examples use current models (`openai-codex/gpt-6-astra`, `google/gemini-3.8-flash`).
  No code changes.

### 0.2.0 - 2026-10-09

### Added
- `idleCompact` profile setting: compact an idle session once the chat provider's prompt cache has gone cold, so
  the next turn does not resend the whole context uncached. Off unless configured. Works at every profile layer
  (session, model, default) with per-field precedence.
- `/compact-idle [on [minutes]|off|status]` turns idle compaction on or off for all chats and shows what applies to
  the current session.

### 0.1.1 - 2026-10-07

### Changed
- Released from CI through npm trusted publishing (OIDC), with provenance. No functional changes from 0.1.0.

### 0.1.0 - 2026-10-07

First public release.

### Added
- Compact-only Pi extension, inert until configured: with no profile, Pi compacts natively.
- Profiles from `~/.pi/agent/pi-simple-compact.json` and, for trusted projects with `.pi/settings.json`,
  `<project>/.pi/pi-simple-compact.json`: `default`, per-chat-model `models` and named `profiles`, resolved per field.
- `/compact-profile <name|native|reset>`, stored per session branch and restored on reload.
- Model-only summarizer through Pi's own `compact()`, with `[HISTORY]`/`[TURN_PREFIX]` labels on split-turn summaries.
- Replacement prompt with `{{conversation}}`, `{{previousSummary}}`, `{{turnPrefix}}` and `{{customInstructions}}`.
- Typed pipeline with per-kind routes, the `deterministic-facts` reducer, trusted custom reducers, and parts with a
  running checkpoint for stages larger than one request.
- Compact-only `thinkingLevel`.
- Fail-closed failures by default, optional `failurePolicy: "native"`.
- TUI footer status while a configured compaction runs.
- tmux end-to-end suite with offline fake providers.
