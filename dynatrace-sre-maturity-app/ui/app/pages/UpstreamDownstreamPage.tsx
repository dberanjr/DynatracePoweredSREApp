import React, { useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { useDql } from "../hooks/useDql";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Heading, Paragraph } from "@dynatrace/strato-components/typography";
import { ProgressCircle } from "@dynatrace/strato-components-preview/content";
import { AppIdentityBar } from "../components/AppIdentityBar";
import { SPINE_BACKGROUND } from "../components/MaturitySpine";
import { ServiceGoldenSignalsTable, SeverityFilterValue } from "../components/ServiceGoldenSignalsTable";
import { DependencyGraphPanel, NodeMetrics } from "../components/DependencyGraphPanel";
import { DependencySummaryPanel, ChainShapeSummary, DirectDependencyRail } from "../components/DependencySummaryPanel";
import { SeverityLegend } from "../components/SeverityLegend";
import { useDependencyChain } from "../hooks/useDependencyChain";
import { ActiveProblemLink } from "../components/SmartscapeViewMenu";
import { appIdFromEntityTags, expandAppId } from "../queries/maturityQueries";

import { APP_ID_FIELD, LOAD, APP_ID_LABEL } from "../settings/appSettings";
const MAX_LEVELS = 8;

const STATUS_QUERY = (appId: string) => `${LOAD.cmdb}
| filter lower(${APP_ID_FIELD}) == lower("${appId}")
| fields operational_status
| limit 1`;

// Same active-problem join used per-level in useDependencyChain and in
// ServiceGoldenSignalsTable, scoped to a single known id — computed once
// here rather than inside each of the two chain hooks, since the selected
// service's own problem status is identical for both directions.
const ROOT_PROBLEM_QUERY = (serviceId: string) => `fetch dt.davis.problems, from:now()-30d
| filter event.status == "ACTIVE"
| expand affected_entity_ids
| filter affected_entity_ids == "${serviceId}"
| fieldsAdd role = if(affected_entity_ids == root_cause_entity_id, "Root cause", else: "Impacted")
| fieldsAdd roleRank = if(role == "Root cause", 0, else: 1)
| sort roleRank asc
| fields role, problemId = event.id, problemDisplayId = display_id
| limit 1`;

// Root's own traffic/latency for Perf-mode node sizing — same golden-signal
// shape used per-level in useDependencyChain, scoped to one known id.
const ROOT_METRICS_QUERY = (serviceId: string) => `timeseries {
    req = sum(dt.service.request.count, rollup: sum, scalar:true),
    p95 = percentile(dt.service.request.response_time, 95, rollup: avg, scalar:true)
  }, by:{dt.entity.service}, from:now()-1h
| filter dt.entity.service == "${serviceId}"
| fields reqCount = req, p95Us = p95
| limit 1`;

// Headline counts for the header card — a cheaper, count-only variant of
// ServiceGoldenSignalsTable's critical/problem joins (no timeseries lookups).
const SUMMARY_QUERY = (appId: string) => `fetch dt.entity.service
${appIdFromEntityTags()}
${expandAppId()}
| filter ${APP_ID_FIELD} == lower("${appId}")
| dedup id
| fields id
| lookup [
    ${LOAD.criticalServices}
    | filter lower(appId) == lower("${appId}")
    | filter entity_ids != "-"
    | fieldsAdd idList = splitString(entity_ids, " ")
    | expand idList
    | fields idList, severity
  ], sourceField:id, lookupField:idList, fields:{critSeverity = severity}
| lookup [
    fetch dt.davis.problems, from:now()-30d
    | filter event.status == "ACTIVE"
    | expand affected_entity_ids
    | fields affected_entity_ids
    | dedup affected_entity_ids
  ], sourceField:id, lookupField:affected_entity_ids, fields:{hasProblem = affected_entity_ids}
| fieldsAdd hasProblem = isNotNull(hasProblem)
| summarize
    total = count(),
    high = countIf(lower(critSeverity) == "high"),
    medium = countIf(startsWith(lower(critSeverity), "med")),
    low = countIf(lower(critSeverity) == "low"),
    activeProblems = countIf(hasProblem)`;

function SummaryChip({ label, value, valueColor }: { label: string; value: string | number; valueColor?: string }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: 5, flexShrink: 0 }}>
      <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.5, color: "rgba(255,255,255,.42)", textTransform: "uppercase" }}>
        {label}
      </span>
      <span style={{ fontSize: 13, fontWeight: 700, color: valueColor ?? "rgba(255,255,255,.9)" }}>{value}</span>
    </div>
  );
}

// Matches severityColor()'s violet ordinal ramp (dependencyUtils.ts) — one
// hue, monotone lightness, not signal colors.
const SEVERITY_OPTIONS: { key: SeverityFilterValue; label: string; color: string }[] = [
  { key: "high", label: "High", color: "#4c1d95" },
  { key: "medium", label: "Medium", color: "#7c3aed" },
  { key: "low", label: "Low", color: "#a78bfa" },
  { key: "none", label: "None", color: "var(--sre-text-secondary)" },
];

function SeverityFilterToggle({ active, onToggle }: { active: Set<SeverityFilterValue>; onToggle: (v: SeverityFilterValue) => void }) {
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
      <span style={{ fontSize: 11, color: "var(--sre-text-secondary)", fontWeight: 600 }}>Critical severity:</span>
      {SEVERITY_OPTIONS.map((opt) => {
        const isActive = active.has(opt.key);
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onToggle(opt.key)}
            style={{
              fontSize: 11,
              fontWeight: 700,
              padding: "3px 10px",
              borderRadius: 12,
              cursor: "pointer",
              border: `1px solid ${opt.color}`,
              background: isActive ? opt.color : "transparent",
              color: isActive ? "#fff" : opt.color,
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

interface Props {
  appId: string;
  onAppIdChange: (appId: string) => void;
}

export const UpstreamDownstreamPage = ({ appId, onAppIdChange }: Props) => {
  // Set by CheckDetailModal's "4. Smartscape Discovery" row click (see
  // dependenciesRowClick) via navigate("/upstream-downstream", {state}) — a
  // one-time handoff for the initial service, read only on first mount.
  // The ApplicationCI itself needs no handoff: it's shared App.tsx state
  // already showing this app before, during, and after the navigation.
  const location = useLocation();
  const initialSelection = location.state as { initialServiceId?: string; initialServiceName?: string } | null;
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(() => initialSelection?.initialServiceId ?? null);
  const [selectedServiceName, setSelectedServiceName] = useState<string>(() => initialSelection?.initialServiceName ?? "");
  const [upstreamLevels, setUpstreamLevels] = useState(1);
  const [downstreamLevels, setDownstreamLevels] = useState(1);
  const [severityFilter, setSeverityFilter] = useState<Set<SeverityFilterValue>>(new Set());
  // Set when an application ID badge in "Unique AppIds" is clicked. Keyed by which
  // application ID it was computed for — if the user later switches application ID through the
  // ordinary dropdown, this simply stops matching (rather than needing an
  // effect to explicitly clear it, which would race with the same-render
  // state updates below when this feature itself changes the application ID).
  const [problemServiceFilter, setProblemServiceFilter] = useState<{ appId: string; ids: Set<string> } | null>(null);

  const toggleSeverity = (v: SeverityFilterValue) => {
    setSeverityFilter((prev) => {
      const next = new Set(prev);
      if (next.has(v)) next.delete(v);
      else next.add(v);
      return next;
    });
  };

  const { data: statusData, isLoading: statusLoading } = useDql({ query: STATUS_QUERY(appId) });
  const status = String(statusData?.records?.[0]?.operational_status ?? "").trim();
  // A catalog without a status column (the column is optional) must not lock the page: a blank status counts as active; only Retired and FALSE are excluded.
  const isInProduction = !statusLoading && !["retired", "false"].includes(status.toLowerCase());

  const { data: summaryData } = useDql({ query: isInProduction ? SUMMARY_QUERY(appId) : "data record(skip = true) | limit 0" });
  const summary = summaryData?.records?.[0] as Record<string, unknown> | undefined;

  const upstreamChain = useDependencyChain(selectedServiceId, "backward", upstreamLevels);
  const downstreamChain = useDependencyChain(selectedServiceId, "forward", downstreamLevels);

  const { data: rootProblemData } = useDql({
    query: selectedServiceId ? ROOT_PROBLEM_QUERY(selectedServiceId) : "data record(skip = true) | limit 0",
  });
  const rootProblemRow = rootProblemData?.records?.[0] as Record<string, unknown> | undefined;
  // Memoized on the underlying record reference (stable across unrelated
  // re-renders when the query result itself hasn't changed) rather than
  // rebuilt as a fresh object literal every render — the same fix applied
  // to useDependencyChain, needed here too since this object flows into
  // DependencyGraphPanel's own useMemo and would otherwise retrigger its
  // fitView() effect (yanking a panned fullscreen map back to "fit") on any
  // unrelated re-render of this page.
  const rootProblem: ActiveProblemLink | null = useMemo(
    () =>
      rootProblemRow
        ? {
            role: String(rootProblemRow.role || ""),
            problemId: String(rootProblemRow.problemId || ""),
            problemDisplayId: rootProblemRow.problemDisplayId != null ? String(rootProblemRow.problemDisplayId) : null,
          }
        : null,
    [rootProblemRow],
  );

  const { data: rootMetricsData } = useDql({
    query: selectedServiceId ? ROOT_METRICS_QUERY(selectedServiceId) : "data record(skip = true) | limit 0",
  });
  const rootMetricsRow = rootMetricsData?.records?.[0] as Record<string, unknown> | undefined;
  const rootMetrics: NodeMetrics | null = useMemo(
    () =>
      rootMetricsRow
        ? { requestCount: rootMetricsRow.reqCount != null ? Number(rootMetricsRow.reqCount) : null, p95Us: rootMetricsRow.p95Us != null ? Number(rootMetricsRow.p95Us) : null }
        : null,
    [rootMetricsRow],
  );

  const handleSelect = (serviceId: string, serviceName: string) => {
    setSelectedServiceId(serviceId);
    setSelectedServiceName(serviceName);
    setUpstreamLevels(1);
    setDownstreamLevels(1);
  };

  // From an application ID badge click in "Unique AppIds": switch the global application ID
  // filter, restrict the service table to just the flagged services, and
  // either auto-select the one service or leave it to the user to pick
  // among several.
  const handleSelectAppId = (targetAppId: string, problematicServices: { id: string; name: string }[]) => {
    onAppIdChange(targetAppId);
    setProblemServiceFilter({ appId: targetAppId, ids: new Set(problematicServices.map((s) => s.id)) });
    if (problematicServices.length === 1) {
      handleSelect(problematicServices[0].id, problematicServices[0].name);
    } else {
      setSelectedServiceId(null);
      setSelectedServiceName("");
    }
  };

  const activeProblemFilterIds = problemServiceFilter?.appId === appId ? problemServiceFilter.ids : null;

  return (
    <Flex flexDirection="column" gap={20} padding={16}>
      <Heading level={3}>Dependencies — Upstream / Downstream</Heading>

      <div style={{ background: SPINE_BACKGROUND, borderRadius: 16, padding: "16px 24px 20px", boxShadow: "0 4px 24px rgba(0,0,0,0.12)" }}>
        <AppIdentityBar appId={appId} />
        <div style={{ borderTop: "1px solid rgba(255,255,255,.12)", marginTop: 14, paddingTop: 14 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "rgba(255,255,255,.5)", letterSpacing: 2, marginBottom: 10 }}>
            SERVICE OVERVIEW
          </div>
          {summary ? (
            <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
              <SummaryChip label="Services" value={Number(summary.total || 0)} />
              <SummaryChip label="High" value={Number(summary.high || 0)} valueColor="#FF6B6B" />
              <SummaryChip label="Medium" value={Number(summary.medium || 0)} valueColor="#FBBF24" />
              <SummaryChip label="Low" value={Number(summary.low || 0)} valueColor="#7DD3FC" />
              <SummaryChip label="Active problems" value={Number(summary.activeProblems || 0)} valueColor={Number(summary.activeProblems || 0) > 0 ? "#FF6B6B" : undefined} />
            </div>
          ) : (
            <Paragraph style={{ color: "rgba(255,255,255,.5)", fontSize: 12 }}>
              {isInProduction ? "Loading service overview…" : `Not available until an In-Production ${APP_ID_LABEL} is selected.`}
            </Paragraph>
          )}
        </div>
      </div>

      {statusLoading ? (
        <Flex justifyContent="center" padding={16}>
          <ProgressCircle />
        </Flex>
      ) : !isInProduction ? (
        <Paragraph style={{ color: "var(--sre-text-secondary)" }}>
          Call chain analysis requires an active application (not Retired) — <strong>{appId}</strong> is currently{" "}
          <strong>{status || "unknown"}</strong>.
        </Paragraph>
      ) : (
        <>
          <div>
            <Flex justifyContent="space-between" alignItems="center" style={{ marginBottom: 4, flexWrap: "wrap", gap: 8 }}>
              <Heading level={5}>Services</Heading>
              <SeverityFilterToggle active={severityFilter} onToggle={toggleSeverity} />
            </Flex>
            <div style={{ marginBottom: 8 }}>
              <SeverityLegend />
            </div>
            {activeProblemFilterIds && (
              <Flex
                alignItems="center"
                justifyContent="space-between"
                style={{ marginBottom: 8, padding: "6px 10px", borderRadius: 6, background: "rgba(220,53,69,0.08)", border: "1px solid rgba(220,53,69,0.3)" }}
              >
                <Paragraph style={{ fontSize: 12, color: "var(--sre-text-primary)", margin: 0 }}>
                  Showing {activeProblemFilterIds.size} problematic service{activeProblemFilterIds.size === 1 ? "" : "s"} for <strong>{appId}</strong>
                </Paragraph>
                <button
                  type="button"
                  onClick={() => setProblemServiceFilter(null)}
                  style={{ fontSize: 11, fontWeight: 700, color: "#dc3545", background: "transparent", border: "none", cursor: "pointer" }}
                >
                  Show all services
                </button>
              </Flex>
            )}
            <ServiceGoldenSignalsTable
              appId={appId}
              selectedServiceId={selectedServiceId}
              onSelect={handleSelect}
              severityFilter={severityFilter}
              restrictToServiceIds={activeProblemFilterIds}
            />
          </div>

          {!selectedServiceId ? (
            <Paragraph style={{ color: "var(--sre-text-secondary)", opacity: 0.6 }}>
              Select a service above to view its upstream and downstream call chains.
            </Paragraph>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
              <div>
                <Heading level={5} style={{ marginBottom: 8 }}>
                  Upstream — {selectedServiceName}
                </Heading>
                {/* Direct (level-1) dependencies sit in a narrow rail to the
                    left of the map instead of stacked below it — the rest
                    of DependencySummaryPanel (hideLevel1) picks up at level 2. */}
                <div style={{ display: "flex", gap: 12 }}>
                  <DirectDependencyRail direction="upstream" chain={upstreamChain} onSelectService={handleSelect} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <ChainShapeSummary direction="upstream" chain={upstreamChain} selectedLevel={upstreamLevels} onLevelClick={setUpstreamLevels} />
                    <DependencyGraphPanel
                      direction="backward"
                      originId={selectedServiceId}
                      originName={selectedServiceName}
                      originAppId={appId}
                      chain={upstreamChain}
                      levels={upstreamLevels}
                      maxLevels={MAX_LEVELS}
                      onLevelsChange={setUpstreamLevels}
                      rootProblem={rootProblem}
                      rootMetrics={rootMetrics}
                    />
                    <div style={{ marginTop: 12 }}>
                      <DependencySummaryPanel
                        direction="upstream"
                        chain={upstreamChain}
                        levels={upstreamLevels}
                        onSelectService={handleSelect}
                        onSelectAppId={handleSelectAppId}
                        hideLevel1
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <Heading level={5} style={{ marginBottom: 8 }}>
                  Downstream — {selectedServiceName}
                </Heading>
                <div style={{ display: "flex", gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <ChainShapeSummary direction="downstream" chain={downstreamChain} selectedLevel={downstreamLevels} onLevelClick={setDownstreamLevels} />
                    <DependencyGraphPanel
                      direction="forward"
                      originId={selectedServiceId}
                      originName={selectedServiceName}
                      originAppId={appId}
                      chain={downstreamChain}
                      levels={downstreamLevels}
                      maxLevels={MAX_LEVELS}
                      onLevelsChange={setDownstreamLevels}
                      rootProblem={rootProblem}
                      rootMetrics={rootMetrics}
                    />
                    <div style={{ marginTop: 12 }}>
                      <DependencySummaryPanel
                        direction="downstream"
                        chain={downstreamChain}
                        levels={downstreamLevels}
                        onSelectService={handleSelect}
                        onSelectAppId={handleSelectAppId}
                        hideLevel1
                      />
                    </div>
                  </div>
                  <DirectDependencyRail direction="downstream" chain={downstreamChain} onSelectService={handleSelect} />
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </Flex>
  );
};
