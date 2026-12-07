// ── Customer settings, read at run time ───────────────────────────────────────────────────────────────────────────────
// Every DT-SRE APP workflow is identical for all customers. What differs (the application ID tag keys, the cloud tag key,
// the longest ID and, for the catalog workflow, the source table and its column mapping) is read from
// /lookups/dtsrepoweredapp/config, which the app's Settings page writes. Until Settings have been saved, the workflows stop
// with an error that says so.
// The generated queries contain markers and placeholders that applyAppConfig fills in: __TAGHIT__(<tags array>) for
// "this entity carries one of the tag keys", __APPIDKEY__ (the first tag key), __CLOUDTAGKEY__ and __IDMAX__, and, for
// alternate application IDs (more than one identifier column in Settings): __EXPAND_APPID__ and __CANON__(<field>), which
// expand to the mapping of an alternate ID to the primary one when alternate IDs are configured and to nothing otherwise.
const CANON_LINES = __CANON_LINES__;   // the mapping, with __F__ standing for the field
const APP_CONFIG_PATH = '/lookups/dtsrepoweredapp/config';

async function loadAppConfig() {
  let records;
  try {
    const started = await queryExecutionClient.queryExecute({
      body: { query: 'load "' + APP_CONFIG_PATH + '"', maxResultRecords: 100, requestTimeoutMilliseconds: 30000 },
    });
    records = started.result ? started.result.records || [] : null;
    for (let i = 0; records === null && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const p = await queryExecutionClient.queryPoll({ requestToken: started.requestToken });
      if (p.state === 'SUCCEEDED') records = (p.result && p.result.records) || [];
      else if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') throw new Error('query ended in state ' + p.state);
    }
    if (records === null) throw new Error('query timed out');
  } catch (e) {
    throw new Error('Cannot read ' + APP_CONFIG_PATH + '. Open the SRE maturity app, go to Settings and Save; that creates it. (' + (e && e.message ? e.message : e) + ')');
  }
  const raw = {};
  for (const r of records) raw[String(r.key)] = String(r.value === undefined || r.value === null ? '' : r.value).trim();
  const text = (k) => (raw[k] && raw[k] !== '-' ? raw[k] : '');
  const keyOk = /^[A-Za-z_][A-Za-z0-9_./-]*$/;
  const tagKeys = Array.from(new Set((text('tagKeys') || text('appIdKey')).split(',').map((k) => k.trim()).filter(Boolean)));
  if (!tagKeys.length || !tagKeys.every((k) => keyOk.test(k))) throw new Error(APP_CONFIG_PATH + ' has no valid tagKeys (found "' + text('tagKeys') + '"). Fix them in the app under Settings.');
  const logAttrNames = Array.from(new Set(text('logAttrNames').split(',').map((k) => k.trim()).filter((k) => keyOk.test(k))));
  const cloudTagKey = text('cloudTagKey') || tagKeys[0];
  if (!keyOk.test(cloudTagKey)) throw new Error(APP_CONFIG_PATH + ' has an invalid cloudTagKey "' + cloudTagKey + '".');
  const idMaxLength = Number(raw.idMaxLength);
  if (!Number.isInteger(idMaxLength) || idMaxLength < 1 || idMaxLength > 64) throw new Error(APP_CONFIG_PATH + ' has an invalid idMaxLength "' + raw.idMaxLength + '".');
  let idColumns = [];
  try { idColumns = JSON.parse(text('sourceIdColumns') || '[]'); } catch (e) { idColumns = []; }
  const hasAltIds = Array.isArray(idColumns) && idColumns.some((c) => String(c).trim());
  return { tagKeys, logAttrNames, appIdKey: tagKeys[0], cloudTagKey, idMaxLength, hasAltIds, raw, text };
}

function applyAppConfig(text, c) {
  const hit = (arr) => {
    const one = (k) => 'matchesPhrase(' + arr + ', "*' + k + '*")';
    return c.tagKeys.length === 1 ? one(c.tagKeys[0]) : '(' + c.tagKeys.map(one).join(' or ') + ')';
  };
  const logAttrs = Array.from(new Set([...c.tagKeys, ...c.logAttrNames]));
  const canon = (field) => CANON_LINES.split('__F__').join(field);
  return text
    .replace(/__TAGHIT__\(([^()]*)\)/g, (m, arr) => hit(arr))
    .replace(/__CANON__\((\w+)\)/g, (m, field) => (c.hasAltIds ? canon(field) : ''))
    .split('__EXPAND_APPID__').join(c.hasAltIds ? '| expand appId\n' + canon('appId') + '\n| dedup id, appId' : '| expand appId')
    .split('__LOGATTRHIT__').join(logAttrs.map((k) => 'isNotNull(`' + k + '`)').join(' or '))
    .split('__LOGATTRID__').join('lower(coalesce(' + logAttrs.map((k) => 'toString(`' + k + '`)').join(', ') + '))')
    .split('__APPIDKEY__').join(c.appIdKey)
    .split('__CLOUDTAGFIELD__').join(/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.cloudTagKey) ? c.cloudTagKey : '`' + c.cloudTagKey + '`')
    .split('__CLOUDTAGKEY__').join(c.cloudTagKey)
    .split('__IDMAX__').join(String(c.idMaxLength));
}

// alternate ID -> primary ID, from /lookups/dtsrepoweredapp/app_ids (written by the catalog workflow). Empty when the table does not
// exist or holds only its placeholder row. Used by the workflows that compute an application ID in JavaScript.
async function loadAliasMap() {
  const map = new Map();
  try {
    const started = await queryExecutionClient.queryExecute({
      body: { query: 'load "/lookups/dtsrepoweredapp/app_ids" | limit 50000', maxResultRecords: 50000, requestTimeoutMilliseconds: 30000 },
    });
    let records = started.result ? started.result.records || [] : null;
    for (let i = 0; records === null && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const p = await queryExecutionClient.queryPoll({ requestToken: started.requestToken });
      if (p.state === 'SUCCEEDED') records = (p.result && p.result.records) || [];
      else if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') return map;
    }
    for (const r of records || []) {
      const alias = String(r.alias_id || '').trim().toLowerCase();
      const primary = String(r.appId || '').trim().toLowerCase();
      if (alias && primary && alias !== '__none__') map.set(alias, primary);
    }
  } catch (e) {
    // no alias table: every ID is its own primary
  }
  return map;
}

// ── Lookup tables the queries load ────────────────────────────────────────────────────────────────────────────────────────
// A query that loads a table which does not exist fails with UNKNOWN_TABULAR_FILE, and an empty table has no columns. ensureLookups
// is called at the start of a workflow with the tables it loads:
//   - app_map, app_ids, inactive_apps, entity_severity, critical_services: created with one "__none__" placeholder row when missing (the app and the
//     workflows ignore it). A table that exists is never touched.
//   - any other table (cmdb, slo, slo_dashboards, guardians) is built by another workflow, so a missing one stops the run with a
//     message that names that workflow.
const ENSURE_PLACEHOLDERS = {
  app_map: { displayName: 'Application name map', description: 'Placeholder: application name (from the Application tag, no environment suffix) -> application ID. Replace with real rows on the Lookups tab.',
    lookupField: 'app_name', header: ['app_name', 'appId'], pattern: "LD:app_name '^' LD:appId", row: ['__none__', '__none__'] },
  app_ids: { displayName: 'Application ID aliases', description: 'Placeholder: alternate identifier -> primary identifier. Written by the catalog workflow.',
    lookupField: 'alias_id', header: ['alias_id', 'appId'], pattern: "LD:alias_id '^' LD:appId", row: ['__none__', '__none__'] },
  entity_severity: { displayName: 'Entity severity', description: 'Placeholder: critical services per application. Replace with real rows on the Lookups tab, or run the starter seed workflow.',
    lookupField: 'row_key', header: ['appId', 'entity_name', 'severity', 'business_impact', 'row_key'], pattern: "LD:appId '^' LD:entity_name '^' LD:severity '^' LD:business_impact '^' LD:row_key", row: ['__none__', '__none__', 'low', '__none__', '__none__'] },
  inactive_apps: { displayName: 'Inactive applications', description: 'Placeholder: applications the source table marks as retired or inactive; they are left out of the scoring. Written by the catalog workflow.',
    lookupField: 'appId', header: ['appId', 'name', 'status'], pattern: "LD:appId '^' LD:name '^' LD:status", row: ['__none__', '__none__', '__none__'] },
  critical_services: { displayName: 'Critical services', description: 'Placeholder: entity_severity resolved to entity IDs. Filled by the critical_services workflow.',
    lookupField: 'row_id', header: ['row_id', 'appId', 'entity_name', 'severity', 'entity_ids', 'id_count', 'business_impact'], pattern: "INT:row_id '^' LD:appId '^' LD:entity_name '^' LD:severity '^' LD:entity_ids '^' INT:id_count '^' LD:business_impact", row: ['0', '__none__', '__none__', 'low', '__none__', '0', '__none__'] },
};
const ENSURE_PRODUCERS = {
  cmdb: 'DT-SRE APP: Build /lookups/dtsrepoweredapp/cmdb',
  slo: 'DT-SRE APP: Refresh /lookups/dtsrepoweredapp/slo',
  slo_dashboards: 'DT-SRE APP: Refresh /lookups/dtsrepoweredapp/slo_dashboards',
  guardians: 'DT-SRE APP: Refresh /lookups/dtsrepoweredapp/guardians',
};

async function ensureLookups(names) {
  const created = [];
  for (const name of names) {
    const path = '/lookups/dtsrepoweredapp/' + name;
    let exists = true;
    try {
      const started = await queryExecutionClient.queryExecute({ body: { query: 'load "' + path + '" | limit 1', maxResultRecords: 1, requestTimeoutMilliseconds: 30000 } });
      for (let i = 0; !started.result && i < 60; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const p = await queryExecutionClient.queryPoll({ requestToken: started.requestToken });
        if (p.state === 'SUCCEEDED') break;
        if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') throw new Error('query ended in state ' + p.state + ' ' + JSON.stringify(p).slice(0, 400));
      }
    } catch (e) {
      // anything other than "does not exist" is left for the workflow's own queries to report
      if (/UNKNOWN_TABULAR_FILE|doesn't exist|does not exist/i.test(String(e && e.message ? e.message : e))) exists = false;
    }
    if (exists) continue;
    const t = ENSURE_PLACEHOLDERS[name];
    if (!t) throw new Error(path + ' does not exist yet. Run "' + (ENSURE_PRODUCERS[name] || 'the workflow that builds it') + '" first.');
    const meta = { filePath: path, displayName: t.displayName, description: t.description.slice(0, 500), lookupField: t.lookupField, parsePattern: t.pattern,
      skippedRecords: 1, autoFlatten: true, timezone: 'UTC', locale: 'en_US', overwrite: true };
    const boundary = '----ensure' + Date.now() + Math.random().toString(36).slice(2);
    const body =
      '--' + boundary + '\r\n' + 'Content-Disposition: form-data; name="request"\r\n' + 'Content-Type: application/json\r\n\r\n' + JSON.stringify(meta) + '\r\n' +
      '--' + boundary + '\r\n' + 'Content-Disposition: form-data; name="content"; filename="' + name + '"\r\n' + 'Content-Type: application/octet-stream\r\n\r\n' +
      t.header.join('^') + '\n' + t.row.join('^') + '\n' + '\r\n' + '--' + boundary + '--\r\n';
    const resp = await fetch('/platform/storage/resource-store/v1/files/tabular/lookup:upload', { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary }, body });
    const text = await resp.text();
    if (!resp.ok) throw new Error('Could not create the missing lookup ' + path + ': ' + resp.status + ' ' + text);
    created.push(path);
    console.log('Created missing placeholder lookup ' + path);
  }
  return created;
}
