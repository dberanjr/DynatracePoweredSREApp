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
// A row is kept only if its application ID is on a Smartscape node AND has data of at least one other kind in Grail
// (or, for applications whose logs are not tied to any entity, its ID appears in a log attribute, see "logs" below):
//   entities  services and hosts tagged with the ID (Dynatrace entity model; also resolved through the application name map)
//   logs      those tagged services or hosts wrote logs (last 2 hours, a 1-in-100 sample); also logs that carry the ID as an
//             attribute named after a tag key or after one of the "additional log attribute names" in Settings (same sample).
//             Logs found that way count as 1 and make the application live even without a tagged Smartscape node, because
//             some logs come from sources no OneAgent or Kubernetes entity covers.
//   metrics   those tagged services reported request counts, or hosts CPU (last 2 hours)
//   events    events that carry the ID as an attribute named after a tag key (last 24 hours)
// Alternate IDs: when Settings list more than one identifier column, a source row has one PRIMARY ID (the column chosen as
// Application ID) and alternates. The catalog row is keyed by the primary ID, `alt_ids` lists the alternates, the data counts add up
// over all of the row's IDs, and /lookups/dtsrepoweredapp/app_ids (alias_id -> appId) tells the app's queries to count data tagged
// with an alternate ID under the primary one. The row is kept if any of its IDs qualifies.
// Logs, metrics and traces rarely carry the tag themselves; they belong to an application through the entities that wrote them.
// The catalog gets one count column per kind, so the app can show where an application's data is.

const DST          = '__DEST_PATH__';
const ALIAS_PATH   = '__ALIAS_PATH__';
// Settings field key -> the catalog column it fills (generated from LOOKUP_DEFS.cmdb). The first entry is the application ID.
const FIELD_TO_OUT = __FIELD_TO_OUT__;
const INACTIVE_PATH = DST.replace(/\/[^/]+$/, '/inactive_apps');   // IDs of applications the source table marks as retired or inactive
// Retired or inactive in any way: the source's status value (when a status column is mapped) or a "[RETIRED]" style marker in the name.
// Such applications stay out of the catalog and, through the inactive_apps table, out of the scoring. To list them again, empty this set.
const INACTIVE_STATUSES = new Set(['retired', 'inactive', 'decommissioned', 'obsolete', 'disposed', 'false']);
const INACTIVE_NAME_MARK = /[\[(]\s*(retired|decommissioned|inactive)\s*[\])]/i;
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
  if (full.description && full.description.length > 500) full.description = full.description.slice(0, 497) + '...';   // the API allows at most 500 characters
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
  const placeholdersCreated = await ensureLookups(['app_map', 'app_ids', 'entity_severity', 'critical_services']);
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
  // logs that carry the application ID in an attribute (tag keys + additional log attribute names); no entity needed
  const attrLogRows = await safe('logAttributes', () => runDql([
    'fetch logs, from:now()-' + SIGNAL_WINDOW_HOURS + 'h, samplingRatio:' + LOG_SAMPLING,
    '| filter __LOGATTRHIT__',
    '| fieldsAdd appId = trim(arrayFirst(splitString(replaceString(replaceString(replaceString(__LOGATTRID__, "[", ""), "]", ""), "\\"", ""), ",")))',
    '| filter appId != ""' + idCap,
    '| summarize n = count(), by:{appId}',
  ].join('\n'), 50000));
  const attrLogsByApp = new Map((attrLogRows || []).map((r) => [String(r.appId).toLowerCase(), Number(r.n) || 0]));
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
  const available = { entities: !!entityRows, logs: !!loggedIds && !!entityRows, metrics: !!metricIds && !!entityRows, events: !!eventRows, logAttributes: !!attrLogRows };
  if (Object.keys(signalErrors).length) console.log('Data-presence signals left out of the test: ' + JSON.stringify(signalErrors));
  if (!Object.values(available).some(Boolean)) {
    throw new Error('None of the data-presence queries worked (' + JSON.stringify(signalErrors) + '); keeping the existing ' + DST + '.');
  }
  // Data found for a set of identifiers of ONE application (the primary and its alternates); entities are counted once.
  const dataFor = (ids) => {
    const entityIds = new Set(ids.flatMap((id) => [...(entitiesByApp.get(id) || [])]));
    const among = (set) => (set ? [...entityIds].filter((e) => set.has(e)).length : 0);
    const attrLogs = available.logAttributes ? ids.reduce((n, id) => n + (attrLogsByApp.get(id) || 0), 0) : 0;
    return {
      nodes: ids.reduce((n, id) => n + (nodesById.get(id) || 0), 0),
      entities: available.entities ? entityIds.size : 0,
      logs: (available.logs ? among(loggedIds) : 0) + (attrLogs > 0 ? 1 : 0),
      attrLogs,
      metrics: available.metrics ? among(metricIds) : 0,
      events: available.events ? ids.reduce((n, id) => n + (eventsByApp.get(id) || 0), 0) : 0,
    };
  };
  const hasOtherData = (d) => d.entities > 0 || d.logs > 0 || d.metrics > 0 || d.events > 0;
  const DATA_COLUMNS = ['nodes', 'entities', 'logs', 'metrics', 'events'];
  // The other identifiers of the same application (comma separated, a space when there are none).
  const ID_META_COLUMNS = ['alt_ids'];

  // 2. The source table, normalised to the app's columns and kept where its application ID is on a Smartscape node and has other data.
  const source = await runDql('load "' + SRC + '"\n| limit 50000', 50000);
  // Pass 1: the identifiers of every source row, in column order; a row's first non-empty value is its primary ID.
  const rowsIds = source.map((r) => {
    const ids = [];
    for (const column of idColumns) {
      const raw = r[column];
      const id = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  });
  const primaries = new Set(rowsIds.filter((ids) => ids.length).map((ids) => ids[0]));
  const statusColumn = sourceColumnFor('operational_status');
  const nameColumn = sourceColumnFor('name');
  const cellText = (r, col) => (col && r[col] !== undefined && r[col] !== null ? String(r[col]).trim() : '');
  const isInactive = (r) => INACTIVE_STATUSES.has(cellText(r, statusColumn).toLowerCase()) || INACTIVE_NAME_MARK.test(cellText(r, nameColumn));
  // IDs of rows that are not inactive: an ID shared with an active row is never listed as inactive.
  const activeIds = new Set();
  source.forEach((r, i) => { if (!isInactive(r)) rowsIds[i].forEach((id) => activeIds.add(id)); });
  const inactiveLines = [];
  const inactiveSeen = new Set();
  const claimed = new Set();     // identifiers already given to an earlier row (the first row wins)
  const lines = [];
  const aliasRows = [];
  let duplicates = 0;
  let noId = 0;
  let noSmartscape = 0;
  let noOtherData = 0;
  let inactiveRows = 0;
  source.forEach((r, index) => {
    const ids = rowsIds[index];
    if (!ids.length) { noId++; return; }
    if (isInactive(r)) {
      inactiveRows++;
      for (const id of ids) {
        if (activeIds.has(id) || inactiveSeen.has(id)) continue;
        inactiveSeen.add(id);
        inactiveLines.push([id, clean(cellText(r, nameColumn)), clean(cellText(r, statusColumn))].join(D));
      }
      return;
    }
    const primary = ids[0];
    if (claimed.has(primary)) { duplicates++; return; }
    // Alternates must not shadow another application's primary ID, nor an ID an earlier row already owns.
    const alts = ids.slice(1).filter((id) => !primaries.has(id) && !claimed.has(id));
    const mine = [primary, ...alts];
    const data = dataFor(mine);
    if (!(data.nodes > 0 || data.attrLogs > 0)) { noSmartscape++; return; }
    if (!hasOtherData(data)) { noOtherData++; return; }
    mine.forEach((id) => claimed.add(id));
    const cells = OUT_COLUMNS.map((c) => {
      if (c === ID_OUT) return primary;
      const from = sourceColumnFor(c);
      return clean(from ? r[from] : '');
    });
    lines.push([...cells.map(clean), clean(alts.join(',')), ...DATA_COLUMNS.map((c) => String(data[c]))].join(D));
    for (const alt of alts) aliasRows.push(alt + D + primary);
  });
  lines.sort();
  aliasRows.sort();

  // A 0-row lookup exposes no columns, which breaks every query that loads it. If nothing is active (for example
  // the Smartscape query returned nothing), stop and keep the previous table rather than empty it.
  if (lines.length === 0) {
    throw new Error('No source application ID is on a Smartscape node and has other data (' + active.length + ' IDs on nodes, ' + source.length + ' source rows, signals unavailable: ' + JSON.stringify(signalErrors) + '); keeping the existing ' + DST + '.');
  }

  // 3a. The alias table: alternate ID -> primary ID. Always written (a placeholder row when there are no alternates) so that the
  //     queries that read it never fail on a missing table.
  await uploadLookup({
    filePath: ALIAS_PATH,
    displayName: 'Application ID aliases',
    description: 'Alternate identifier -> primary identifier of an application, written by the "DT-SRE APP: Build /lookups/dtsrepoweredapp/cmdb" workflow. Queries use it to count data tagged with an alternate ID under the primary one.',
    lookupField: 'alias_id',
    skippedRecords: 1,
    parsePattern: "LD:alias_id '^' LD:appId",
  }, 'alias_id^appId\n' + (aliasRows.length ? aliasRows : ['__none__' + D + '__none__']).join('\n') + '\n', 'app_ids');

  // 3b. The inactive applications, so the scoring (leaderboard and daily snapshot) leaves them out. Always written (a placeholder
  //     row when there are none) so that the queries that read it never fail on a missing table.
  inactiveLines.sort();
  await uploadLookup({
    filePath: INACTIVE_PATH,
    displayName: 'Inactive applications',
    description: 'Applications the source table marks as retired or inactive, written by the "DT-SRE APP: Build /lookups/dtsrepoweredapp/cmdb" workflow. They are left out of the catalog and the scoring.',
    lookupField: 'appId',
    skippedRecords: 1,
    parsePattern: "LD:appId '^' LD:name '^' LD:status",
  }, 'appId^name^status\n' + (inactiveLines.length ? inactiveLines : ['__none__' + D + '__none__' + D + '__none__']).join('\n') + '\n', 'inactive_apps');

  // 3. Publish the catalog. The header line is dropped on parse (it cannot match the pattern), so skippedRecords is 0.
  const header = [...OUT_COLUMNS, ...ID_META_COLUMNS, ...DATA_COLUMNS].join(D);
  const content = header + '\n' + lines.join('\n') + '\n';
  await uploadLookup({
    filePath: DST,
    displayName: 'Application catalog (applications with data only)',
    // The upload API rejects descriptions over 500 characters.
    description: 'Applications of ' + SRC + ' that are on a Smartscape node and have other data in Grail, columns normalised for the SRE app. Built by the "DT-SRE APP: Build /lookups/dtsrepoweredapp/cmdb" workflow. alt_ids: the other identifiers of the application (see /lookups/dtsrepoweredapp/app_ids). nodes, entities, logs, metrics, events: data found per kind.',
    lookupField: ID_OUT,
    parsePattern: [...OUT_COLUMNS, ...ID_META_COLUMNS, ...DATA_COLUMNS].map((c) => (DATA_COLUMNS.includes(c) ? 'INT:' + c : 'LD:' + c)).join(" '^' "),
  }, content, 'cmdb');

  console.log('Catalog written: ' + lines.length + ' catalog rows from ' + source.length + ' source rows (identifier columns: ' + idColumns.join(', ') + '); aliases ' + aliasRows.length + ', rows with no tagged Smartscape node or log attribute ' + noSmartscape + ', with no other data ' + noOtherData + ', retired or inactive rows left out ' + inactiveRows + ' (' + inactiveLines.length + ' IDs)' + ', duplicates skipped ' + duplicates + ', without any ID ' + noId + '; signals used ' + Object.keys(available).filter((k) => available[k]).join(', '));
  return {
    sourceRows: source.length,
    activeIdsInTenant: active.length,
    kept: lines.length,
    identifierColumns: idColumns,
    aliasesWritten: aliasRows.length,
    rowsNotOnSmartscape: noSmartscape,
    rowsWithNoOtherData: noOtherData,
    duplicatesSkipped: duplicates,
    rowsWithoutId: noId,
    placeholderLookupsCreated: placeholdersCreated,
    signalsUsed: Object.keys(available).filter((k) => available[k]),
    signalErrors,
    bytes: content.length,
  };
}
