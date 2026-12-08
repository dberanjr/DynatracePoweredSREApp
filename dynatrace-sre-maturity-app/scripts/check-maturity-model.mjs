// Proves that the built-in maturity model scores exactly as the hand-written formulas did.
//
//   node scripts/check-maturity-model.mjs            exit 1 if anything differs
//   node scripts/check-maturity-model.mjs --baseline <git-ref>   compare against another commit
//
// WHY: the maturity model is now data (DEFAULT_MODEL in ui/app/queries/maturityQueries.ts) and the five bulk queries
// build their score from it. Customers' scores must not move because of that refactor. The check:
//   1. Loads the queries as they are now and as they were at the baseline commit (the last release whose scores came from
//      hand-written formulas), with the same settings, and requires BULK_L1..L5 to be identical, character for
//      character. Identical DQL gives identical scores on any tenant.
//   2. Checks every other place that repeats a level's maximum or the grading rule against the model: the check count
//      per level in the detail configs, and the maximum and the grade threshold in the daily snapshot script.
//   3. Checks the model is well formed: five levels, 30 checks, ids unique, every check on a known level.
// Needs Node 24+ (built-in TypeScript type stripping), like generate-snapshot-workflow.mjs.

import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argRef = process.argv.indexOf("--baseline");
const BASELINE = argRef > 0 ? process.argv[argRef + 1] : "1dac2f9";
const failures = [];
const fail = (m) => failures.push(m);

// Same settings the workflow generator uses, so the queries are the ones the workflows embed.
const core = await import(pathToFileURL(join(root, "ui/app/settings/lookupDefs.ts")).href);
const sreConfig = core.resolveConfig(["__APPIDKEY__"], core.defaultLookupSettings(), core.defaultCatalogSettings(), "__CLOUDTAGKEY__", 3, true);
sreConfig.idMaxLength = "__IDMAX__";
globalThis[core.CONFIG_GLOBAL_KEY] = sreConfig;

const now = await import(pathToFileURL(join(root, "ui/app/queries/maturityQueries.ts")).href);

// The baseline queries file, copied next to nothing else it could import (it has no imports).
const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim();
const relPath = join("dynatrace-sre-maturity-app", "ui/app/queries/maturityQueries.ts");
const tmp = mkdtempSync(join(tmpdir(), "maturity-baseline-"));
let was;
try {
  const src = execFileSync("git", ["show", `${BASELINE}:${relPath}`], { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  mkdirSync(join(tmp, "q"));
  writeFileSync(join(tmp, "q/baseline.ts"), src);
  was = await import(pathToFileURL(join(tmp, "q/baseline.ts")).href);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// 1. The five bulk queries.
for (const n of [1, 2, 3, 4, 5]) {
  const key = `BULK_L${n}_QUERY`;
  if (typeof now[key] !== "string" || typeof was[key] !== "string") { fail(`${key}: missing`); continue; }
  if (now[key] !== was[key]) {
    const a = now[key].split("\n"), b = was[key].split("\n");
    let i = 0;
    while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
    fail(`${key} differs from ${BASELINE} at line ${i + 1}:\n    now:      ${a[i] ?? "(end)"}\n    baseline: ${b[i] ?? "(end)"}`);
  }
}

// 3. The model is well formed. (Done before 2, which relies on it.)
const model = now.DEFAULT_MODEL;
const levelIds = model.levels.map((l) => l.id);
if (levelIds.join() !== "L1,L2,L3,L4,L5") fail(`levels are ${levelIds.join()}, expected L1..L5`);
if (model.checks.length !== 30) fail(`${model.checks.length} checks, expected 30`);
const ids = model.checks.map((c) => c.id);
if (new Set(ids).size !== ids.length) fail("check ids are not unique");
for (const c of model.checks) if (!levelIds.includes(c.level)) fail(`check ${c.id} is on unknown level ${c.level}`);

// 2. Every other copy of a level maximum or of the grading rule.
const expectedMax = { L1: 7, L2: 6, L3: 7, L4: 5, L5: 5 };
for (const id of levelIds) if (now.levelMax(id) !== expectedMax[id]) fail(`levelMax(${id}) = ${now.levelMax(id)}, expected ${expectedMax[id]}`);

const detail = readFileSync(join(root, "ui/app/components/checkDetailConfigs.ts"), "utf8");
const countLine = detail.match(/LEVEL_CHECK_COUNT[^=]*=\s*\{([^}]*)\}/);
if (!countLine) fail("LEVEL_CHECK_COUNT not found in checkDetailConfigs.ts");
else for (const id of levelIds) {
  const m = countLine[1].match(new RegExp(`${id}\\s*:\\s*(\\d+)`));
  if (!m || Number(m[1]) !== now.levelMax(id)) fail(`LEVEL_CHECK_COUNT ${id} = ${m?.[1]}, model says ${now.levelMax(id)}`);
}
// The level titles and colours in the detail configs and the model are the same words.
for (const l of model.levels) {
  const m = detail.match(new RegExp(`\\b${l.id}:\\s*\\{\\s*title:\\s*"([^"]*)",\\s*color:\\s*"([^"]*)"`));
  if (!m) fail(`LEVEL_META ${l.id} not found`);
  else if (m[1] !== l.name || m[2].toLowerCase() !== l.color.toLowerCase()) fail(`LEVEL_META ${l.id} is "${m[1]}" ${m[2]}, model says "${l.name}" ${l.color}`);
}
// Every check name the detail configs know (keyed "<n>. <name>") is in the model, and the other way round.
const configNames = [...detail.matchAll(/^ {2}"(\d)\. ([^"]+)": \{\s*\n\s*level: "(L\d)"/gm)].map((m) => `${m[3]}-${m[1]}|${m[2]}`);
const modelNames = model.checks.map((c) => `${c.id}|${c.name}`);
for (const x of configNames) if (!modelNames.includes(x)) fail(`detail config has check "${x}" that the model lacks or names differently`);
for (const x of modelNames) if (!configNames.includes(x)) fail(`model has check "${x}" that the detail configs lack or name differently`);

const snap = readFileSync(join(root, "scripts/workflow-scripts/sre-maturity-daily-snapshot.script.template.js"), "utf8");
const snapMax = snap.match(/const LEVEL_MAX = \{([^}]*)\}/);
if (!snapMax) fail("LEVEL_MAX not found in the snapshot script");
else for (const id of levelIds) {
  const m = snapMax[1].match(new RegExp(`${id.toLowerCase()}\\s*:\\s*(\\d+)`));
  if (!m || Number(m[1]) !== now.levelMax(id)) fail(`snapshot LEVEL_MAX ${id.toLowerCase()} = ${m?.[1]}, model says ${now.levelMax(id)}`);
}
const thr = snap.match(/const THRESHOLD = ([0-9.]+)/);
if (!thr || Number(thr[1]) !== model.grading.threshold) fail(`snapshot grade threshold is ${thr?.[1]}, model says ${model.grading.threshold}`);

if (failures.length) {
  console.error(`Maturity model check FAILED (${failures.length}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`Maturity model check passed: BULK_L1..L5 identical to ${BASELINE}; ${model.levels.length} levels, ${model.checks.length} checks; maxima ${levelIds.map((id) => `${id}=${now.levelMax(id)}`).join(" ")}; grade threshold ${model.grading.threshold}.`);
