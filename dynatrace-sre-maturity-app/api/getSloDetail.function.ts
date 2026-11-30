import { queryExecutionClient } from '@dynatrace-sdk/client-query';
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

interface PlatformSlo {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  criteria?: { target?: number; timeframeFrom?: string; timeframeTo?: string }[];
}

export interface SloDetail {
  sloId: string;
  sloName: string;
  sloType: string;
  target: number | null;
  description: string;
}

// Live equivalent of the "Write SLOs to Lookup" workflow's name list, enriched
// with target/description via the Gen3 SLO platform API (/platform/slo/v1/slos)
// — called on-demand so the modal can link each row straight to its SLO, which
// the lookup-table-based name list can't do without an ID.
export default async function (input: unknown = undefined) {
  const raw = (input && typeof input === 'object' && 'payload' in (input as Record<string, unknown>)
    ? (input as { payload?: unknown }).payload
    : input) as { appId?: string; appCiField?: string; tagKeys?: string[]; sloIdFromTag?: boolean } | undefined;
  const appId = String(raw?.appId || '').trim().toLowerCase();
  if (!appId) return { slos: [] };

  const slos: PlatformSlo[] = [];
  let pageKey: string | null = null;
  do {
    // The platform SLO API rejects page-size when page-key is set.
    const params = new URLSearchParams(pageKey ? { 'page-key': pageKey } : { 'page-size': '500' });
    const r = await fetch(`/platform/slo/v1/slos?${params.toString()}`);
    if (!r.ok) throw new Error(`SLO list read failed: ${r.status} ${await r.text()}`);
    const body = await r.json();
    for (const s of body.slos || []) slos.push(s);
    pageKey = body.nextPageKey || null;
  } while (pageKey);

  // Settings with an SLO Application ID column identify an SLO by its `<appCiField>:<id>` tag (the same rule the
  // refresh workflow uses); otherwise the application's ID must be a word of the name.
  // Any of the configured tag keys identifies the application (the app sends its list; appCiField is the older single key).
  const tagKeys = (Array.isArray(raw?.tagKeys) ? raw.tagKeys : [raw?.appCiField]).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean);
  const byTag = raw?.sloIdFromTag === true && tagKeys.length > 0;
  const ids = await idsOfApplication(appId);
  const matches = slos.filter((s) =>
    byTag
      ? (s.tags || []).some((t) => tagKeys.some((k) => [...ids].some((id) => t.toLowerCase() === `${k}:${id}`)))
      : nameWords(s.name || '').some((w) => ids.has(w)),
  );

  const details: SloDetail[] = matches.map((s) => {
    const lastToken = s.name.split('-').pop() || s.name;
    const sloType = lastToken.endsWith('SLO') ? lastToken.slice(0, -3) : lastToken;
    const target = s.criteria?.[0]?.target ?? null;
    return {
      sloId: s.id,
      sloName: s.name,
      sloType,
      target,
      description: s.description || '',
    };
  });

  details.sort((a, b) => a.sloName.localeCompare(b.sloName));
  return { slos: details };
}
