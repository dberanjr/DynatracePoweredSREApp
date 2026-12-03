import { queryExecutionClient } from '@dynatrace-sdk/client-query';
import { settingsObjectsClient } from '@dynatrace-sdk/client-classic-environment-v2';

// Alternate IDs (Settings list more than one identifier column): an application is also known by the IDs in
// /lookups/dtsrepoweredapp/app_ids (alias_id -> appId). The ID itself plus its aliases, lower case; just the ID when there are none.
async function idsOfApplication(appId: string): Promise<Set<string>> {
  const ids = new Set<string>([appId]);
  if (!/^[a-z0-9_-]{1,64}$/.test(appId)) return ids;
  try {
    const started = await queryExecutionClient.queryExecute({
      body: { query: `load "/lookups/dtsrepoweredapp/app_ids" | filter appId == "${appId}" | fields alias_id | limit 100`, maxResultRecords: 100 },
    });
    let records: Array<Record<string, unknown> | null> | undefined = started.result?.records;
    for (let i = 0; !records && i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const p = await queryExecutionClient.queryPoll({ requestToken: started.requestToken! });
      if (p.state === 'SUCCEEDED') records = p.result?.records ?? [];
      else if (p.state !== 'NOT_STARTED' && p.state !== 'RUNNING') return ids;
    }
    for (const r of records ?? []) {
      const alias = String(r?.alias_id ?? '').trim().toLowerCase();
      if (alias && alias !== '__none__') ids.add(alias);
    }
  } catch {
    // no alias table: the application has no alternate IDs
  }
  return ids;
}

interface GuardianObjective {
  name?: string;
  objectiveType?: string;
}

interface GuardianSettingsValue {
  name?: string;
  eventKind?: string;
  tags?: string[];
  objectives?: GuardianObjective[];
}

export interface GuardianDetail {
  guardianId: string;
  guardianName: string;
  objectiveCount: number;
  objectives: string[];
  eventKind: string;
}

// Live equivalent of the "DT-SRE APP: Refresh /lookups/dtsrepoweredapp/guardians" workflow's aggregation logic,
// called on-demand from the modal instead of relying on a scheduled workflow — the
// Automation Engine schedule for that workflow proved unreliable to edit directly
// (edits didn't propagate to the actual trigger; see dql-lookup-table-load-cache-lag
// memory / project notes, 2026-08-26/27).
export default async function (input: unknown = undefined) {
  // App-invoked (useAppFunction) calls with the payload directly as the first
  // argument; `dtctl exec function` wraps it as { payload, environmentId, ... }.
  // Accept either shape so the same function is testable both ways.
  const raw = (input && typeof input === 'object' && 'payload' in (input as Record<string, unknown>)
    ? (input as { payload?: unknown }).payload
    : input) as { appId?: string; appCiField?: string; tagKeys?: string[] } | undefined;
  // Any of the configured tag keys identifies the application (the app sends its list; appCiField is the older single key).
  const tagKeys = (Array.isArray(raw?.tagKeys) ? raw.tagKeys : [raw?.appCiField || 'applicationci']).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  const appId = String(raw?.appId || '').trim().toLowerCase();
  if (!appId) return { guardians: [] };
  const ids = await idsOfApplication(appId);

  const res = await settingsObjectsClient.getSettingsObjects({
    schemaIds: 'app:dynatrace.site.reliability.guardian:guardians',
    fields: 'objectId,value',
    pageSize: 500,
  });
  const items = res.items || [];

  const guardians: GuardianDetail[] = [];
  for (const obj of items) {
    const v = (obj.value || {}) as GuardianSettingsValue;
    const tags = v.tags || [];
    let matches = false;
    for (const t of tags) {
      const i = String(t).indexOf(':');
      if (i > 0) {
        const k = String(t).slice(0, i).trim().toLowerCase();
        const val = String(t).slice(i + 1).trim().toLowerCase();
        if ((tagKeys.includes(k) || k === 'appci') && ids.has(val)) matches = true;
      }
    }
    if (!matches) continue;

    const objectives = Array.isArray(v.objectives) ? v.objectives : [];
    guardians.push({
      guardianId: String((obj as { objectId?: string }).objectId || ''),
      guardianName: String(v.name || 'Unnamed Guardian'),
      objectiveCount: objectives.length,
      objectives: objectives.map((o) => String(o.name || o.objectiveType || '?')),
      eventKind: String(v.eventKind || ''),
    });
  }

  guardians.sort((a, b) => a.guardianName.localeCompare(b.guardianName));
  return { guardians };
}
