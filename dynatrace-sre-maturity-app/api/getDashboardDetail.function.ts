import { queryExecutionClient } from '@dynatrace-sdk/client-query';
import { getEnvironmentId } from '@dynatrace-sdk/app-environment';
import { usersAndGroupsClient } from '@dynatrace-sdk/client-iam';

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

// The naming rule (same as the app's queries, see nameWordsExpr in ui/app/queries/maturityQueries.ts): a name belongs to an
// application when the application's ID is one of its WORDS, ignoring case. Words are separated by whitespace and _ - : / . , ( ) [ ] |
const nameWords = (name: string): string[] => name.toLowerCase().split(/[\s_\-:/.,()[\]|]+/).filter(Boolean);

interface DocumentEntry {
  id: string;
  name: string;
  owner?: string;
  modificationInfo?: {
    createdTime?: string;
    lastModifiedTime?: string;
  };
}

export interface DashboardDetail {
  dashboardName: string;
  dashboardId: string;
  createdTime: string;
  lastModifiedTime: string;
  ownerName: string;
}

// Live equivalent of the "DT-SRE APP: Refresh /lookups/dtsrepoweredapp/slo_dashboards" workflow's aggregation
// logic, called on-demand from the modal instead of relying on a scheduled workflow —
// same reliability issue as getGuardianDetail.function.ts.
export default async function (input: unknown = undefined) {
  // App-invoked (useAppFunction) calls with the payload directly as the first
  // argument; `dtctl exec function` wraps it as { payload, environmentId, ... }.
  // Accept either shape so the same function is testable both ways.
  const raw = (input && typeof input === 'object' && 'payload' in (input as Record<string, unknown>)
    ? (input as { payload?: unknown }).payload
    : input) as { appId?: string } | undefined;
  const appId = String(raw?.appId || '').trim().toLowerCase();
  if (!appId) return { dashboards: [] };

  const docs: DocumentEntry[] = [];
  let pageKey: string | null = null;
  do {
    const params = new URLSearchParams({ filter: "type=='dashboard'", 'page-size': '500' });
    if (pageKey) params.set('page-key', pageKey);
    const r = await fetch(`/platform/document/v1/documents?${params.toString()}`);
    if (!r.ok) throw new Error(`Documents read failed: ${r.status} ${await r.text()}`);
    const body = await r.json();
    for (const d of body.documents || []) docs.push(d);
    pageKey = body.nextPageKey || null;
  } while (pageKey);

  // Naming rule: the name contains "SLO" as a standalone uppercase token and the application's ID as a word, anywhere.
  const sloRe = /(^|[^A-Z])SLO([^A-Z]|$)/;
  const ids = await idsOfApplication(appId);
  const matches = docs.filter((d) => {
    const name = d.name || '';
    return sloRe.test(name) && nameWords(name).some((w) => ids.has(w));
  });

  // Resolve owner UUIDs -> display names in one batch call.
  const ownerIds = Array.from(new Set(matches.map((d) => d.owner).filter((o): o is string => !!o)));
  const ownerNames = new Map<string, string>();
  if (ownerIds.length > 0) {
    try {
      const res = await usersAndGroupsClient.getActiveUsersForOrganizationalLevelPost({
        levelType: 'environment',
        levelId: getEnvironmentId(),
        body: ownerIds,
      });
      for (const u of res.results || []) {
        const display = [u.name, u.surname].filter(Boolean).join(' ') || u.email || u.uid;
        ownerNames.set(u.uid, display);
      }
    } catch {
      // Owner resolution is best-effort — missing iam:users:read scope or a
      // deactivated user shouldn't break the whole dashboard list.
    }
  }

  const dashboards: DashboardDetail[] = matches.map((d) => ({
    dashboardName: d.name,
    dashboardId: d.id,
    createdTime: d.modificationInfo?.createdTime || '',
    lastModifiedTime: d.modificationInfo?.lastModifiedTime || '',
    ownerName: (d.owner && ownerNames.get(d.owner)) || d.owner || 'Unknown',
  }));

  dashboards.sort((a, b) => a.dashboardName.localeCompare(b.dashboardName));
  return { dashboards };
}
