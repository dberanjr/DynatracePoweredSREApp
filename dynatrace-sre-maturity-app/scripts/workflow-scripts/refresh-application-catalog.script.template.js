import { queryExecutionClient } from '@dynatrace-sdk/client-query';

__RUNTIME_CONFIG__

// Builds the app's application catalog, /lookups/dtsrepoweredapp/cmdb, from the table your organisation supplies.
//
// Everything this workflow needs is read from /lookups/dtsrepoweredapp/config at run time, which the app's Settings page
// writes: your source table, which of its columns holds what, the application ID tag keys, and how recent "live" is.
// The workflow is identical for every customer; there is nothing to edit here.
//
// It maps your columns onto the fixed columns the app needs and keeps a row only if its application ID has at least one
// live Smartscape node in this tenant. Applications that nothing reports for are left out, so the app's picker, scorecards
// and leaderboard list only applications that can actually be scored. The source table is never modified.
//
// "Live" = a Smartscape node of any type seen in the last window that carries the application ID as a tag
// (`<key>:<id>` for any tag key in Settings, also as a Kubernetes label).
//
// A row is kept only if its application ID is on a Smartscape node AND has data of at least one other kind in Grail:
//   entities  services and hosts tagged with the ID (Dynatrace entity model; also resolved through the application name map)
//   logs      those tagged services or hosts wrote logs (last 2 hours, a 1-in-100 sample)
//   metrics   those tagged services reported request counts, or hosts CPU (last 2 hours)
//   events    events that carry the ID as an attribute named after a tag key (last 24 hours)
// Logs, metrics and traces rarely carry the tag themselves; they belong to an application through the entities that wrote them.
// The catalog gets one count column per kind, so the app can show where an application's data is.

const DST          = '__DEST_PATH__';
// Settings field key -> the catalog column it fills (generated from LOOKUP_DEFS.cmdb). The first entry is the application ID.
const FIELD_TO_OUT = __FIELD_TO_OUT__;
const D            = '^';                 // field delimiter; stripped from values below so it can never occur in one

__APP_ID_RESOLVER__

const SIGNAL_WINDOW_HOURS = 2;      // logs and metrics: recent data of tagged entities
const EVENT_WINDOW_HOURS = 24;      // events that carry the tag themselves
const LOG_SAMPLING = 100;           // 1-in-100 sample of logs: enough to see which entities log, far cheaper than a full scan

let CFG = null;   // run-time config, loaded in main()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// An empty LD token fails to parse, so an empty value is written as one space.
const clean = (v) => {
  const s = (v === null || v === undefined) ? '' : String(v).replace(/[\r\n\t^]/g, ' ').trim();
  return s === '' ? ' ' : s;
};

async function uploadLookup(meta, content, filename) {
  const full = { skippedRecords: 0, autoFlatten: true, timezone: 'UTC', locale: 'en_US', overwrite: true, ...meta };
  const boundary = '----appcatalog' + Date.now() + Math.random().toString(36).slice(2);
  const body =
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="request"\r\n' +
    'Content-Type: application/json\r\n\r\n' +
    JSON.stringify(full) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="content"; filename="' + filename + '"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n' +
    content + '\r\n' +
    '--' + boundary + '--\r\n';
  const resp = await fetch('/platform/storage/resource-store/v1/files/tabular/lookup:upload', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body,
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error('Lookup upload of ' + meta.filePath + ' failed: ' + resp.status + ' ' + text);
}

async function runDql(rawQuery, maxResultRecords) {
  const query = CFG ? applyAppConfig(rawQuery, CFG) : rawQuery;
  const started = await queryExecutionClient.queryExecute({
    body: { query, maxResultRecords, requestTimeoutMilliseconds: 55000 },
  });
  if (started.result) return started.result.records || [];
  const requestToken = started.requestToken;
  for (let i = 0; i < 200; i++) {
    const p = await queryExecutionClient.queryPoll({ requestToken });
    if (p.state === 'SUCCEEDED') return (p.result && p.result.records) || [];
    if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') throw new Error('DQL ended in state ' + p.state);
    await sleep(400);
  }
  throw new Error('DQL poll timed out');
}

export default async function () {
  const cfg = await loadAppConfig();
  CFG = cfg;
  const SRC = cfg.text('sourcePath');
  if (!/^\/lookups\/[A-Za-z0-9_\-./]+$/.test(SRC)) throw new Error('No source table is configured. Open the SRE maturity app, go to Settings, enter your lookup table under "Application catalog", and Save.');
  let columns = {};
  try { columns = JSON.parse(cfg.text('sourceColumns') || '{}'); } catch (e) { throw new Error('sourceColumns in ' + APP_CONFIG_PATH + ' is not valid JSON. Save the Settings page again.'); }
  const idColumn = String(columns.appId || '').trim();
  if (!idColumn) throw new Error('No column is mapped to the application ID. Open Settings and map one under "Application catalog".');
  // More columns of the source table that also hold an identifier of the application. Entities may be tagged with the value of any of them.
  let extraIdColumns = [];
  try { extraIdColumns = JSON.parse(cfg.text('sourceIdColumns') || '[]'); } catch (e) { throw new Error('sourceIdColumns in ' + APP_CONFIG_PATH + ' is not valid JSON. Save the Settings page again.'); }
  const idColumns = Array.from(new Set([idColumn, ...(Array.isArray(extraIdColumns) ? extraIdColumns : []).map((c) => String(c).trim()).filter(Boolean)]));
  const WINDOW = 'now()-' + (/^\d+[hd]$/.test(cfg.text('activeWindow')) ? cfg.text('activeWindow') : '24h');
  const ID_MAX = cfg.idMaxLength;
  const PASS_THROUGH = cfg.text('passThrough').split(',').map((c) => c.trim()).filter(Boolean);
  // Catalog columns in order: the fixed ones, then the pass-through columns (kept under their own names).
  const OUT_COLUMNS = [...Object.values(FIELD_TO_OUT), ...PASS_THROUGH.filter((c) => !Object.values(FIELD_TO_OUT).includes(c))];
  const ID_OUT = OUT_COLUMNS[0];
  const sourceColumnFor = (outColumn) => {
    const field = Object.keys(FIELD_TO_OUT).find((f) => FIELD_TO_OUT[f] === outColumn);
    return field ? String(columns[field] || '').trim() : outColumn;   // pass-through columns keep their own name
  };

  // 1. Every application ID with live nodes, and how many nodes.
  const tagKeys = Array.from(new Set([...cfg.tagKeys, cfg.cloudTagKey]));
  const tagExprs = tagKeys.flatMap((k) => ['tags[`' + k + '`]', 'tags[`[Kubernetes]' + k + '`]']);
  const activeQuery = [
    'smartscapeNodes "*", from:' + WINDOW + ', to:now()',
    '| fieldsAdd tagValue = coalesce(' + tagExprs.join(', ') + ')',
    '| filter isNotNull(tagValue)',
    '| fieldsAdd appId = lower(trim(arrayFirst(splitString(replaceString(replaceString(replaceString(toString(tagValue), "[", ""), "]", ""), "\\"", ""), ","))))',
    '| filter appId != "" and stringLength(appId) <= ' + ID_MAX,
    '| summarize nodes = count(), by:{appId}',
  ].join('\n');
  const active = await runDql(activeQuery, 20000);
  const nodesById = new Map(active.map((r) => [String(r.appId).toLowerCase(), Number(r.nodes) || 0]));

  // 1b. The other kinds of data, per application ID. A signal whose query fails (for example an entity type this tenant lacks)
  //     is reported and left out of the test rather than treated as zero; if none works the run stops (see below).
  const signalErrors = {};
  const safe = async (name, fn) => {
    try { return await fn(); } catch (e) { signalErrors[name] = String(e && e.message ? e.message : e).slice(0, 200); return null; }
  };
  const idCap = ' and stringLength(appId) <= ' + ID_MAX;
  const hostFilter = 'fetch dt.entity.host\n| limit 100000\n| filter lifetime[end] > asTimestamp(now()-' + SIGNAL_WINDOW_HOURS + 'h)';
  // entity id -> application IDs, for the tagged services and hosts
  const entityRows = await safe('entities', () => runDql([
    'fetch dt.entity.service',
    APP_ID_FROM_ENTITY_TAGS,
    '| expand appId',
    '| filter isNotNull(appId)' + idCap,
    '| fields id, appId',
    '| append [',
    hostFilter,
    APP_ID_FROM_ENTITY_TAGS,
    '| expand appId',
    '| filter isNotNull(appId)' + idCap,
    '| fields id, appId',
    ']',
  ].join('\n'), 200000));
  const entitiesByApp = new Map();
  for (const r of entityRows || []) {
    const app = String(r.appId || '').trim().toLowerCase();
    if (!app) continue;
    if (!entitiesByApp.has(app)) entitiesByApp.set(app, new Set());
    entitiesByApp.get(app).add(String(r.id));
  }
  const idsOf = (rows, fields) => new Set((rows || []).flatMap((r) => fields.map((f) => r[f])).filter((v) => v !== null && v !== undefined && v !== '').map(String));
  // entities that wrote logs / reported metrics recently
  const logRows = await safe('logs', () => runDql('fetch logs, from:now()-' + SIGNAL_WINDOW_HOURS + 'h, samplingRatio:' + LOG_SAMPLING + '\n| summarize n = count(), by:{svc = `dt.entity.service`, host = `dt.entity.host`}', 200000));
  const loggedIds = logRows ? idsOf(logRows, ['svc', 'host']) : null;
  const metricRows = await safe('metrics', async () => [
    ...(await runDql('timeseries n = sum(dt.service.request.count), by:{svc = dt.entity.service}, from:now()-' + SIGNAL_WINDOW_HOURS + 'h\n| fields svc', 200000)),
    ...(await runDql('timeseries c = avg(dt.host.cpu.usage), by:{host = dt.entity.host}, from:now()-' + SIGNAL_WINDOW_HOURS + 'h\n| fields host', 200000)),
  ]);
  const metricIds = metricRows ? idsOf(metricRows, ['svc', 'host']) : null;
  // events that carry the application ID under one of the tag keys
  const eventRows = await safe('events', () => runDql([
    'fetch events, from:now()-' + EVENT_WINDOW_HOURS + 'h',
    '| fieldsAdd tagValue = coalesce(' + cfg.tagKeys.map((k) => '`' + k + '`').join(', ') + ')',
    '| filter isNotNull(tagValue)',
    '| fieldsAdd appId = lower(trim(arrayFirst(splitString(replaceString(replaceString(replaceString(toString(tagValue), "[", ""), "]", ""), "\\"", ""), ","))))',
    '| filter appId != ""' + idCap,
    '| summarize n = count(), by:{appId}',
  ].join('\n'), 50000));
  const eventsByApp = new Map((eventRows || []).map((r) => [String(r.appId).toLowerCase(), Number(r.n) || 0]));
  const countIn = (app, set) => (set ? [...(entitiesByApp.get(app) || [])].filter((id) => set.has(id)).length : 0);
  const available = { entities: !!entityRows, logs: !!loggedIds && !!entityRows, metrics: !!metricIds && !!entityRows, events: !!eventRows };
  if (Object.keys(signalErrors).length) console.log('Data-presence signals left out of the test: ' + JSON.stringify(signalErrors));
  if (!Object.values(available).some(Boolean)) {
    throw new Error('None of the data-presence queries worked (' + JSON.stringify(signalErrors) + '); keeping the existing ' + DST + '.');
  }
  const dataFor = (app) => ({
    nodes: nodesById.get(app) || 0,
    entities: available.entities ? (entitiesByApp.get(app) || new Set()).size : 0,
    logs: available.logs ? countIn(app, loggedIds) : 0,
    metrics: available.metrics ? countIn(app, metricIds) : 0,
    events: available.events ? eventsByApp.get(app) || 0 : 0,
  });
  const hasOtherData = (d) => d.entities > 0 || d.logs > 0 || d.metrics > 0 || d.events > 0;
  const DATA_COLUMNS = ['nodes', 'entities', 'logs', 'metrics', 'events'];
  // Which source column the ID came from, and all the identifiers of the same source row (comma separated).
  const ID_META_COLUMNS = ['id_column', 'all_ids'];

  // 2. The source table, normalised to the app's columns and kept where its application ID is on a Smartscape node and has other data.
  const source = await runDql('load "' + SRC + '"\n| limit 50000', 50000);
  const seen = new Set();
  const lines = [];
  let duplicates = 0;
  let noSmartscape = 0;
  let noOtherData = 0;
  for (const r of source) {
    // Every identifier of this source row, in column order, without repeats. Each one that is on a Smartscape node and has other
    // data becomes a row of its own, because entities may be tagged with any of them.
    const ids = [];
    for (const column of idColumns) {
      const raw = r[column];
      const id = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
      if (id && !ids.some((x) => x.id === id)) ids.push({ id, column });
    }
    const allIds = ids.map((x) => x.id).join(',');
    for (const { id, column } of ids) {
      if (!nodesById.has(id)) { noSmartscape++; continue; }
      if (seen.has(id)) { duplicates++; continue; }   // one row per identifier
      const data = dataFor(id);
      if (!hasOtherData(data)) { noOtherData++; continue; }
      seen.add(id);
      const cells = OUT_COLUMNS.map((c) => {
        if (c === ID_OUT) return id;
        const from = sourceColumnFor(c);
        return clean(from ? r[from] : '');
      });
      lines.push([...cells.map(clean), clean(column), clean(allIds), ...DATA_COLUMNS.map((c) => String(data[c]))].join(D));
    }
  }
  lines.sort();

  // A 0-row lookup exposes no columns, which breaks every query that loads it. If nothing is active (for example
  // the Smartscape query returned nothing), stop and keep the previous table rather than empty it.
  if (lines.length === 0) {
    throw new Error('No source application ID is on a Smartscape node and has other data (' + active.length + ' IDs on nodes, ' + source.length + ' source rows, signals unavailable: ' + JSON.stringify(signalErrors) + '); keeping the existing ' + DST + '.');
  }

  // 3. Publish the catalog. The header line is dropped on parse (it cannot match the pattern), so skippedRecords is 0.
  const header = [...OUT_COLUMNS, ...ID_META_COLUMNS, ...DATA_COLUMNS].join(D);
  const content = header + '\n' + lines.join('\n') + '\n';
  await uploadLookup({
    filePath: DST,
    displayName: 'Application catalog (applications with data only)',
    description: 'Rows of ' + SRC + ' whose application ID is on a Smartscape node (last ' + WINDOW.replace('now()-', '') + ') and has other data in Grail, with columns normalised to what the SRE app needs. Refreshed by the "DT-SRE APP: Build /lookups/dtsrepoweredapp/cmdb" workflow. id_column = the source column the ID came from; all_ids = every identifier of the same source row; nodes = Smartscape nodes; entities = tagged services and hosts; logs / metrics = those that wrote logs / reported metrics in the last ' + SIGNAL_WINDOW_HOURS + 'h; events = events carrying the ID (last ' + EVENT_WINDOW_HOURS + 'h).',
    lookupField: ID_OUT,
    parsePattern: [...OUT_COLUMNS, ...ID_META_COLUMNS, ...DATA_COLUMNS].map((c) => (DATA_COLUMNS.includes(c) ? 'INT:' + c : 'LD:' + c)).join(" '^' "),
  }, content, 'cmdb');

  console.log('Catalog written: ' + lines.length + ' catalog rows from ' + source.length + ' source rows (identifier columns: ' + idColumns.join(', ') + '); IDs not on Smartscape ' + noSmartscape + ', with no other data ' + noOtherData + '; signals used ' + Object.keys(available).filter((k) => available[k]).join(', '));
  return {
    sourceRows: source.length,
    activeIdsInTenant: active.length,
    kept: lines.length,
    identifierColumns: idColumns,
    idsNotOnSmartscape: noSmartscape,
    idsWithNoOtherData: noOtherData,
    duplicatesSkipped: duplicates,
    signalsUsed: Object.keys(available).filter((k) => available[k]),
    signalErrors,
    bytes: content.length,
  };
}
