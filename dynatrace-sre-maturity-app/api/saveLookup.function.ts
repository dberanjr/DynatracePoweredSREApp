import { queryExecutionClient } from '@dynatrace-sdk/client-query';

// Replaces one of the app-managed lookup tables with the rows sent by the "Lookups" tab.
// The tab owns the whole table (it is the system of record), so this is a full replace,
// not a patch: the UI loads the table once, the user edits it, and Save sends the result.
// That also avoids read-modify-write on the server, where a just-uploaded lookup can lag
// behind a DQL `load` and a quick second edit would silently revert the first.

const DELIM = '^'; // commas are common in names/groups; '^' is stripped from values below.
const MAX_ROWS = 20000; // loose safety ceiling, not a design target
const MAX_VALUE_LENGTH = 200;
// Empty fields break the parse pattern (LD needs >= 1 char, and the optional LD? form proved
// unreliable with several empty fields in a row on wide tables), so empty values are stored as a
// single space and trimmed away again on read.
const EMPTY = ' ';
// Letters, digits, underscore, dash: the app compares AppIds case-insensitively.
const APP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

type Row = Record<string, string>;

interface TableDef {
  path: string;
  backupPath: string;
  displayName: string;
  description: string;
  lookupField: string;
  columns: string[]; // file column order
  required: string[];
  appIdColumn: string;
  lowercase: string[]; // columns normalised to lower case (consumers compare them lower-cased)
  keyColumns: string[]; // together unique within the table
  maxValueLength?: number; // default MAX_VALUE_LENGTH; the config table holds JSON values
  // Grail keeps ONE row per lookup-field value. When the rows are unique only by several columns together, a derived
  // column holds their combination and is the lookup field. It is written to the file but is not an editable column.
  derivedKey?: string;
  // Optional extra rule for a free-text column, e.g. text the matching queries can never match.
  reject?: { column: string; pattern: RegExp; message: string };
}

// Keep in sync with LOOKUP_TABLES in ui/app/pages/lookupTables.ts.
const TABLES: Record<string, TableDef> = {
  cmdb: {
    path: '/lookups/dtsrepoweredapp/cmdb',
    backupPath: '/lookups/dtsrepoweredapp/cmdb_backup',
    displayName: 'CMDB application owner mapping',
    description: 'One row per application: owner, criticality, status and support group. Maintained from the Lookups tab of the SRE maturity app.',
    lookupField: 'appId',
    columns: [
      'appId',
      'name',
      'operational_status',
      'business_criticality',
      'owned_by',
      'managed_by',
      'u_maintained_by',
      'support_group',
      'managed_by.u_managing_director',
      'managed_by.u_vp',
      'managed_by.u_director',
    ],
    required: ['appId', 'name'],
    appIdColumn: 'appId',
    lowercase: [],
    keyColumns: ['appId'],
  },
  entity_severity: {
    // The refresh-lookups-critical-services workflow loads this exact path.
    path: '/lookups/dtsrepoweredapp/entity_severity',
    backupPath: '/lookups/dtsrepoweredapp/entity_severity_backup',
    displayName: 'Entity severity (critical services seed)',
    description: 'Services/endpoints considered critical per application. Seed for the critical services workflow. Maintained from the Lookups tab of the SRE maturity app.',
    lookupField: 'row_key',
    derivedKey: 'row_key',
    columns: ['appId', 'entity_name', 'severity', 'business_impact'],
    required: ['appId', 'entity_name', 'severity'],
    appIdColumn: 'appId',
    lowercase: ['appId', 'severity'],
    keyColumns: ['appId', 'entity_name'],
  },
  config: {
    // The shared settings (Settings page): key^value rows read by the app at startup and by every DT-SRE APP workflow.
    // Keep this path in sync with SHARED_CONFIG_PATH in ui/app/settings/lookupDefs.ts.
    path: '/lookups/dtsrepoweredapp/config',
    backupPath: '/lookups/dtsrepoweredapp/config_backup',
    displayName: 'DT-SRE APP configuration',
    description: 'Settings shared by the SRE maturity app and its workflows: application ID tag keys, source table and column mapping, display options. Edit them on the Settings page of the app.',
    lookupField: 'key',
    columns: ['key', 'value'],
    required: ['key', 'value'],
    appIdColumn: '',
    lowercase: [],
    keyColumns: ['key'],
    maxValueLength: 4000,
  },
  maturity_model: {
    // The maturity model (Settings > Maturity model): one row per scored signal. Read by the app and the workflows;
    // keep this path in sync with MATURITY_MODEL_PATH in ui/app/queries/maturityQueries.ts. The UI validates the rows
    // against the signal library before it calls this; here only the shape is checked.
    path: '/lookups/dtsrepoweredapp/maturity_model',
    backupPath: '/lookups/dtsrepoweredapp/maturity_model_backup',
    displayName: 'Maturity model (signals to levels)',
    description: 'Which signals count toward which maturity level, and the level names. Edit it on the Maturity model tab of the Settings page of the SRE maturity app.',
    lookupField: 'signal_id',
    columns: ['signal_id', 'level_order', 'level_name', 'level_color', 'weight'],
    required: ['signal_id', 'level_order', 'level_name'],
    appIdColumn: '',
    lowercase: [],
    keyColumns: ['signal_id'],
  },
  app_map: {
    // Read by the shared application ID resolver in ui/app/queries/maturityQueries.ts (APP_ID_MAP_PATH) -
    // keep this path in sync with that constant. Backend code cannot import from the UI.
    path: '/lookups/dtsrepoweredapp/app_map',
    backupPath: '/lookups/dtsrepoweredapp/app_map_backup',
    displayName: 'Application ID map (Application tag name to application ID)',
    description: 'Maps an Application tag name (environment suffix removed, lower case) to its application ID, for tenants that do not tag applicationci directly. Maintained from the Lookups tab of the SRE maturity app.',
    lookupField: 'app_name',
    columns: ['app_name', 'appId'],
    required: ['app_name', 'appId'],
    appIdColumn: 'appId',
    lowercase: ['app_name', 'appId'],
    keyColumns: ['app_name'],
    // The queries strip backslashes and cut the tag at "::" (the environment suffix) before matching,
    // so a name containing either could never match and would fail silently.
    reject: { column: 'app_name', pattern: /::|\\/, message: 'must not contain "::" or a backslash (enter the application name without its environment suffix)' },
  },
};

const clean = (v: unknown, max = MAX_VALUE_LENGTH): string =>
  (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').replace(/[\r\n\t^]/g, ' ').trim().slice(0, max);

function validate(t: TableDef, input: unknown): Row[] {
  if (!Array.isArray(input) || input.length === 0) {
    // An empty lookup has no columns, which breaks every query that loads it, and
    // would be the result of a bug rather than intent. Refuse.
    throw new Error('Refusing to save: no rows supplied.');
  }
  if (input.length > MAX_ROWS) throw new Error(`Too many rows (${input.length}); limit is ${MAX_ROWS}.`);

  const seen = new Map<string, number>();
  const rows: Row[] = [];
  const errors: string[] = [];
  input.forEach((raw, i) => {
    const row: Row = {};
    for (const c of t.columns) {
      const v = clean((raw as Record<string, unknown>)?.[c], t.maxValueLength);
      row[c] = t.lowercase.includes(c) ? v.toLowerCase() : v;
    }
    const line = i + 1;
    for (const c of t.required) if (!row[c]) errors.push(`Row ${line}: ${c} is required`);
    if (row[t.appIdColumn] && !APP_ID_PATTERN.test(row[t.appIdColumn])) {
      errors.push(`Row ${line}: ${t.appIdColumn} "${row[t.appIdColumn]}" may only contain letters, digits, _ and -`);
    }
    if (t.reject && row[t.reject.column] && t.reject.pattern.test(row[t.reject.column])) {
      errors.push(`Row ${line}: ${t.reject.column} "${row[t.reject.column]}" ${t.reject.message}`);
    }
    const key = t.keyColumns.map((c) => row[c].toLowerCase()).join('|');
    if (t.keyColumns.every((c) => row[c])) {
      if (seen.has(key)) errors.push(`Row ${line}: duplicate ${t.keyColumns.join(' + ')} "${t.keyColumns.map((c) => row[c]).join(' / ')}" (also row ${seen.get(key)})`);
      else seen.set(key, line);
    }
    rows.push(row);
  });
  if (errors.length) throw new Error(errors.slice(0, 10).join('; ') + (errors.length > 10 ? `; +${errors.length - 10} more` : ''));

  const sortKey = (r: Row) => t.keyColumns.map((c) => r[c].toLowerCase()).join('|');
  rows.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return rows;
}

// The columns as written to the file: the editable ones, plus the derived lookup key when the table has one.
const fileColumns = (t: TableDef) => (t.derivedKey ? [...t.columns, t.derivedKey] : t.columns);
const derivedValue = (t: TableDef, r: Row) => t.keyColumns.map((c) => r[c].toLowerCase()).join('|');

const toContent = (t: TableDef, rows: Row[]) =>
  fileColumns(t).join(DELIM) + '\n' +
  rows.map((r) => fileColumns(t).map((c) => (c === t.derivedKey ? derivedValue(t, r) : r[c]) || EMPTY).join(DELIM)).join('\n') + '\n';

async function upload(t: TableDef, filePath: string, displayName: string, description: string, rows: Row[]) {
  const meta = {
    filePath,
    displayName,
    description,
    lookupField: t.lookupField,
    parsePattern: fileColumns(t).map((c) => `LD:${c}`).join(` '${DELIM}' `),
    skippedRecords: 1,
    autoFlatten: true,
    timezone: 'UTC',
    locale: 'en_US',
    overwrite: true,
  };
  const boundary = '----sreapplookup' + Date.now();
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="request"\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="content"; filename="${filePath.split('/').pop()}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n` +
    `${toContent(t, rows)}\r\n` +
    `--${boundary}--\r\n`;
  const resp = await fetch('/platform/storage/resource-store/v1/files/tabular/lookup:upload', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  if (resp.status === 401 || resp.status === 403) {
    // Platform IAM denied the write: the signed-in user lacks storage:files:write. Nothing was changed
    // (the backup is written first, so this fires before the live table is touched).
    throw new Error(
      `You don't have permission to write lookup tables (storage:files:write). Ask an administrator to add you to the group with the lookup table editor policy. Nothing was changed.`
    );
  }
  if (!resp.ok) throw new Error(`Lookup upload to ${filePath} failed: ${resp.status} ${await resp.text()}`);
}

// The default ID column; the tables above are written with it and re-keyed per request.
const DEFAULT_FIELD = 'appId';
function withField(t: TableDef, field: string): TableDef {
  const sub = (v: string) => (v === DEFAULT_FIELD ? field : v);
  return {
    ...t,
    lookupField: sub(t.lookupField),
    columns: t.columns.map(sub),
    required: t.required.map(sub),
    appIdColumn: sub(t.appIdColumn),
    lowercase: t.lowercase.map(sub),
    keyColumns: t.keyColumns.map(sub),
    reject: t.reject && { ...t.reject, column: sub(t.reject.column) },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : JSON.stringify(e));

// The current table, to keep one generation back. Null only when it genuinely doesn't exist yet (first
// save) or is empty. Any other failure throws: we never overwrite a table we couldn't back up.
// No `fields` clause: a column that is empty in every row simply isn't in the table.
async function readCurrent(t: TableDef): Promise<Row[] | null> {
  let res: Awaited<ReturnType<typeof queryExecutionClient.queryExecute>>;
  try {
    res = await queryExecutionClient.queryExecute({
      body: { query: `load "${t.path}" | limit ${MAX_ROWS}`, maxResultRecords: MAX_ROWS },
    });
  } catch (e) {
    if (/UNKNOWN_TABULAR_FILE|doesn't exist/i.test(errText(e))) return null; // first save: nothing to back up
    throw new Error(`Could not read the current ${t.path} to back it up (${errText(e)}). Nothing was changed.`);
  }

  // A query that doesn't finish quickly returns a requestToken instead of the result: poll for it.
  let records: Array<Record<string, unknown> | null> | undefined = res.result?.records;
  if (!res.result && res.requestToken) {
    for (let i = 0; i < 60; i++) {
      const p = await queryExecutionClient.queryPoll({ requestToken: res.requestToken });
      if (p.state === 'SUCCEEDED') {
        records = p.result?.records;
        break;
      }
      if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') {
        throw new Error(`Reading the current ${t.path} ended in state ${p.state}. Nothing was changed.`);
      }
      await sleep(500);
    }
    if (!records) throw new Error(`Timed out reading the current ${t.path}. Nothing was changed.`);
  }

  if (!records?.length) return null;
  return records.map((rec) => {
    const row: Row = {};
    for (const c of t.columns) row[c] = clean(rec?.[c], t.maxValueLength);
    return row;
  });
}

export default async function (input: unknown = undefined) {
  // App-invoked calls pass the payload directly; `dtctl exec function` wraps it as { payload }.
  const raw = (input && typeof input === 'object' && 'payload' in (input as Record<string, unknown>)
    ? (input as { payload?: unknown }).payload
    : input) as { table?: string; rows?: unknown; appIdField?: string } | undefined;

  // Only known tables: the path is never taken from the caller, so this function can't be
  // used to overwrite arbitrary lookups.
  const base = raw?.table ? TABLES[raw.table] : undefined;
  if (!base) throw new Error(`Unknown table "${String(raw?.table)}". Expected one of: ${Object.keys(TABLES).join(', ')}.`);

  // The application identifier field is a user setting (Settings page): the ID column of the app-managed
  // tables is named after it. Validated as a plain DQL identifier because it becomes a column name.
  const field = String(raw?.appIdField || DEFAULT_FIELD).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(field)) throw new Error(`Invalid application identifier field "${field}".`);
  const t = withField(base, field);

  const rows = validate(t, raw?.rows);

  const previous = await readCurrent(t);
  let backedUp = 0;
  if (previous) {
    // If the backup can't be written we stop: never overwrite the only copy.
    await upload(t, t.backupPath, `${t.displayName} (backup)`, 'Previous version, written automatically before each save from the app', previous);
    backedUp = previous.length;
  }

  await upload(t, t.path, t.displayName, t.description, rows);
  return { saved: rows.length, backedUp, path: t.path, backupPath: t.backupPath };
}
