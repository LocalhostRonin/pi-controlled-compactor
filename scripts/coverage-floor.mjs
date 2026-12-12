/**
 * The coverage floor: parsing lcov, holding a measurement to the committed floor, raising the floor, and
 * comparing two floors. Pure functions; scripts/coverage.mjs does the running and the reading.
 *
 * Two test runners measure src/ and each keeps its own floor, { vitest, node }. They count differently
 * (vitest counts executable statements, node counts every line), so their numbers are never summed or merged.
 * A metric is the count of what no test reaches, { uncovered }. Totals are not held: deleting covered code,
 * or a change in how many branch ranges V8 reports, moves them without leaving anything more untested.
 * The floor equals the measurement: more uncovered fails, and so does less, because a floor that is looser
 * than the measurement lets coverage fall back unseen. Every floor is validated before it is compared,
 * because a malformed entry compares as "not above" in both directions.
 */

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
  const measured = Object.entries(files).map(([path, file]) => [path, each(METRICS, (metric) => ({ uncovered: file[metric].total - file[metric].covered }))]);
  const overall = each(METRICS, (metric) => ({ uncovered: measured.reduce((count, [, file]) => count + file[metric].uncovered, 0) }));
  return { overall, files: byPath(Object.fromEntries(measured)) };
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
