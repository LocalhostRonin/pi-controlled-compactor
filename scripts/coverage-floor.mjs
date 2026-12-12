/**
 * The coverage floor: measuring src/ from lcov or from raw V8 reports, holding a measurement to the committed
 * floor, raising the floor, and comparing two floors. Pure functions; scripts/coverage.mjs does the running
 * and the reading.
 *
 * Two test runners measure src/ and each keeps its own floor, { vitest, node }. They count differently
 * (vitest counts executable statements, node counts every line), so their numbers are never summed or merged.
 * A metric is the count of what no test reaches, { uncovered }. Totals are not held: deleting covered code,
 * or a change in how many branch ranges V8 reports, moves them without leaving anything more untested.
 * The floor equals the measurement: more uncovered fails, and so does less, because a floor that is looser
 * than the measurement lets coverage fall back unseen. Every floor is validated before it is compared,
 * because a malformed entry compares as "not above" in both directions.
 */

import { mergeProcessCovs } from "@bcoe/v8-coverage";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNNERS = ["vitest", "node"];
export const METRICS = ["lines", "branches", "functions"];

export const SOURCE_GLOB = "src/**/*.{ts,tsx,mts,cts}";
export const SOURCE_PATTERN = /\.(?:ts|tsx|mts|cts)$/;
export const VITEST_SUBCOMMAND = "run";
export const NODE_FLAGS = ["--experimental-strip-types"];
export const NODE_CASES_FILES = "tests/*.cases.mjs";
export const NODE_CONTRACT_FILES = "tests/*.contract.ts";

const LCOV_FIELDS = {
  LH: ["lines", "covered"],
  LF: ["lines", "total"],
  BRH: ["branches", "covered"],
  BRF: ["branches", "total"],
  FNH: ["functions", "covered"],
  FNF: ["functions", "total"],
};

const COMMITTED_FLOOR = "coverage-floor.json";
const BASE_FLOOR = `base ${COMMITTED_FLOOR}`;
const RATCHET_SCRIPT = "coverage:ratchet";
const RAISE_HINT = "run npm run coverage:raise";

const sorted = (names) => [...names].sort();

const byPath = (entries) => Object.fromEntries(sorted(Object.keys(entries)).map((path) => [path, entries[path]]));

const each = (keys, make) => Object.fromEntries(keys.map((key) => [key, make(key)]));

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactly = (record, keys) => isRecord(record) && Object.keys(record).length === keys.length && keys.every((key) => key in record);

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

const describe = (value) => JSON.stringify(value) ?? "nothing";

const describeKeys = (value) => isRecord(value) ? Object.keys(value).join(", ") || "no keys" : describe(value);

const measuredOn = (nodeVersion) => ` (measured on Node ${nodeVersion})`;

const metricProblems = (label, where, metrics) => hasExactly(metrics, METRICS)
  ? METRICS
    .filter((metric) => !(hasExactly(metrics[metric], ["uncovered"]) && isCount(metrics[metric].uncovered)))
    .map((metric) => `${label} ${where} ${metric}: expected { uncovered } as a non-negative integer, got ${describe(metrics[metric])}`)
  : [`${label} ${where}: expected exactly ${METRICS.join(", ")}, got ${describe(metrics)}`];

const validateRunnerFloor = (floor, label) => {
  if (!isRecord(floor)) return [`${label}: expected an object, got ${describe(floor)}`];
  return [
    ...metricProblems(label, "overall", floor.overall),
    ...isRecord(floor.files)
      ? Object.entries(floor.files).flatMap(([path, metrics]) => metricProblems(label, path, metrics))
      : [`${label} files: expected an object keyed by path, got ${describe(floor.files)}`],
    ...Array.isArray(floor.unmeasured) && floor.unmeasured.every((path) => typeof path === "string")
      ? []
      : [`${label} unmeasured: expected an array of paths, got ${describe(floor.unmeasured)}`],
  ];
};

const validateFloors = (floors, label) => {
  if (!isRecord(floors)) return [`${label}: expected an object, got ${describe(floors)}`];
  if (!hasExactly(floors, RUNNERS)) return [`${label}: expected exactly ${RUNNERS.join(", ")}, got ${describeKeys(floors)}`];
  return RUNNERS.flatMap((runner) => validateRunnerFloor(floors[runner], `${label} ${runner}`));
};

const uncoveredIn = (files, metric) => files.reduce((count, file) => count + file[metric].uncovered, 0);

// Object.fromEntries keeps one entry per path, so entries that share a path would leave overall above the sum of the files.
export const measurement = (entries) => {
  const overall = each(METRICS, (metric) => ({ uncovered: uncoveredIn(entries.map(([, file]) => file), metric) }));
  const files = byPath(Object.fromEntries(entries));
  for (const metric of METRICS) {
    const summed = uncoveredIn(Object.values(files), metric);
    if (summed !== overall[metric].uncovered) {
      throw new Error(`overall ${metric} is ${overall[metric].uncovered} uncovered but the files sum to ${summed}: two entries share a path`);
    }
  }
  return { overall, files };
};

export const parseLcov = (text) => {
  const files = {};
  let file;
  for (const row of text.split("\n")) {
    const colon = row.indexOf(":");
    const key = colon < 0 ? row : row.slice(0, colon);
    const value = row.slice(colon + 1);
    if (key === "SF") {
      if (value in files) throw new Error(`lcov has two records for ${value}`);
      file = each(METRICS, () => ({ covered: undefined, total: undefined }));
      files[value] = file;
    } else if (key in LCOV_FIELDS && file !== undefined) {
      const [metric, part] = LCOV_FIELDS[key];
      file[metric][part] = Number(value);
    }
  }
  for (const [path, file] of Object.entries(files)) {
    for (const metric of METRICS) {
      if (!isCount(file[metric].covered) || !isCount(file[metric].total)) {
        throw new Error(`lcov record for ${path} lacks a ${metric} count`);
      }
      if (file[metric].covered > file[metric].total) throw new Error(`lcov record for ${path} covers more ${metric} than it has`);
    }
  }
  return measurement(Object.entries(files).map(([path, file]) => [path, each(METRICS, (metric) => ({ uncovered: file[metric].total - file[metric].covered }))]));
};

const LINE_BREAK = /(?<=\r?\n)/u;
const LINE_ENDING = /\r?\n$/u;

// A blank line starts covered, as in Node's own report: no range has to reach it.
const sourceLines = (source) => {
  let offset = 0;
  return source.split(LINE_BREAK).map((text) => {
    const start = offset;
    offset += text.length;
    const end = offset - (LINE_ENDING.exec(text)?.[0].length ?? 0);
    return { start, end, covered: start === end };
  });
};

// Node's own rule (lib/internal/test_runner/coverage.js): a range sets every line it wholly covers, and a later or nested range overrides an earlier one.
const markLines = ({ startOffset, endOffset, count }, lines) => {
  let low = 0;
  let high = lines.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (startOffset >= lines[mid]?.start && startOffset <= lines[mid]?.end) {
      for (let index = mid; endOffset > lines[index]?.start; index++) {
        if (startOffset <= lines[index].start && endOffset >= lines[index].end) lines[index].covered = count > 0;
      }
      return;
    }
    if (startOffset >= lines[mid]?.end) low = mid + 1;
    else high = mid - 1;
  }
};

// V8 reports a script as its functions, the first being the script itself: only the others are counted as functions.
const measureScript = ({ functions }, source) => {
  const lines = sourceLines(source);
  let branches = 0;
  let uncoveredFunctions = 0;
  functions.forEach(({ isBlockCoverage, ranges }, index) => {
    for (const range of ranges) {
      markLines(range, lines);
      if (isBlockCoverage && range.count === 0) branches++;
    }
    if (index > 0 && ranges.length > 0 && ranges[0].count === 0) uncoveredFunctions++;
  });
  return {
    lines: { uncovered: lines.filter((line) => !line.covered).length },
    branches: { uncovered: branches },
    functions: { uncovered: uncoveredFunctions },
  };
};

const sourcePathOf = (url, root) => {
  if (!url.startsWith("file:")) return undefined;
  const path = relative(root, fileURLToPath(url)).replaceAll("\\", "/");
  return path.startsWith("src/") && SOURCE_PATTERN.test(path) ? path : undefined;
};

/**
 * Measures the sources under <root>/src from the raw V8 coverage of every process that ran them, counting
 * what no process reached with Node's own arithmetic. readSource(path) returns the text of a source by its
 * path relative to root. The reports are merged by @bcoe/v8-coverage, as vitest merges them. Node's own merge
 * of per-process reports depends on the order they are read in and reads an area as run when no process ran
 * it: it keeps a never-run range only where another never-run range contains it, and drops the rest.
 * A script is merged under its source path, not its url, so a file imported again under a query or a hash
 * (`?fresh=1`) counts as one file whose copies merge like copies from different processes.
 */
export const measureV8 = (reports, { root, readSource }) => {
  const sources = reports.map(({ result }) => ({
    result: result.flatMap((script) => {
      const path = sourcePathOf(script.url, root);
      return path === undefined ? [] : [{ ...script, url: path }];
    }),
  }));
  const merged = mergeProcessCovs(JSON.parse(JSON.stringify(sources)));
  return measurement(merged.result.map((script) => [script.url, measureScript(script, readSource(script.url))]));
};

export const formatFloor = (floors) => `${JSON.stringify(each(RUNNERS, (runner) => ({
  overall: floors[runner].overall,
  files: byPath(floors[runner].files),
  unmeasured: sorted(floors[runner].unmeasured),
})), null, 2).replace(/\{\s+"uncovered": (\d+)\s+\}/g, '{ "uncovered": $1 }')}\n`;

export const formatProblems = (floors, text) => formatFloor(floors) === text
  ? []
  : [`${COMMITTED_FLOOR} is not in the form npm run coverage:raise writes; run it, or format the file the same way`];

const rises = (label, measured, floor, wording, suffix = "") => METRICS
  .filter((metric) => measured[metric].uncovered > floor[metric].uncovered)
  .map((metric) => `${label} ${metric}: ${measured[metric].uncovered} uncovered ${wording} ${floor[metric].uncovered}${suffix}`);

const falls = (label, measured, floor, suffix) => METRICS
  .filter((metric) => measured[metric].uncovered < floor[metric].uncovered)
  .map((metric) => `${label} ${metric}: ${measured[metric].uncovered} uncovered is below the floor of ${floor[metric].uncovered}${suffix}; ${RAISE_HINT}`);

const compared = (compare, runner, floor, measured, ...rest) => [
  ...compare(`${runner} overall`, measured.overall, floor.overall, ...rest),
  ...Object.keys(measured.files)
    .filter((path) => path in floor.files)
    .flatMap((path) => compare(`${runner} ${path}`, measured.files[path], floor.files[path], ...rest)),
];

const regressions = (runner, floor, measured, suffix) => compared(rises, runner, floor, measured, "is above the floor of", suffix);

const staleness = (runner, floor, measured, suffix) => compared(falls, runner, floor, measured, suffix);

const sourceProblems = (runner, floor, measured, sourceFiles) => [
  ...sourceFiles.flatMap((path) => {
    const listed = floor.unmeasured.includes(path);
    if (!(path in measured.files)) {
      return listed ? [] : [`${runner} ${path} is loaded by no test and is not listed as unmeasured`];
    }
    return [
      ...path in floor.files ? [] : [`${runner} ${path} is measured but has no floor entry; ${RAISE_HINT}`],
      ...listed ? [`${runner} ${path} is listed as unmeasured but is measured now; ${RAISE_HINT}`] : [],
    ];
  }),
  ...Object.keys(floor.files).filter((path) => !sourceFiles.includes(path)).map((path) => `${runner} ${path} has a floor entry but is not a source file; ${RAISE_HINT}`),
  ...floor.unmeasured.filter((path) => !sourceFiles.includes(path)).map((path) => `${runner} ${path} is listed as unmeasured but is not a source file; edit ${COMMITTED_FLOOR}`),
];

export const check = (floors, measured, sourceFiles, nodeVersion) => {
  const invalid = validateFloors(floors, COMMITTED_FLOOR);
  if (invalid.length > 0) return invalid;
  const suffix = measuredOn(nodeVersion);
  return RUNNERS.flatMap((runner) => [
    ...regressions(runner, floors[runner], measured[runner], suffix),
    ...staleness(runner, floors[runner], measured[runner], suffix),
    ...sourceProblems(runner, floors[runner], measured[runner], sourceFiles),
  ]);
};

export const raise = (floors, measured, sourceFiles, nodeVersion) => {
  const invalid = validateFloors(floors, COMMITTED_FLOOR);
  if (invalid.length > 0) return { failures: invalid };
  const suffix = measuredOn(nodeVersion);
  const failures = RUNNERS.flatMap((runner) => [
    ...regressions(runner, floors[runner], measured[runner], suffix),
    ...sourceFiles
      .filter((path) => !(path in measured[runner].files) && !floors[runner].unmeasured.includes(path))
      .map((path) => `${runner} ${path} is loaded by no test; test it instead of listing it as unmeasured`),
  ]);
  if (failures.length > 0) return { failures };
  return {
    failures,
    floors: each(RUNNERS, (runner) => ({
      overall: measured[runner].overall,
      files: byPath(measured[runner].files),
      unmeasured: sorted(floors[runner].unmeasured.filter((path) => sourceFiles.includes(path) && !(path in measured[runner].files))),
    })),
  };
};

export const ratchet = (base, next, sourceFiles) => {
  const invalid = [...validateFloors(base, BASE_FLOOR), ...validateFloors(next, COMMITTED_FLOOR)];
  if (invalid.length > 0) return invalid;
  return RUNNERS.flatMap((runner) => [
    ...rises(`${runner} overall`, next[runner].overall, base[runner].overall, "is above the base floor of"),
    ...Object.keys(base[runner].files).filter((path) => sourceFiles.includes(path)).flatMap((path) => path in next[runner].files
      ? rises(`${runner} ${path}`, next[runner].files[path], base[runner].files[path], "is above the base floor of")
      : [`${runner} ${path} lost its floor entry`]),
    ...next[runner].unmeasured.filter((path) => !base[runner].unmeasured.includes(path)).map((path) => `${runner} ${path} became unmeasured`),
  ]);
};

export const floorlessBaseFailures = (baseManifestText) => {
  let manifest;
  try {
    manifest = JSON.parse(baseManifestText);
  } catch {
    return ["base package.json is not valid JSON, so it cannot be told whether the base was meant to hold a floor"];
  }
  const scripts = isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : {};
  return RATCHET_SCRIPT in scripts
    ? [`base has a ${RATCHET_SCRIPT} script but no ${COMMITTED_FLOOR}; the floor it held was deleted`]
    : [];
};
