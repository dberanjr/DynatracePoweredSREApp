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

export interface RunbookDetail {
  runbookName: string;
  runbookId: string;
  createdTime: string;
  lastModifiedTime: string;
  ownerName: string;
}

export interface OtherNotebookEntry {
  notebookName: string;
  reason: string;
}

// Live replacement for the "Refresh /lookups/runbooks" workflow's aggregation.
//
// Why this exists: that workflow runs SUCCESS daily but the /lookups/runbooks
// table contains only the "__none__" sentinel row, so the L3 Runbooks Linked
// check failed for every application with no way to tell "no runbooks exist"
// apart from "the pipeline is broken". Reading the Documents API on demand
// removes the scheduled-refresh failure mode entirely — the same reason
// getGuardianDetail and getDashboardDetail were migrated off lookup tables.
//
// Returns BOTH the matching runbooks and the app's other notebooks that failed
// the naming convention, so the modal can explain a zero result instead of
// rendering an unexplained empty table.
export default async function (input: unknown = undefined) {
  // App-invoked (useAppFunction) passes the payload directly; `dtctl exec
  // function` wraps it as { payload, environmentId, ... }. Accept either.
  const raw = (input && typeof input === 'object' && 'payload' in (input as Record<string, unknown>)
    ? (input as { payload?: unknown }).payload
    : input) as { appId?: string } | undefined;
  const appId = String(raw?.appId || '').trim().toLowerCase();
  if (!appId) return { runbooks: [], otherNotebooks: [] };

  const docs: DocumentEntry[] = [];
  let pageKey: string | null = null;
  do {
    const params = new URLSearchParams({ filter: "type=='notebook'", 'page-size': '500' });
    if (pageKey) params.set('page-key', pageKey);
    const r = await fetch(`/platform/document/v1/documents?${params.toString()}`);
    if (!r.ok) throw new Error(`Documents read failed: ${r.status} ${await r.text()}`);
    const body = await r.json();
    for (const d of body.documents || []) docs.push(d);
    pageKey = body.nextPageKey || null;
  } while (pageKey);

  // Naming rule: the name contains the word "Runbook" (any case) and the application's ID as a word, anywhere.
  const runbookRe = /runbook/i;

  const ids = await idsOfApplication(appId);
  const startsWithAppId = (name: string) => nameWords(name).some((w) => ids.has(w));

  const matches: DocumentEntry[] = [];
  const others: OtherNotebookEntry[] = [];
  for (const d of docs) {
    const name = d.name || '';
    const hasPrefix = startsWithAppId(name);
    const hasRunbook = runbookRe.test(name);
    if (hasPrefix && hasRunbook) {
      matches.push(d);
    } else if (hasPrefix) {
      // Belongs to this app but isn't named as a runbook — the most useful
      // thing to show a team whose check is failing.
      others.push({ notebookName: name, reason: 'Missing the word "Runbook" in the name' });
    } else if (hasRunbook && [...ids].some((id) => name.toLowerCase().includes(id))) {
      // Mentions the application ID and is a runbook, but not as a separate word (for example inside a longer number).
      others.push({ notebookName: name, reason: 'The application ID is not a separate word in the name' });
    }
  }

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
      // Best-effort — a missing scope or deactivated user shouldn't break the list.
    }
  }

  const runbooks: RunbookDetail[] = matches.map((d) => ({
    runbookName: d.name,
    runbookId: d.id,
    createdTime: d.modificationInfo?.createdTime || '',
    lastModifiedTime: d.modificationInfo?.lastModifiedTime || '',
    ownerName: (d.owner && ownerNames.get(d.owner)) || d.owner || 'Unknown',
  }));

  runbooks.sort((a, b) => a.runbookName.localeCompare(b.runbookName));
  others.sort((a, b) => a.notebookName.localeCompare(b.notebookName));
  return { runbooks, otherNotebooks: others.slice(0, 100) };
}
