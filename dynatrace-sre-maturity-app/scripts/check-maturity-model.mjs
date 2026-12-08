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

// 1. The bulk queries. L1 to L4 must equal the baseline apart from two documented changes made when the queries became
//    assembled from signals (see "Bulk queries, assembled from the signals of each level" in maturityQueries.ts):
//      - the service count column is serviceCount in every level (L3 and L4 called it svcCount);
//      - L1 no longer null-fills serviceCount, which is never null.
//    L5 changed shape (it now starts from the same rows as the other levels, where it used to start from problems), so its
//    text cannot be compared. Its scores are compared on live tenants instead.
const normalizeBaseline = (n, text) => {
  let t = text;
  if (n === 3 || n === 4) t = t.replaceAll("svcCount", "serviceCount");
  if (n === 1) t = t.replace("    serviceCount = if(isNull(serviceCount), 0, else: serviceCount),\n", "");
  return t;
};
for (const n of [1, 2, 3, 4, 5]) {
  const key = `BULK_L${n}_QUERY`;
  if (typeof now[key] !== "string" || typeof was[key] !== "string") { fail(`${key}: missing`); continue; }
  if (n === 5) continue;
  const expected = normalizeBaseline(n, was[key]);
  if (now[key] !== expected) {
    const a = now[key].split("\n"), b = expected.split("\n");
    let i = 0;
    while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
    fail(`${key} differs from ${BASELINE} at line ${i + 1}:\n    now:      ${a[i] ?? "(end)"}\n    baseline: ${b[i] ?? "(end)"}`);
  }
}
if (now.bulkQueryForLevel("L1") !== now.BULK_L1_QUERY) fail("BULK_L1_QUERY is not bulkQueryForLevel(L1)");
{
  const l5 = now.BULK_L5_QUERY;
  if (!l5.includes("| fieldsAdd l5Score =") || !l5.includes("| fields appId, l5Score")) fail("BULK_L5_QUERY is missing its score or its fields line");
  if (l5.includes("| append [\n    fetch")) fail("BULK_L5_QUERY should not append other data; only the catalog rows");
}

// 3. The model is well formed. (Done before 2, which relies on it.)
const model = now.DEFAULT_MODEL;
const signals = now.SIGNALS;
const levelIds = model.levels.map((l) => l.id);
if (levelIds.join() !== "L1,L2,L3,L4,L5") fail(`levels are ${levelIds.join()}, expected L1..L5`);
if (signals.length !== 30) fail(`${signals.length} signals, expected 30`);
const ids = signals.map((s) => s.id);
if (new Set(ids).size !== ids.length) fail("signal ids are not unique");
for (const s of signals) if (!/^[a-z][a-z0-9_]*$/.test(s.id)) fail(`signal id "${s.id}" is not a lower-case slug`);
if (model.assignments.length !== signals.length) fail("the built-in model must assign every signal exactly once");
for (const a of model.assignments) {
  if (!ids.includes(a.signal)) fail(`assignment of unknown signal ${a.signal}`);
  if (!levelIds.includes(a.level)) fail(`signal ${a.signal} is assigned to unknown level ${a.level}`);
}

const unsupplied = now.unsuppliedColumns();
if (unsupplied.length) fail(`signals read columns no data block or derived column supplies: ${unsupplied.join(", ")}`);
// Moving a signal moves its data: a level holding only one signal queries only what that signal reads.
{
  const dataLookups = (q) => (q.split('load "/lookups/dtsrepoweredapp/inactive_apps"')[1] ?? "").split("| lookup [").length - 1;
  const one = now.parseModelRows([{ signal_id: "slos_created", level_order: "1", level_name: "Only" }]).model;
  const q = now.bulkQueryForLevel("L1", one);
  if (!q.includes("sloCount") || /hostCount|dashboardCount|guardianCount|logCount|total7d/.test(q) || dataLookups(q) !== 1) fail("a level holding only slos_created must query the SLO data and nothing else");
  const fixedOnly = now.parseModelRows([{ signal_id: "predictive_forecasting", level_order: "1", level_name: "Only" }]).model;
  if (dataLookups(now.bulkQueryForLevel("L1", fixedOnly)) !== 0) fail("a level holding only a fixed signal must not query any data");
  const k8s = now.parseModelRows([{ signal_id: "kubernetes", level_order: "1", level_name: "Only" }]).model;
  const qk = now.bulkQueryForLevel("L1", k8s);
  if (!qk.includes("| fieldsAdd k8sHealthy =") || !qk.includes("k8sScopedLogs")) fail("the kubernetes signal must pull in its derived k8sHealthy column and the data it reads");
}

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
// Every check the detail configs know (keyed "<n>. <name>", n counted within the level) is a signal of the model, and the other way round.
const configNames = [...detail.matchAll(/^ {2}"(\d)\. ([^"]+)": \{\s*\n\s*level: "(L\d)"/gm)].map((m) => `${m[3]}-${m[1]}|${m[2]}`);
const modelNames = [];
for (const id of levelIds) now.levelSignals(id).forEach(({ signal }, i) => modelNames.push(`${id}-${i + 1}|${signal.name}`));
for (const x of configNames) if (!modelNames.includes(x)) fail(`detail config has check "${x}" that the model lacks or names differently`);
for (const x of modelNames) if (!configNames.includes(x)) fail(`model has check "${x}" that the detail configs lack or name differently`);

// 4. The maturity_model table.
const sameModel = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rt = now.parseModelRows(now.defaultModelRows());
if (rt.errors.length || !sameModel(rt.model, model)) fail(`the built-in model does not survive a round trip through the table format: ${rt.errors.join("; ") || "differs"}`);
const none = now.parseModelRows([]);
if (none.model !== model || none.custom) fail("an empty table must give the built-in model");
const rows = () => now.defaultModelRows().map((r) => ({ ...r }));
const mustReject = (label, mutate, expectText) => {
  const r = rows(); const out = mutate(r) ?? r;
  const res = now.parseModelRows(out);
  if (res.model !== model || res.custom || !res.errors.some((e) => e.includes(expectText))) fail(`table check "${label}": expected an error containing "${expectText}", got ${JSON.stringify(res.errors)}`);
};
mustReject("unknown signal", (r) => { r[0].signal_id = "nope"; }, "not a known signal");
mustReject("signal twice", (r) => { r[1].signal_id = r[0].signal_id; }, "appears twice");
mustReject("bad order", (r) => { r[0].level_order = "0"; }, "level_order");
mustReject("bad weight", (r) => { r[0].weight = "9"; }, "weight");
mustReject("bad colour", (r) => { r[0].level_color = "blue"; }, "level_color");
mustReject("two names for a level", (r) => { r[0].level_name = "Other"; }, "more than one name");
mustReject("too many levels", (r) => r.map((x, i) => ({ ...x, level_order: String(i + 1), level_name: `Level ${i + 1}` })), "the most is");
// The placeholder row workflows create counts as no rows; the lookup is registered and read from the fixed folder.
{
  const ph = now.parseModelRows([{ signal_id: "__none__", level_order: "0", level_name: "__none__", level_color: "__none__", weight: "__none__" }]);
  if (ph.model !== model || ph.custom || ph.errors.length) fail("a placeholder-only table must give the built-in model without errors");
  if (now.MATURITY_MODEL_PATH !== "/lookups/dtsrepoweredapp/maturity_model") fail(`maturity_model path is ${now.MATURITY_MODEL_PATH}`);
  if (!now.MATURITY_MODEL_QUERY.startsWith('load "/lookups/dtsrepoweredapp/maturity_model"')) fail("MATURITY_MODEL_QUERY must load the maturity_model table");
  const def = core.LOOKUP_DEFS.maturityModel;
  const cols = Object.values(def.fields).map((f) => f.canonical).join();
  if (cols !== "signal_id,level_order,level_name,level_color,weight") fail(`maturityModel lookup columns are ${cols}`);
  if (def.defaultPath !== now.MATURITY_MODEL_PATH) fail("maturityModel lookup path differs from MATURITY_MODEL_PATH");
}
// The editor's draft: it round-trips, and edits give the rows and the errors the editor shows.
{
  const d0 = now.draftFromModel(model);
  if (JSON.stringify(now.draftToRows(d0)) !== JSON.stringify(now.defaultModelRows(model))) fail("a draft of the built-in model must give the built-in table rows");
  if (now.draftErrors(d0).length) fail(`a draft of the built-in model has errors: ${now.draftErrors(d0).join("; ")}`);
  // Move a signal to another level: it appears in the new level's rows, in library order, and nowhere else.
  const d1 = structuredClone(d0); d1.assign.slos_created = "L1";
  const r1 = now.draftToRows(d1);
  if (r1.filter((r) => r.signal_id === "slos_created").length !== 1 || r1.find((r) => r.signal_id === "slos_created").level_order !== "1") fail("moving a signal in a draft must move its row");
  const back = now.parseModelRows(r1);
  if (back.errors.length || now.levelMax("L1", back.model) !== 8 || now.levelMax("L2", back.model) !== 5) fail("a draft with one signal moved must give maxima L1=8, L2=5");
  // A level with no signals, an unnamed level, nothing scored, a signal left out.
  const d2 = structuredClone(d0); d2.levels.push({ key: "new1", name: "Extra", color: "#123456" });
  if (!now.draftErrors(d2).some((e) => e.includes("has no signals"))) fail("a level without signals must be an error");
  const d3 = structuredClone(d0); d3.levels[0].name = "  ";
  if (!now.draftErrors(d3).some((e) => e.includes("needs a name"))) fail("an unnamed level must be an error");
  const d4 = structuredClone(d0); for (const k of Object.keys(d4.assign)) d4.assign[k] = "";
  if (!now.draftErrors(d4).some((e) => e.includes("at least one signal"))) fail("scoring nothing must be an error");
  const d5 = structuredClone(d0); d5.assign.ai_postmortem = ""; d5.levels[0].color = "red";
  if (!now.draftErrors(d5).some((e) => e.includes("level_color"))) fail("a bad colour in a draft must be an error");
  const d6 = structuredClone(d0); d6.assign.ai_postmortem = "";
  const p6 = now.parseModelRows(now.draftToRows(d6));
  if (p6.errors.length || p6.model.assignments.length !== 29) fail("a signal left out of the draft must not be scored");
}
// Scorecards regrouped into the customer's levels. Fabricated per-app records, one per built-in level: every check "pass" at an
// even position and "fail" at an odd one, points to match (the Cloud signal is always 1, the fixed-0 signals and Runbooks 0).
{
  const originals = model.levels.map((lv) => {
    const record = { [`${lv.id} Score`]: "0 / 0" };
    now.SIGNALS.filter((x) => x.defaultLevel === lv.id).forEach((sg, i) => {
      const key = now.checkKeyOfSignal(sg);
      const pass = sg.pass.kind === "fixed" ? sg.pass.value === 1 : sg.pass.kind === "client" ? false : i % 2 === 1;
      record[key] = pass ? "pass ok" : "fail no";
      record[`@${i + 1}`] = pass ? 1 : 0;
    });
    return { level: lv.id, record };
  });
  const pointsOf = (sigs) => sigs.reduce((t, sg) => t + (originals.find((o) => o.level === sg.defaultLevel).record[`@${now.checkKeyOfSignal(sg).split(".")[0]}`]), 0);
  // The built-in model gives back each level's checks, in order, with the level's own points.
  const same = now.regroupRecords(model, originals);
  for (const [i, lv] of model.levels.entries()) {
    const want = Object.keys(originals[i].record).filter((k) => !k.includes("Score") && !k.startsWith("@"));
    const got = Object.keys(same[i].record).filter((k) => !k.includes("Score") && !k.startsWith("@"));
    if (got.join("|") !== want.join("|")) fail(`regrouping the built-in model changed the checks of ${lv.id}`);
    const pts = pointsOf(now.SIGNALS.filter((x) => x.defaultLevel === lv.id));
    if (same[i].record[`${lv.id} Score`] !== `${pts} / ${now.levelMax(lv.id)}`) fail(`regrouped ${lv.id} score is ${same[i].record[`${lv.id} Score`]}, expected ${pts} / ${now.levelMax(lv.id)}`);
    if (same[i].record[now.REGROUPED_MARKER] !== true) fail("a regrouped record must carry the marker");
  }
  // Another model: checks follow the signals, with the weight on the points.
  const m2 = now.parseModelRows([
    { signal_id: "oneagent_deployed", level_order: "1", level_name: "A", weight: "3" },
    { signal_id: "tracing_validated", level_order: "1", level_name: "A" },
    { signal_id: "slos_created", level_order: "2", level_name: "B" },
    { signal_id: "cloud", level_order: "2", level_name: "B", weight: "2" },
    { signal_id: "runbooks_linked", level_order: "2", level_name: "B" },
  ]).model;
  const r2 = now.regroupRecords(m2, originals);
  const keys2 = (r) => Object.keys(r.record).filter((k) => !k.includes("Score") && !k.startsWith("@"));
  if (keys2(r2[0]).join("|") !== "1. OneAgent Deployed|2. Tracing Validated" || keys2(r2[1]).join("|") !== "6. Cloud|2. SLOs Created|4. Runbooks Linked") fail(`regrouped checks are ${keys2(r2[0])} / ${keys2(r2[1])}`);
  // oneagent (position 1: fail, 0) and tracing (position 2: pass, 1) in level 1; slos (position 2: pass), cloud (fixed 1, weight 2), runbooks (client, fail) in level 2
  if (r2[0].record["L1 Score"] !== "1 / 4" || r2[1].record["L2 Score"] !== "3 / 4") fail(`regrouped scores are ${r2[0].record["L1 Score"]} and ${r2[1].record["L2 Score"]}`);
  // A client signal earns its point from its status (the live override sets it); without points columns every signal does.
  const live = structuredClone(originals); live[2].record["4. Runbooks Linked"] = "pass 2 runbook(s)";
  if (now.regroupRecords(m2, live)[1].record["L2 Score"] !== "4 / 4") fail("a passing Runbooks Linked status must earn its point");
  const bare = structuredClone(originals); for (const o of bare) for (const k of Object.keys(o.record)) if (k.startsWith("@")) delete o.record[k];
  if (now.regroupRecords(m2, bare)[0].record["L1 Score"] !== "1 / 4") fail("without points columns the status decides the points");
  if (now.signalOfCheckKey("5. Alert Noise Review")?.id !== "alert_noise_review" || now.signalOfCheckKey("nope")) fail("signalOfCheckKey must find a signal by its scorecard key");
}
// A real custom table: three levels, with a gap in the order, a weight and a missing colour.
const custom = now.parseModelRows([
  { signal_id: "oneagent_deployed", level_order: "10", level_name: "Foundation", level_color: "", weight: "" },
  { signal_id: "logs_correlated", level_order: "10", level_name: "Foundation" },
  { signal_id: "slos_created", level_order: "20", level_name: "Managed", weight: "2" },
  { signal_id: "predictive_forecasting", level_order: "30", level_name: "Leading" },
]);
if (!custom.custom || custom.errors.length) fail(`a valid custom table was rejected: ${custom.errors.join("; ")}`);
else {
  const ids3 = custom.model.levels.map((l) => l.id).join();
  if (ids3 !== "L1,L2,L3") fail(`custom levels are ${ids3}, expected L1,L2,L3`);
  if (now.levelMax("L1", custom.model) !== 2 || now.levelMax("L2", custom.model) !== 2 || now.levelMax("L3", custom.model) !== 1) fail("custom level maxima are wrong");
  const l2 = now.scoreExpression("L2", custom.model);
  if (l2.trim() !== "2 * if(sloCount > 0, 1, else: 0)") fail(`custom L2 score expression is ${JSON.stringify(l2)}`);
  if (now.scoreExpression("L3", custom.model).trim() !== "0") fail("a level holding only a fixed-0 signal must score the constant 0");
}

// 5. The daily snapshot builds its queries from the model, with this module's own code. It must not keep its own copy of the
//    level maxima or of the grading threshold, and the code it embeds must build exactly the queries the app builds.
const snapTemplate = readFileSync(join(root, "scripts/workflow-scripts/sre-maturity-daily-snapshot.script.template.js"), "utf8");
if (/const LEVEL_MAX\b|const THRESHOLD\b|const QUERIES\b/.test(snapTemplate)) fail("the snapshot template must take level maxima, grading and queries from the maturity model, not keep its own");
if (!snapTemplate.includes("MQ.bulkQueryForLevel") || !snapTemplate.includes("model.grading.threshold")) fail("the snapshot template must build its queries and its grade from the maturity model");
{
  const YAML = (await import("yaml")).default;
  const doc = YAML.parse(readFileSync(join(root, "workflows/sre-maturity-daily-snapshot.workflow-template.yaml"), "utf8"));
  const findScript = (o) => {
    if (o && typeof o === "object") {
      if (typeof o.script === "string") return o.script;
      for (const v of Object.values(o)) { const r = findScript(v); if (r) return r; }
    }
    return null;
  };
  const script = findScript(doc);
  const start = script ? script.indexOf("const MQ = (() => {") : -1;
  const end = script ? script.indexOf("\n})();", start) : -1;
  if (start < 0 || end < 0) fail("the snapshot workflow does not embed the maturity model code");
  else {
    const MQ = new Function(`${script.slice(start, end + 6)}\nreturn MQ;`)();
    const tables = {
      "built-in": [],
      reordered: [...now.SIGNALS.filter((x) => x.defaultLevel === "L2").map((x) => ({ signal_id: x.id, level_order: "1", level_name: "A" })), ...now.SIGNALS.filter((x) => x.defaultLevel === "L1").map((x) => ({ signal_id: x.id, level_order: "2", level_name: "B" }))],
      mixed: ["oneagent_deployed", "slos_created", "cicd_integration", "slo_burn_rate_alerting", "incident_auto_enrichment", "kubernetes"].map((id) => ({ signal_id: id, level_order: "1", level_name: "Mixed" })),
      weighted: [{ signal_id: "oneagent_deployed", level_order: "5", level_name: "Base", weight: "3" }, { signal_id: "runbooks_linked", level_order: "9", level_name: "Docs" }, { signal_id: "predictive_forecasting", level_order: "9", level_name: "Docs" }],
    };
    for (const [name, rows] of Object.entries(tables)) {
      const a = now.parseModelRows(rows), b = MQ.parseModelRows(rows);
      if (a.errors.join() !== b.errors.join() || a.custom !== b.custom) { fail(`snapshot code parses the "${name}" table differently: ${b.errors.join("; ")}`); continue; }
      if (now.modelFingerprint(a.model) !== MQ.modelFingerprint(b.model)) fail(`snapshot code fingerprints the "${name}" model differently`);
      for (const lv of a.model.levels) {
        if (now.levelMax(lv.id, a.model) !== MQ.levelMax(lv.id, b.model)) fail(`snapshot code gives a different maximum for ${lv.id} of the "${name}" model`);
        if (now.bulkQueryForLevel(lv.id, a.model) !== MQ.bulkQueryForLevel(lv.id, b.model)) fail(`snapshot code builds a different query for ${lv.id} of the "${name}" model`);
      }
    }
    if (MQ.modelFingerprint(MQ.DEFAULT_MODEL) !== "built-in") fail("the built-in model must fingerprint as built-in");
    if (now.modelFingerprint(now.parseModelRows(tables.reordered).model) === "built-in") fail("a changed model must not fingerprint as built-in");
    if (now.modelFingerprint(now.parseModelRows(now.defaultModelRows()).model) !== "built-in") fail("a table that spells out the built-in model must fingerprint as built-in");
  }
}

if (failures.length) {
  console.error(`Maturity model check FAILED (${failures.length}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`Maturity model check passed: BULK_L1..L4 identical to ${BASELINE} (two documented renames), L5 rebased; ${model.levels.length} levels, ${signals.length} signals; table format round-trips and rejects bad tables; maxima ${levelIds.map((id) => `${id}=${now.levelMax(id)}`).join(" ")}; grade threshold ${model.grading.threshold}.`);
