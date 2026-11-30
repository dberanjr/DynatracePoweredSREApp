import React, { useId, useMemo, useState } from "react";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Heading, Paragraph } from "@dynatrace/strato-components/typography";
import { useDql } from "../hooks/useDql";
import { SLO_APP_ID_EXPR, appIdFromEntityTags, unmappedApplicationsQuery, APP_ID_MAP_ROWS_QUERY, appIdFromWorkflowTitle, expandAppId } from "../queries/maturityQueries";
import {
  INK,
  cardStyle,
  cardHeaderStyle,
  cardTitleStyle,
  cardMetaStyle,
  cardBodyStyle,
  chipStyle,
  noticeStyle,
  tableHeadCellStyle,
  tableCellStyle,
  tableHeadRowStyle,
  tableRowBorder,
} from "../components/redesignStyles";

import { APP_ID_FIELD, LOAD, APP_ID_LABEL, APP_ID_TAG_KEY } from "../settings/appSettings";
// Tagging / onboarding coverage: for every active application in the CMDB table, how much of its
// data the scorecards can actually find. Read-only: it measures, it never changes tenant config.
// Each signal is its own query so a missing lookup or a failing source degrades one column, not the page.
// The tag extraction mirrors the scorecard bulk queries (MaturityLeaderboard.tsx) on purpose, so a
// count here means "the scorecard will see it". Unlike the scorecards it does NOT drop codes longer
// than 3 characters; those are flagged instead of silently disappearing.

// eslint-disable-next-line noSecrets/no-secrets
const CMDB_QUERY = `${LOAD.cmdb}
| filter operational_status != "Retired"
| fields ${APP_ID_FIELD}, name, business_criticality, operational_status
| limit 10000`;

// application ID codes found in `${APP_ID_TAG_KEY}:<code>` tags on one entity type, with how many entities carry each.
const tagCodes = (entityFetch: string, countField: string) => `${entityFetch}
${appIdFromEntityTags()}
${expandAppId()}
| summarize ${countField} = count(), by:{${APP_ID_FIELD}}`;

const SERVICES_QUERY = tagCodes("fetch dt.entity.service", "n");
// Application names that resolve to no application ID, on each entity type the L1 checks count, fetched the way those
// checks fetch them. The same application is often spelled differently per type (a service says
// "BillingPortal", a synthetic test says "Billing Portal"), so a name can be mapped for one type and missed
// on another. Listing all four shows the spellings that still need a map row.
const UNMAPPED_SERVICES_QUERY = unmappedApplicationsQuery("fetch dt.entity.service");
const UNMAPPED_HOSTS_QUERY = unmappedApplicationsQuery("fetch dt.entity.host\n| limit 100000\n| filter lifetime[end] > asTimestamp(now()-2h)");
const UNMAPPED_RUM_QUERY = unmappedApplicationsQuery("fetch dt.entity.application, from:now()-1000d");
const UNMAPPED_SYNTHETIC_QUERY = unmappedApplicationsQuery("fetch dt.entity.synthetic_test");
const UNMAPPED_KINDS = ["services", "hosts", "RUM apps", "synthetic tests"] as const;
const UNMAPPED_KIND_ONE = ["service", "host", "RUM app", "synthetic test"] as const;
const HOSTS_QUERY = tagCodes("fetch dt.entity.host\n| limit 100000\n| filter lifetime[end] > asTimestamp(now()-2h)", "n");

const SLO_QUERY = `${LOAD.slo}
| fieldsAdd ${APP_ID_FIELD} = ${SLO_APP_ID_EXPR}
| summarize n = count(), by:{${APP_ID_FIELD}}`;
const GUARDIAN_QUERY = `${LOAD.guardians}
| fieldsAdd ${APP_ID_FIELD} = lower(appId)
| summarize n = count(), by:{${APP_ID_FIELD}}`;
const DASHBOARD_QUERY = `${LOAD.sloDashboards}
| fieldsAdd ${APP_ID_FIELD} = lower(appId)
| summarize n = count(), by:{${APP_ID_FIELD}}`;
const CRITICAL_QUERY = `${LOAD.criticalServices}
| fieldsAdd ${APP_ID_FIELD} = lower(appId)
| summarize n = count(), resolved = countIf(entity_ids != "-"), by:{${APP_ID_FIELD}}`;
const WORKFLOW_QUERY = `fetch dt.system.events, from:now()-30d
| filter event.provider == "AUTOMATION_ENGINE"
| filter event.kind == "WORKFLOW_EVENT" and event.type == "WORKFLOW_EXECUTION"
${appIdFromWorkflowTitle()}
| summarize n = countDistinct(\`dt.automation_engine.workflow.id\`), by:{${APP_ID_FIELD}}`;

interface Signal {
  key: "services" | "hosts" | "slos" | "guardians" | "dashboards" | "critical" | "workflows";
  label: string;
  /** How the scorecards find this resource: shown as the column tooltip and in the legend. */
  how: string;
}

const SIGNALS: Signal[] = [
  { key: "services", label: "Services", how: `Services tagged ${APP_ID_TAG_KEY}:<code>, or tagged Application:<name> with that name mapped to the code on Lookups > ${APP_ID_LABEL} map` },
  { key: "hosts", label: "Hosts", how: `Hosts tagged ${APP_ID_TAG_KEY}:<code>, or tagged Application:<name> mapped to the code on Lookups > ${APP_ID_LABEL} map` },
  { key: "slos", label: "SLOs", how: "SLO names that start with the code (from /lookups/dtsrepoweredapp/slo)" },
  { key: "guardians", label: "Guardians", how: `Site Reliability Guardians tagged ${APP_ID_TAG_KEY}:<code> (from /lookups/dtsrepoweredapp/guardians)` },
  { key: "dashboards", label: "SLO dashboards", how: "Dashboards named <code> … SLO (from /lookups/dtsrepoweredapp/slo_dashboards)" },
  { key: "critical", label: "Critical services", how: "Rows in the critical services seed; resolved = matched to a Dynatrace entity" },
  { key: "workflows", label: "Workflows", how: `Automation workflows whose title starts with the code, or with an application name in the ${APP_ID_LABEL} map (last 30 days)` },
];

interface Counts {
  n: number;
  resolved?: number;
}

// One source -> Map<code, counts>. `error` is set when the query failed (e.g. a lookup that doesn't exist yet).
function useSource(query: string) {
  const { data, error, isLoading } = useDql({ query });
  const map = useMemo(() => {
    const m = new Map<string, Counts>();
    for (const rec of data?.records ?? []) {
      const r = rec as Record<string, unknown>;
      const rawCode = r[APP_ID_FIELD];
      const code = typeof rawCode === "string" ? rawCode.trim().toLowerCase() : "";
      if (!code) continue;
      m.set(code, { n: Number(r.n ?? 0), resolved: r.resolved === undefined ? undefined : Number(r.resolved) });
    }
    return m;
  }, [data]);
  const message = error?.message;
  return useMemo(() => ({ map, error: message, isLoading }), [map, message, isLoading]);
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

// A titled card, the same container ScorecardCard uses, for each block of this page.
const Section = ({ title, meta, children }: { title: string; meta?: string; children: React.ReactNode }) => (
  <div style={cardStyle}>
    <div style={cardHeaderStyle}>
      <span style={cardTitleStyle}>{title}</span>
      {meta && <span style={cardMetaStyle}>{meta}</span>}
    </div>
    <div style={cardBodyStyle}>{children}</div>
  </div>
);

// ── Filtering and sorting of the application table ─────────────────────────────────────────────────────────────────
type SortKey = "code" | "name" | "tier" | "found" | (typeof SIGNALS)[number]["key"];
interface SortState {
  key: SortKey;
  dir: "asc" | "desc";
}

/** A column header that sorts the table when clicked, and stays at the top of the scrolling table. */
function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  center,
  title,
}: {
  label: string;
  sortKey: SortKey;
  sort: SortState | null;
  onSort: (key: SortKey) => void;
  center?: boolean;
  title?: string;
}) {
  const active = sort?.key === sortKey;
  return (
    <th
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
      title={title}
      style={{ ...tableHeadCellStyle, textAlign: center ? "center" : "left", position: "sticky", top: 0, zIndex: 2, background: "var(--panel, #F7F8FA)", boxShadow: "0 1px 0 var(--line, #E3E6EB)" }}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        style={{ all: "unset", cursor: "pointer", font: "inherit", letterSpacing: "inherit", textTransform: "inherit", color: active ? INK.text : "inherit" }}
      >
        {label}
        <span aria-hidden="true" style={{ marginLeft: 4, opacity: active ? 1 : 0.35 }}>
          {active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}
        </span>
      </button>
    </th>
  );
}

/** Sorted distinct non-empty values, for the filters' suggestions. */
const distinctValues = (values: string[]): string[] => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

/** A value matches when it contains ANY of the terms (partial, ignoring case); no terms matches everything. */
const matchesAny = (value: string, terms: string[]): boolean => {
  if (terms.length === 0) return true;
  const v = value.toLowerCase();
  return terms.some((term) => v.includes(term.toLowerCase()));
};

/**
 * Multi-select filter by partial match. Type a term and press Enter or comma to add it as a chip (picking a suggestion adds it too);
 * a row passes when its value contains any chip, and the text being typed counts as a chip while you type.
 */
function TermFilter({
  label,
  terms,
  onTerms,
  text,
  onText,
  suggestions,
}: {
  label: string;
  terms: string[];
  onTerms: (next: string[]) => void;
  text: string;
  onText: (next: string) => void;
  suggestions: string[];
}) {
  const listId = useId();
  const commit = (raw: string) => {
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return;
    onTerms([...new Set([...terms, ...parts])]);
    onText("");
  };
  return (
    <div style={{ flex: "1 1 220px", minWidth: 200 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: INK.muted, marginBottom: 3 }}>{label}</div>
      <div
        style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center", padding: "4px 6px", minHeight: 32, borderRadius: 6, border: "1px solid var(--line, #E3E6EB)", background: "var(--surface, transparent)" }}
      >
        {terms.map((term) => (
          <span key={term} style={{ ...chipStyle, display: "inline-flex", alignItems: "center", gap: 4 }}>
            {term}
            <button
              type="button"
              aria-label={`Remove ${term} from the ${label} filter`}
              onClick={() => onTerms(terms.filter((x) => x !== term))}
              style={{ all: "unset", cursor: "pointer", color: INK.muted, fontWeight: 700 }}
            >
              ×
            </button>
          </span>
        ))}
        <input
          aria-label={`${label} filter`}
          list={listId}
          value={text}
          placeholder={terms.length ? "" : "contains… (Enter adds)"}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            const picked = (e.nativeEvent as InputEvent).inputType === "insertReplacementText";   // a suggestion was chosen
            if (picked) commit(e.target.value);
            else onText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              commit(text);
            } else if (e.key === "Backspace" && !text && terms.length) onTerms(terms.slice(0, -1));
          }}
          onBlur={() => commit(text)}
          style={{ flex: 1, minWidth: 90, border: "none", outline: "none", background: "transparent", color: "inherit", fontSize: 12, padding: "2px 0" }}
        />
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </div>
    </div>
  );
}

export const CoveragePage = () => {
  const cmdb = useDql({ query: CMDB_QUERY });
  const services = useSource(SERVICES_QUERY);
  const hosts = useSource(HOSTS_QUERY);
  const slos = useSource(SLO_QUERY);
  const guardians = useSource(GUARDIAN_QUERY);
  const dashboards = useSource(DASHBOARD_QUERY);
  const critical = useSource(CRITICAL_QUERY);
  const workflows = useSource(WORKFLOW_QUERY);
  const unmappedServices = useDql({ query: UNMAPPED_SERVICES_QUERY });
  const unmappedHosts = useDql({ query: UNMAPPED_HOSTS_QUERY });
  const unmappedRum = useDql({ query: UNMAPPED_RUM_QUERY });
  const unmappedSynthetic = useDql({ query: UNMAPPED_SYNTHETIC_QUERY });
  const mapRowsSrc = useDql({ query: APP_ID_MAP_ROWS_QUERY });
  // Rebuilt only when a source's data or state changes, so the memos below stay stable.
  const sources = useMemo(
    () => ({ services, hosts, slos, guardians, dashboards, critical, workflows }),
    [services, hosts, slos, guardians, dashboards, critical, workflows]
  );

  const [idTerms, setIdTerms] = useState<string[]>([]);
  const [nameTerms, setNameTerms] = useState<string[]>([]);
  const [tierTerms, setTierTerms] = useState<string[]>([]);
  const [idText, setIdText] = useState("");
  const [nameText, setNameText] = useState("");
  const [tierText, setTierText] = useState("");
  // null = the default order (least ready first)
  const [sort, setSort] = useState<SortState | null>(null);

  const apps = useMemo(() => {
    const rows = (cmdb.data?.records ?? []).map((rec) => {
      const r = rec as Record<string, unknown>;
      const code = str(r[APP_ID_FIELD]);
      const key = code.toLowerCase();
      const found = SIGNALS.filter((s) => (sources[s.key].map.get(key)?.n ?? 0) > 0).length;
      return { code, key, name: str(r.name), tier: str(r.business_criticality), found, tooLong: code.length > 3 };
    });
    // Least ready first: those are the ones that need attention.
    return rows.sort((a, b) => a.found - b.found || a.key.localeCompare(b.key));
  }, [cmdb.data, sources]);

  // Codes present in service tags that are not in the CMDB table: usually typos or apps never registered.
  const cmdbKeys = useMemo(() => new Set(apps.map((a) => a.key)), [apps]);
  const orphans = useMemo(
    () => [...sources.services.map.entries()].filter(([code]) => !cmdbKeys.has(code)).sort((a, b) => b[1].n - a[1].n),
    [sources.services.map, cmdbKeys]
  );

  // Application names on services that no application ID covers: the to-do list for Lookups > application ID map.
  const unmappedSources = [unmappedServices, unmappedHosts, unmappedRum, unmappedSynthetic];
  const unmapped = useMemo(() => {
    const byName = new Map<string, { name: string; counts: number[]; total: number }>();
    [unmappedServices.data, unmappedHosts.data, unmappedRum.data, unmappedSynthetic.data].forEach((data, kind) => {
      for (const rec of data?.records ?? []) {
        const r = rec as Record<string, unknown>;
        const name = str(r.appIdName);
        if (!name) continue;
        const entry = byName.get(name) ?? { name, counts: [0, 0, 0, 0], total: 0 };
        const n = Number(r.entities ?? 0);
        entry.counts[kind] += n;
        entry.total += n;
        byName.set(name, entry);
      }
    });
    return [...byName.values()].sort((a, b) => b.total - a.total);
  }, [unmappedServices.data, unmappedHosts.data, unmappedRum.data, unmappedSynthetic.data]);
  // A source that failed (for example an entity type this tenant does not have) hides only its own column.
  const unmappedFailed = UNMAPPED_KINDS.filter((_, i) => unmappedSources[i].error);
  // Map rows that point at an application ID absent from the CMDB table: usually a typo in the code.
  const mapOrphans = useMemo(
    () =>
      (mapRowsSrc.data?.records ?? [])
        .map((rec) => {
          const r = rec as Record<string, unknown>;
          return { name: str(r.app_name), code: str(r[APP_ID_FIELD]) };
        })
        .filter((m) => m.code && !cmdbKeys.has(m.code.toLowerCase())),
    [mapRowsSrc.data, cmdbKeys]
  );

  const withPending = (terms: string[], text: string) => (text.trim() ? [...terms, text.trim()] : terms);
  const shownApps = useMemo(() => {
    const idF = withPending(idTerms, idText);
    const nameF = withPending(nameTerms, nameText);
    const tierF = withPending(tierTerms, tierText);
    const rows = apps.filter((a) => matchesAny(a.code, idF) && matchesAny(a.name, nameF) && matchesAny(a.tier, tierF));
    if (!sort) return rows;
    const sign = sort.dir === "asc" ? 1 : -1;
    const value = (a: (typeof apps)[number]): string | number =>
      sort.key === "code" ? a.code : sort.key === "name" ? a.name : sort.key === "tier" ? a.tier : sort.key === "found" ? a.found : sources[sort.key].map.get(a.key)?.n ?? 0;
    return [...rows].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" });
      return sign * c || a.key.localeCompare(b.key, undefined, { numeric: true });
    });
  }, [apps, sources, sort, idTerms, nameTerms, tierTerms, idText, nameText, tierText]);
  const idSuggestions = useMemo(() => distinctValues(apps.map((a) => a.code)), [apps]);
  const nameSuggestions = useMemo(() => distinctValues(apps.map((a) => a.name)), [apps]);
  const tierSuggestions = useMemo(() => distinctValues(apps.map((a) => a.tier)), [apps]);
  const filtering = idTerms.length + nameTerms.length + tierTerms.length > 0 || !!(idText.trim() || nameText.trim() || tierText.trim());
  const clearFilters = () => {
    setIdTerms([]);
    setNameTerms([]);
    setTierTerms([]);
    setIdText("");
    setNameText("");
    setTierText("");
  };
  const toggleSort = (key: SortKey) =>
    setSort((prev) => (prev && prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "code" || key === "name" || key === "tier" ? "asc" : "desc" }));

  const taggedApps = apps.filter((a) => (sources.services.map.get(a.key)?.n ?? 0) > 0).length;
  const failed = SIGNALS.filter((s) => sources[s.key].error);
  const loading = cmdb.isLoading;

  return (
    <Flex flexDirection="column" gap={20} padding={16}>
      <div>
        <Heading level={3} style={{ margin: "0 0 4px" }}>Tagging Coverage</Heading>
        <Paragraph style={{ margin: 0, fontSize: 13, color: INK.muted }}>
          For each active application in the CMDB table, how much of its data the scorecards can find. A dash means nothing was
          matched, so the related checks will fail or show n/a. Applications are listed least-ready first. This page only
          reads data; it changes nothing in your environment.
        </Paragraph>
      </div>

      {cmdb.error && (
        <div style={noticeStyle("fail")}>
          Could not load the CMDB table ({cmdb.error.message}). Load it on the Lookups tab first.
        </div>
      )}

      {failed.length > 0 && (
        <div style={noticeStyle("neutral")}>
          {failed.map((s) => (
            <div key={s.key}>
              <strong>{s.label}</strong> could not be read: {sources[s.key].error}
            </div>
          ))}
        </div>
      )}

      <div style={cardStyle}>
        <div style={cardHeaderStyle}>
          <span style={cardTitleStyle}>Application coverage</span>
          {!loading && !cmdb.error && (
            <span style={cardMetaStyle}>
              <strong>{taggedApps}</strong> of <strong>{apps.length}</strong> applications have tagged services
            </span>
          )}
        </div>
        {!loading && !cmdb.error && apps.length > 0 && taggedApps === 0 && (
          <div style={{ ...noticeStyle("warn"), margin: 13 }}>
            No service resolves to a CMDB {APP_ID_LABEL}, so the leaderboard and daily snapshot will be empty. Services resolve through an{" "}
            <code>{APP_ID_TAG_KEY}:&lt;code&gt;</code> tag or through the {APP_ID_LABEL} map on the Lookups tab.
          </div>
        )}
        {loading ? (
          <div style={cardBodyStyle}>
            <Paragraph>Loading…</Paragraph>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end", padding: "10px 13px", borderBottom: "1px solid var(--line, #E3E6EB)" }}>
              <TermFilter label={APP_ID_LABEL} terms={idTerms} onTerms={setIdTerms} text={idText} onText={setIdText} suggestions={idSuggestions} />
              <TermFilter label="Name" terms={nameTerms} onTerms={setNameTerms} text={nameText} onText={setNameText} suggestions={nameSuggestions} />
              <TermFilter label="Tier" terms={tierTerms} onTerms={setTierTerms} text={tierText} onText={setTierText} suggestions={tierSuggestions} />
              <div style={{ display: "flex", alignItems: "center", gap: 10, paddingBottom: 6, fontSize: 12, color: INK.muted }}>
                <span>
                  Showing <strong>{shownApps.length}</strong> of <strong>{apps.length}</strong>
                </span>
                {filtering && (
                  <button type="button" onClick={clearFilters} style={{ all: "unset", cursor: "pointer", color: INK.text, fontWeight: 600, textDecoration: "underline" }}>
                    Clear filters
                  </button>
                )}
              </div>
            </div>
            <div style={{ overflow: "auto", maxHeight: "calc(100vh - 240px)", minHeight: 240 }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr style={tableHeadRowStyle}>
                  <SortHeader label={APP_ID_LABEL} sortKey="code" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Name" sortKey="name" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Tier" sortKey="tier" sort={sort} onSort={toggleSort} />
                  {SIGNALS.map((s) => (
                    <SortHeader key={s.key} label={s.label} sortKey={s.key} sort={sort} onSort={toggleSort} center title={s.how} />
                  ))}
                  <SortHeader label="Found" sortKey="found" sort={sort} onSort={toggleSort} center />
                </tr>
              </thead>
              <tbody>
                {shownApps.length === 0 && (
                  <tr>
                    <td colSpan={SIGNALS.length + 4} style={{ padding: 16, textAlign: "center", fontSize: 12, color: INK.muted }}>
                      {apps.length === 0 ? "No active applications in the CMDB table." : "No application matches the filters."}
                    </td>
                  </tr>
                )}
                {shownApps.map((a) => (
                  <tr key={a.key} style={{ borderTop: tableRowBorder }}>
                    <td style={{ ...tableCellStyle, fontWeight: 700 }}>
                      {a.code}
                      {a.tooLong && (
                        <span
                          title="Longer than 3 characters: the scorecards, leaderboard and snapshot ignore codes this long. Use a 3-character code."
                          style={{ marginLeft: 6, color: INK.warn, fontWeight: 600 }}
                        >
                          ⚠ &gt;3 chars
                        </span>
                      )}
                    </td>
                    <td style={tableCellStyle}>{a.name}</td>
                    <td style={tableCellStyle}>{a.tier}</td>
                    {SIGNALS.map((s) => {
                      const src = sources[s.key];
                      const c = src.map.get(a.key);
                      const text =
                        src.error ? "?" : src.isLoading ? "…" : c && c.n > 0 ? (s.key === "critical" && c.resolved !== undefined ? `${c.resolved}/${c.n}` : String(c.n)) : "–";
                      const good = !src.error && !src.isLoading && !!c && c.n > 0 && (s.key !== "critical" || (c.resolved ?? 0) > 0);
                      return (
                        <td
                          key={s.key}
                          title={src.error ? src.error : s.how}
                          style={{ ...tableCellStyle, textAlign: "center", color: good ? INK.pass : INK.muted, fontWeight: good ? 700 : 400 }}
                        >
                          {text}
                        </td>
                      );
                    })}
                    <td style={{ ...tableCellStyle, textAlign: "center", fontWeight: 700 }}>
                      {a.found}/{SIGNALS.length}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </>
        )}
      </div>

      {orphans.length > 0 && (
        <Section title="Tagged codes that aren't in the CMDB table" meta={`${orphans.length}`}>
          <Paragraph style={{ margin: "0 0 8px", fontSize: 12, color: INK.muted }}>
            Services carry these <code>{APP_ID_FIELD}</code> tag values, but no CMDB row matches. They are usually typos, a
            different spelling than the CMDB code, or applications that were never registered. Fix the tag, or add the
            application on the Lookups tab.
          </Paragraph>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {orphans.slice(0, 40).map(([code, c]) => (
              <span key={code} style={chipStyle}>
                {code} <span style={{ color: INK.muted }}>({c.n} services{code.length > 3 ? ", >3 chars" : ""})</span>
              </span>
            ))}
            {orphans.length > 40 && <span style={{ fontSize: 12, color: INK.muted }}>…and {orphans.length - 40} more</span>}
          </div>
        </Section>
      )}

      {unmapped.length > 0 && (
        <Section title={`Application names with no ${APP_ID_LABEL}`} meta={`${unmapped.length}`}>
          <Paragraph style={{ margin: "0 0 8px", fontSize: 12, color: INK.muted }}>
            Services, hosts, RUM applications or synthetic tests carry these <code>Application:&lt;name&gt;</code> tags, but no{" "}
            <code>{APP_ID_FIELD}</code> tag and no row in the {APP_ID_LABEL} map, so the scorecards cannot see them. Add each name (without its
            environment suffix) on Lookups &gt; {APP_ID_LABEL} map. The same application is often spelled differently per type (for example
            "BillingPortal" on services and "Billing Portal" on synthetic tests): each spelling needs its own row.
            {unmappedFailed.length > 0 && <span style={{ color: INK.warn }}> Could not read: {unmappedFailed.join(", ")}.</span>}
          </Paragraph>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {unmapped.slice(0, 60).map((u) => (
              <span key={u.name} style={chipStyle}>
                {u.name}{" "}
                <span style={{ color: INK.muted }}>
                  ({UNMAPPED_KINDS.map((k, i) => (u.counts[i] > 0 ? `${u.counts[i]} ${u.counts[i] === 1 ? UNMAPPED_KIND_ONE[i] : k}` : "")).filter(Boolean).join(", ")})
                </span>
              </span>
            ))}
            {unmapped.length > 60 && <span style={{ fontSize: 12, color: INK.muted }}>…and {unmapped.length - 60} more</span>}
          </div>
        </Section>
      )}

      {mapOrphans.length > 0 && (
        <Section title={`${APP_ID_LABEL} map rows that point outside the CMDB table`} meta={`${mapOrphans.length}`}>
          <Paragraph style={{ margin: "0 0 8px", fontSize: 12, color: INK.muted }}>
            These map rows name an {APP_ID_LABEL} that has no active CMDB row, which is usually a typo in the code.
          </Paragraph>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {mapOrphans.slice(0, 40).map((m) => (
              <span key={m.name} style={chipStyle}>
                {m.name} <span style={{ color: INK.muted }}>→ {m.code}</span>
              </span>
            ))}
          </div>
        </Section>
      )}

      <Section title="How each column is matched">
        <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12, color: INK.muted }}>
          {SIGNALS.map((s) => (
            <div key={s.key}>
              <strong style={{ color: INK.text }}>{s.label}:</strong> {s.how}
            </div>
          ))}
        </div>
      </Section>
    </Flex>
  );
};
