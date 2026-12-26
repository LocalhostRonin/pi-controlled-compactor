// End-to-end tests: drive the real Pi TUI in tmux with this extension and deterministic offline
// providers (tests/e2e/fake-provider.ts). No credentials, network or user Pi configuration are
// used: every scenario runs in its own temporary agent directory, project and session directory,
// and only its own uniquely named tmux session is ever killed.
//
// Usage: npm run test:e2e [-- <scenario-name>...]
// Env:   PSC_E2E_ENTRY=dist   load the compiled dist/index.js instead of src/index.ts
//        PSC_E2E_KEEP=1       keep temp directories and write pane captures to e2e-artifacts/
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(".");
const piBin = join(root, "node_modules", ".bin", "pi");
const entry = process.env.PSC_E2E_ENTRY === "dist" ? join(root, "dist", "index.js") : join(root, "src", "index.ts");
const fakeProvider = join(root, "tests", "e2e", "fake-provider.ts");
const keep = process.env.PSC_E2E_KEEP === "1";
const artifacts = join(root, "e2e-artifacts");

function tmux(...args) {
  return execFileSync("tmux", args, { encoding: "utf8" });
}

class PiSession {
  constructor(name, { settings = {}, model = "e2e-chat/chat" } = {}) {
    this.name = name;
    this.dir = mkdtempSync(join(tmpdir(), "psc-e2e-"));
    this.agentDir = join(this.dir, "agent");
    this.cwd = join(this.dir, "project");
    this.sessionDir = join(this.dir, "sessions");
    for (const dir of [this.agentDir, this.cwd, this.sessionDir]) mkdirSync(dir, { recursive: true });
    // A tiny retained tail so two short turns leave history to compact.
    writeFileSync(join(this.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1, ...settings } }));
    this.model = model;
    this.tmuxName = `psc-e2e-${process.pid}-${name}`;
    this.captures = [];
    this.sawStatus = false;
  }

  writeConfig(config) {
    writeFileSync(join(this.agentDir, "pi-controlled-compactor.json"), typeof config === "string" ? config : JSON.stringify(config, null, 2));
  }

  async start({ continueSession = false } = {}) {
    const args = [
      "--no-extensions", "-e", entry, "-e", fakeProvider,
      "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "--no-themes", "--no-tools",
      "--session-dir", this.sessionDir, "--model", this.model,
      ...(continueSession ? ["--continue"] : []),
    ];
    const env = [
      `PI_CODING_AGENT_DIR=${this.agentDir}`, "PI_OFFLINE=1", "PI_SKIP_VERSION_CHECK=1", "PI_TELEMETRY=0",
      "PSC_E2E_SUMMARY_DELAY_MS=2500", `PSC_E2E_REQUEST_LOG=${join(this.dir, "summary-requests.log")}`,
    ];
    const quoted = [piBin, ...args].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    tmux("new-session", "-d", "-s", this.tmuxName, "-x", "160", "-y", "50", "-c", this.cwd, `env ${env.join(" ")} ${quoted}`);
    const modelId = this.model.split("/")[1];
    await this.waitForPane((pane) => pane.includes(`(e2e-chat) ${modelId}`), "Pi startup");
  }

  pane() {
    const text = tmux("capture-pane", "-p", "-J", "-t", this.tmuxName);
    this.captures.push(text);
    this.sawStatus ||= /(Manual|Auto) compact \(/.test(text);
    this.sawAutoStatus ||= text.includes("Auto compact (summary)");
    this.sawIdleStatus ||= text.includes("Idle compact (summary)");
    if (this.captures.length > 50) this.captures.shift();
    return text;
  }

  async type(text) {
    tmux("send-keys", "-t", this.tmuxName, "-l", text);
    await delay(400);
    tmux("send-keys", "-t", this.tmuxName, "Enter");
  }

  key(...keys) {
    tmux("send-keys", "-t", this.tmuxName, ...keys);
  }

  async prompt(text) {
    const before = this.messages("assistant").length;
    await this.type(text);
    await this.waitFor(() => this.messages("assistant").length > before, `reply to "${text}"`);
  }

  async waitFor(check, what, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // Snapshot the screen on every poll so transient UI (the running status) is observable.
      if (this.alive()) this.snapshot();
      const value = check();
      if (value) return value;
      await delay(200);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  snapshot() {
    try {
      this.pane();
    } catch (error) {
      // Pi can exit between the liveness check and the capture, which is what a wait for /quit expects.
      if (this.alive()) throw error;
    }
  }

  // The TUI wraps long notices, so their text is compared with whitespace collapsed.
  shows(text) {
    return this.pane().replace(/\s+/g, " ").includes(text);
  }

  waitForPane(check, what, timeoutMs) {
    return this.waitFor(() => (check(this.pane()) ? true : undefined), what, timeoutMs);
  }

  entries() {
    if (!existsSync(this.sessionDir)) return [];
    return readdirSync(this.sessionDir).filter((file) => file.endsWith(".jsonl")).sort()
      .flatMap((file) => readFileSync(join(this.sessionDir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  }

  messages(role) {
    return this.entries().filter((item) => item.type === "message" && item.message.role === role);
  }

  summaryRequests() {
    const log = join(this.dir, "summary-requests.log");
    return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  }

  modelChanges() {
    return this.entries().filter((item) => item.type === "model_change" || item.type === "thinking_level_change");
  }

  compactions() {
    return this.entries().filter((item) => item.type === "compaction");
  }

  async quit() {
    await this.type("/quit");
    await this.waitFor(() => !this.alive(), "Pi to exit");
  }

  alive() {
    return spawnSync("tmux", ["has-session", "-t", this.tmuxName]).status === 0;
  }

  close(failed) {
    if (this.alive()) spawnSync("tmux", ["kill-session", "-t", this.tmuxName]);
    if (failed || keep) {
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, `${this.name}.pane.txt`), this.captures.slice(-5).join("\n=====\n"));
    }
    if (!keep) rmSync(this.dir, { recursive: true, force: true });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function seed(pi) {
  await pi.prompt("first synthetic prompt alpha");
  await pi.prompt("second synthetic prompt beta");
}

async function compactAndWait(pi) {
  const before = pi.compactions().length;
  await pi.type("/compact");
  return pi.waitFor(() => pi.compactions()[before], "a compaction entry");
}

const ONCE_CHOICE = "Compact once with chat, this chat's own model";
const BROKEN_NOTE = [
  "Not compacted: broken answered with an error.",
  "To compact now with chat: /compact-once",
  "To try again: /compact",
];

/** The box is up once its last choice is drawn; a key sent earlier goes to the editor. */
const waitForBox = (pi, title) => pi.waitForPane((pane) => pane.includes(title) && pane.includes("Not now"), `the "${title}" box`);
const boxClosed = (pi) => pi.waitForPane((pane) => !pane.includes("Not now"), "the box to close");

const summarizedBy = (model) => ({ version: 2, default: { summarizer: { mode: "specified", models: [model] } } });
// One attempt, so each request count in these scenarios is one failed compaction; "next-listed-model-writes" owns retrying.
const BROKEN_ONCE = {
  version: 2,
  default: { summarizer: { mode: "specified", models: ["e2e-summary/broken"], summaryRetries: 0 } },
};
const occurrences = (text, part) => text.split(part).length - 1;

/** Scenario-specific Pi settings and chat model; the rest use the defaults. */
const scenarioOptions = {
  "threshold-auto-compaction": { model: "e2e-chat/small", settings: { reserveTokens: 5_000 } },
  "failed-automatic-compaction-opens-no-box": { model: "e2e-chat/small", settings: { reserveTokens: 5_000 } },
};

const scenarios = {
  async "zero-config-native"(pi) {
    await pi.start();
    await seed(pi);
    const compaction = await compactAndWait(pi);
    assert(compaction.fromHook === false, "zero-config compaction must be Pi's own (fromHook false)");
    assert(compaction.summary.includes("E2E-NATIVE-SUMMARY from e2e-chat/chat"), "native summary comes from the chat model");
    assert(!pi.sawStatus, "no extension status in zero-config mode");
    await pi.waitFor(() => pi.shows("Compaction summary written by e2e-chat/chat, the chat model (Pi's own summary)."), "the notice naming Pi's writer");
  },

  async "model-only-alternate-summarizer"(pi) {
    pi.writeConfig({ version: 2, default: { summarizer: { mode: "specified", models: ["e2e-summary/summary"] } } });
    await pi.start();
    await seed(pi);
    const before = pi.compactions().length;
    await pi.type("/compact");
    await pi.waitForPane((pane) => pane.includes("Manual compact (summary)"), "the running compact status");
    const compaction = await pi.waitFor(() => pi.compactions()[before], "a compaction entry");
    assert(compaction.fromHook === true, "configured compaction is the extension's result");
    assert(compaction.summary.includes("E2E-ALT-SUMMARY (summary) from e2e-summary/summary"), "summary comes from the alternate model");
    assert(compaction.details?.stages?.[0]?.provider === "e2e-summary", "details name the summarizer provider");
    assert(compaction.details?.strategy === "handover-v1", "the plugin's own prompt wrote one handover note");
    await pi.waitForPane((pane) => !pane.includes("Manual compact (summary)"), "the status to clear");
    await pi.waitFor(() => pi.shows("Compaction summary written by e2e-summary/summary."), "the notice naming the writer");
    assert(compaction.summary.endsWith("Summary written by e2e-summary/summary.\n</context-recovery>"), "the summary ends with the writer's name");
    assert(compaction.summary.includes("> first synthetic prompt alpha"), "the compacted user message is quoted");
    await pi.prompt("third synthetic prompt gamma");
    await pi.waitFor(() => !pi.shows("Compaction summary written by"), "the writer line to go with the next message");
    const last = pi.messages("assistant").at(-1).message;
    assert(last.provider === "e2e-chat" && last.model === "chat", `chat continues on e2e-chat/chat (got ${last.provider}/${last.model})`);
  },

  async "edited-model-name-and-rebuilt-recovery"(pi) {
    pi.writeConfig(summarizedBy("e2e-summary/summary"));
    await pi.start();
    await seed(pi);
    await compactAndWait(pi);
    pi.writeConfig(summarizedBy("e2e-summary/second"));
    await pi.prompt("third synthetic prompt gamma");
    await pi.prompt("fourth synthetic prompt delta");
    const compaction = await compactAndWait(pi);
    assert(compaction.summary.includes("from e2e-summary/second"), "the edited name takes effect without a restart");
    assert(occurrences(compaction.summary, "<context-recovery>") === 1, "exactly one recovery section after two compactions");
    assert(compaction.summary.includes("> third synthetic prompt gamma"), "the section is rebuilt from what this run compacted");
    const [transcript] = readdirSync(pi.sessionDir).filter((file) => file.endsWith(".jsonl"));
    assert(compaction.summary.includes(join(pi.sessionDir, transcript)), "the section names the transcript");
    await pi.waitFor(() => pi.shows("Compaction summary written by e2e-summary/second."), "the notice naming the new writer");
  },

  // PICC-8: an error is retried twice by default, then the next listed model writes and the line says why.
  async "next-listed-model-writes"(pi) {
    pi.writeConfig({
      version: 2,
      default: { summarizer: { mode: "specified", models: ["e2e-summary/broken", "e2e-summary/summary"] } },
    });
    await pi.start();
    await seed(pi);
    const compaction = await compactAndWait(pi);
    const asked = pi.summaryRequests();
    assert(
      asked.slice(0, 4).join() === "e2e-summary/broken,e2e-summary/broken,e2e-summary/broken,e2e-summary/summary",
      `three attempts, then the next model (got ${asked.join()})`,
    );
    assert(compaction.summary.includes("from e2e-summary/summary"), "the summary comes from the second model");
    await pi.waitFor(
      () => pi.shows("Compaction summary written by e2e-summary/summary. Skipped: broken answered with an error."),
      "the notice naming the writer and the skipped model",
    );
    assert(!pi.shows("e2e provider failure"), "the notice repeats no provider text");
  },

  async "failed-compact-offers-the-chat-model-once"(pi) {
    pi.writeConfig(BROKEN_ONCE);
    await pi.start();
    await seed(pi);
    const modelChanges = pi.modelChanges().length;
    await pi.type("/compact");
    await waitForBox(pi, "Not compacted: broken answered with an error");
    assert(pi.shows("Your chat is unchanged. Compacting once with chat changes no setting."), "the box says what the choice costs");
    assert(pi.shows("Try broken again") && pi.shows(ONCE_CHOICE), "both ways out are offered");
    assert(!pi.shows("e2e provider failure"), "the box repeats no provider text");
    assert(pi.compactions().length === 0 && pi.summaryRequests().join() === "e2e-summary/broken", "nothing by the chat model unasked");
    pi.key("Down");
    pi.key("Enter");
    const compaction = await pi.waitFor(() => pi.compactions()[0], "the one compaction by the chat model");
    assert(compaction.summary.endsWith("Summary written by e2e-chat/chat.\n</context-recovery>"), "the recovery section names the chat model");
    await pi.waitFor(() => !pi.shows("Not compacted"), "no note or footer after a success");
    assert(pi.modelChanges().length === modelChanges, "no model or thinking level changes");
    assert(!pi.entries().some((item) => item.type === "custom"), "no session entry is written");

    await pi.prompt("third synthetic prompt gamma");
    await pi.prompt("fourth synthetic prompt delta");
    await pi.type("/compact");
    await waitForBox(pi, "Not compacted: broken answered with an error");
    assert(pi.summaryRequests().at(-1) === "e2e-summary/broken", "the listed model is asked first again");
    assert(pi.compactions().length === 1, "the choice was for one compaction only");
  },

  async "not-now-leaves-the-note-until-compact-once"(pi) {
    pi.writeConfig(BROKEN_ONCE);
    await pi.start();
    await seed(pi);
    await pi.type("/compact");
    await waitForBox(pi, "Not compacted: broken answered with an error");
    pi.key("Enter");
    await pi.waitFor(() => pi.summaryRequests().length === 2, "the second request");
    await waitForBox(pi, "Not compacted: broken answered with an error");
    assert(pi.summaryRequests().join() === "e2e-summary/broken,e2e-summary/broken", "Try again asks the listed model, not the chat model");
    pi.key("Down", "Down");
    pi.key("Enter");
    await boxClosed(pi);
    for (const line of BROKEN_NOTE) await pi.waitFor(() => pi.shows(line), `the note line "${line}"`);
    assert(pi.shows("Not compacted: type /compact-once"), "the footer says what to type");
    assert(!pi.shows("e2e provider failure"), "the note repeats no provider text");
    await pi.prompt("third synthetic prompt gamma");
    assert(pi.shows(BROKEN_NOTE[1]), "the note stays while the chat goes on");
    assert(pi.compactions().length === 0, "Not now compacts nothing");
    await pi.type("/compact-once");
    await pi.waitFor(() => pi.compactions()[0], "the compaction by the chat model");
    await pi.waitFor(() => !pi.shows("Not compacted"), "the note and footer to clear");
  },

  async "failed-automatic-compaction-opens-no-box"(pi) {
    pi.writeConfig(BROKEN_ONCE);
    await pi.start();
    for (let turn = 1; turn <= 6 && pi.summaryRequests().length === 0; turn++) {
      await pi.prompt(`threshold synthetic prompt ${turn} ${"padding ".repeat(60)}`);
      await pi.waitFor(() => pi.summaryRequests()[0], "an automatic compaction", 6_000).catch(() => undefined);
    }
    assert(pi.summaryRequests()[0] === "e2e-summary/broken", "Pi's threshold scheduler asked the listed model");
    for (const line of ["Not compacted: broken answered with an error.", "To compact now with small: /compact-once"]) {
      await pi.waitFor(() => pi.shows(line), `the note line "${line}"`);
    }
    assert(pi.shows("To compact now with small, type /compact-once."), "one red message says the way out");
    assert(!pi.shows("Not now"), "no box opens unasked");
    assert(pi.compactions().length === 0, "nothing by the chat model unasked");
  },

  async "failed-idle-compaction-opens-no-box"(pi) {
    pi.writeConfig({
      version: 2,
      default: {
        summarizer: { mode: "specified", models: ["e2e-summary/broken"], summaryRetries: 0 },
        idle: { enabled: false, minContextTokens: 1 },
      },
    });
    await pi.start();
    await pi.type("/compact-idle on 1");
    await pi.waitForPane((pane) => pane.includes("Idle compaction for all chats: on, after 1 min idle"), "the /compact-idle notice");
    await seed(pi);
    await pi.waitFor(() => pi.summaryRequests()[0], "the idle compaction", 90_000);
    for (const line of BROKEN_NOTE.slice(0, 2)) await pi.waitFor(() => pi.shows(line), `the note line "${line}"`);
    assert(pi.shows("To compact now with chat, type /compact-once."), "one red message says the way out");
    assert(!pi.shows("Not now"), "no box opens unasked");
    assert(!pi.shows("e2e provider failure"), "provider text is not repeated");
    assert(pi.summaryRequests().join() === "e2e-summary/broken" && pi.compactions().length === 0, "nothing by the chat model unasked");
  },

  async "broken-config-native-escape"(pi) {
    pi.writeConfig("{ \"default\": { \"model\": ");
    await pi.start();
    await seed(pi);
    await pi.type("/compact");
    // The TUI wraps long notices, so compare with whitespace collapsed.
    await pi.waitForPane(
      (pane) => /configuration is invalid: .*not valid JSON \(line \d+, column \d+\)/.test(pane.replace(/\s+/g, " ")),
      "the config diagnostic",
    );
    await waitForBox(pi, "Not compacted: the compactor settings are invalid");
    assert(pi.compactions().length === 0, "a broken config cancels compaction");
    pi.key("Escape");
    await boxClosed(pi);
    await pi.type("/compact-profile native");
    await pi.waitForPane((pane) => pane.includes("compaction now uses Pi's native behavior"), "the native override notice");
    const compaction = await compactAndWait(pi);
    assert(compaction.fromHook === false, "the session native override reaches Pi's own compaction despite the broken file");
  },

  async "unknown-setting-refused"(pi) {
    pi.writeConfig({ version: 2, default: { unknownSetting: { hard: 100_000 }, idle: { enabled: true, afterIdleMinutes: 30 } } });
    await pi.start();
    await seed(pi);
    await pi.type("/compact");
    // The TUI wraps long notices, so compare with whitespace collapsed.
    await pi.waitForPane(
      (pane) => /configuration is invalid: .*has unknown field "unknownSetting"/.test(pane.replace(/\s+/g, " ")),
      "the unknown-field diagnostic naming unknownSetting",
    );
    await waitForBox(pi, "Not compacted: the compactor settings are invalid");
    assert(pi.compactions().length === 0, "a file naming an unknown setting cancels compaction");
  },

  async "threshold-auto-compaction"(pi) {
    pi.writeConfig({ version: 2, default: { summarizer: { mode: "specified", models: ["e2e-summary/summary"] } } });
    await pi.start();
    let compaction;
    for (let turn = 1; turn <= 6 && !compaction; turn++) {
      await pi.prompt(`threshold synthetic prompt ${turn} ${"padding ".repeat(60)}`);
      compaction = await pi.waitFor(() => pi.compactions()[0], "an automatic compaction", 6_000).catch(() => undefined);
    }
    assert(compaction, "Pi's threshold scheduler triggered a compaction");
    assert(compaction.fromHook === true, "the automatic compaction used the configured summarizer");
    assert(compaction.summary.includes("from e2e-summary/summary"), "the alternate model wrote the automatic summary");
    assert(pi.sawAutoStatus, "the status says Auto compact while it runs");
  },

  async "idle-cold-cache-compaction"(pi) {
    // Off in the file; the command turns it on globally. The tiny e2e context needs a low floor.
    pi.writeConfig({
      version: 2,
      default: { summarizer: { mode: "specified", models: ["e2e-summary/summary"] }, idle: { enabled: false, minContextTokens: 1 } },
    });
    await pi.start();
    await pi.type("/compact-idle on 1");
    await pi.waitForPane((pane) => pane.includes("Idle compaction for all chats: on, after 1 min idle"), "the /compact-idle notice");
    const written = JSON.parse(readFileSync(join(pi.agentDir, "pi-controlled-compactor.json"), "utf8"));
    assert(written.version === 2 && written.default.summarizer.models[0] === "e2e-summary/summary", "the command keeps the other global settings");
    assert(written.default.idle.enabled === true && written.default.idle.afterIdleMinutes === 1, "the command writes the global idle setting");
    await seed(pi);
    assert(pi.compactions().length === 0, "nothing compacts while the cache is warm");
    const compaction = await pi.waitFor(() => pi.compactions()[0], "the idle compaction", 90_000);
    assert(compaction.fromHook === true, "idle compaction goes through the configured summarizer");
    assert(compaction.summary.includes("from e2e-summary/summary"), "the alternate model wrote the idle summary");
    assert(pi.sawIdleStatus, "the status says Idle compact while it runs");
    await pi.prompt("after idle compaction epsilon");
    const last = pi.messages("assistant").at(-1).message;
    assert(last.provider === "e2e-chat" && last.model === "chat", "chat continues on the chat model after idle compaction");
    assert(pi.compactions().length === 1, "one idle period compacts once");
  },

  async "session-profile-survives-restart"(pi) {
    pi.writeConfig({ version: 2, profiles: { alt: { summarizer: { mode: "specified", models: ["e2e-summary/summary"] } } } });
    await pi.start();
    await seed(pi);
    await pi.type("/compact-profile alt");
    await pi.waitForPane((pane) => pane.includes("Compaction profile set for this session: alt"), "the profile notice");
    await pi.quit();
    await pi.start({ continueSession: true });
    await pi.prompt("after restart delta");
    const compaction = await compactAndWait(pi);
    assert(compaction.fromHook === true, "the restored session profile drives compaction after restart");
    assert(compaction.summary.includes("from e2e-summary/summary"), "the restored profile's model wrote the summary");
  },
};

function preflight() {
  if (spawnSync("tmux", ["-V"]).status !== 0) throw new Error("tmux is required for the e2e suite");
  if (!existsSync(piBin)) throw new Error("Pi CLI not found; run npm install");
  if (!existsSync(entry)) throw new Error(`extension entry ${entry} not found${entry.endsWith(".js") ? "; run npm run build" : ""}`);
}

preflight();
const selected = process.argv.slice(2);
const names = selected.length > 0 ? selected : Object.keys(scenarios);
let failures = 0;
for (const name of names) {
  if (!scenarios[name]) throw new Error(`unknown scenario ${name}`);
  const pi = new PiSession(name, scenarioOptions[name]);
  const started = Date.now();
  let failed = false;
  try {
    await scenarios[name](pi);
    console.log(`ok   ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failed = true;
    failures++;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    console.log(`     last pane capture kept in ${join("e2e-artifacts", `${name}.pane.txt`)}`);
  } finally {
    pi.close(failed);
  }
}
console.log(`${names.length - failures}/${names.length} e2e scenarios passed (entry: ${entry.slice(root.length + 1)})`);
if (failures > 0) process.exitCode = 1;
