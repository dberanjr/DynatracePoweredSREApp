import React, { useMemo, useEffect } from "react";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Heading, Paragraph } from "@dynatrace/strato-components/typography";
import { ProgressCircle } from "@dynatrace/strato-components-preview/content";
import { useDql, useAppFunction } from "../hooks/useDql";
import { useDqlWithCache } from "../hooks/useDqlWithCache";
import { COMPANY_NAME } from "../settings/appSettings";
import { bulkQueryForLevel, levelMax, levelSignals, MAX_LEVELS, type MaturityModel } from "../queries/maturityQueries";
import { useMaturityModel } from "../hooks/useMaturityModel";



import { APP_ID_FIELD, LOAD, APP_ID_MAX_LENGTH } from "../settings/appSettings";
import { CRITICAL_TIERS_NOTE, tierBarColor, tierInfo } from "../settings/profile";
// ── CMDB info ──
// Primary: CMDB lookup table
const CMDB_LOOKUP_QUERY = `${LOAD.cmdb}
| fieldsAdd appId = lower(${APP_ID_FIELD})
| fields appId, ciname = name, tier = business_criticality, app_owner_name = owned_by`;

// Fallback: bizevents ServiceNow import
const CMDB_FALLBACK_QUERY = `fetch bizevents, from:now()-48h
| filter event.type == "workflow.import.servicenow.appci"
| fieldsAdd appId = lower(${APP_ID_FIELD})
| filter isNotNull(appId)
| filter stringLength(appId) <= ${APP_ID_MAX_LENGTH}
| sort timestamp desc
| dedup appId
| fields appId, ciname, tier, app_owner_name`;

// ── Pillars: one per level of the maturity model ──
// The built-in model keeps the short labels and colours this page has always used. A customer's model shows its own level
// names and colours.
const LEGACY_PILLARS = [
  { label: "Observe", color: "#3BACF0" },
  { label: "Measure", color: "#1966FF" },
  { label: "AI Ops", color: "#5E28E5" },
  { label: "Proactive", color: "#8D1CDC" },
  { label: "Auto", color: "#49C2B3" },
];
// The overall level of an application or of the enterprise, from its overall percentage. Built-in model: the thresholds and
// names this page has always used. A customer's model: the levels share 0-100% evenly.
const LEGACY_LEVELS = [
  { from: 0, label: "Observe", big: "Observability", color: "#3BACF0" },
  { from: 30, label: "Measured", big: "Measured", color: "#1966FF" },
  { from: 50, label: "AI-Assisted", big: "AI-Assisted", color: "#5E28E5" },
  { from: 65, label: "Proactive", big: "Proactive", color: "#8D1CDC" },
  { from: 80, label: "Autonomous", big: "Autonomous", color: "#49C2B3" },
];

interface Pillar { key: string; label: string; color: string; max: number }

function pillarsFor(model: MaturityModel, custom: boolean): Pillar[] {
  return model.levels.map((lv, i) => ({
    key: lv.id,
    label: custom ? lv.name : (LEGACY_PILLARS[i]?.label ?? lv.name),
    color: custom ? lv.color : (LEGACY_PILLARS[i]?.color ?? lv.color),
    max: levelMax(lv.id, model),
  }));
}

interface AppScore {
  appId: string;
  name: string;
  tier: string;
  owner: string;
  /** Score per level, in the order of the model's levels. */
  levelScores: number[];
  total: number;
  pct: number;
}

// ── Visual components ──

function MiniRing({ score, max, color }: { score: number; max: number; color: string }) {
  const pct = max > 0 ? (score / max) * 100 : 0;
  const size = 52;
  const sw = 5;
  const r = (size - sw) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ - (pct / 100) * circ;
  return (
    <Flex flexDirection="column" alignItems="center" className="sre-mini-ring" style={{ width: 64 }}>
      <div className="sre-mini-ring-donut" style={{ position: "relative", width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(0,0,0,0.06)" strokeWidth={sw} />
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={sw}
            strokeDasharray={circ} strokeDashoffset={offset} strokeLinecap="round"
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            style={{ transition: "stroke-dashoffset 0.6s ease" }} />
        </svg>
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 800, color }}>{score}/{max}</span>
        </div>
      </div>
      {/* Compact text fallback — shown when donut is hidden */}
      <span className="sre-mini-ring-compact" style={{ display: "none", fontSize: 13, fontWeight: 800, color, textAlign: "center" }}>{score}/{max}</span>
      <span className="sre-mini-ring-pct" style={{ fontSize: 9, fontWeight: 700, color, marginTop: 2 }}>{Math.round(pct)}%</span>
    </Flex>
  );
}

function OverallBar({ pct, color }: { pct: number; color: string }) {
  return (
    <Flex alignItems="center" gap={6} style={{ minWidth: 90 }}>
      <div style={{ flex: 1, height: 8, borderRadius: 4, background: "rgba(0,0,0,0.06)", overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${pct}%`, borderRadius: 4,
          background: `linear-gradient(90deg, ${color}, ${color}cc)`, transition: "width 0.8s ease" }} />
      </div>
      <span style={{ fontSize: 13, fontWeight: 800, color, minWidth: 34, textAlign: "right" }}>{pct}%</span>
    </Flex>
  );
}

function getGradeColor(pct: number): string {
  if (pct >= 80) return "#49C2B3";
  if (pct >= 60) return "#49C2B3";
  if (pct >= 40) return "#C93FDB";
  if (pct >= 20) return "#8D1CDC";
  return "#dc3545";
}

function getMaturityLevel(pct: number, model: MaturityModel, custom: boolean): { level: string; label: string; big: string; color: string } {
  const n = model.levels.length;
  const legacy = !custom && n === LEGACY_LEVELS.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const from = legacy ? LEGACY_LEVELS[i].from : (i * 100) / n;
    if (pct >= from) idx = i;
  }
  const lv = model.levels[idx];
  return legacy
    ? { level: lv.id, label: LEGACY_LEVELS[idx].label, big: LEGACY_LEVELS[idx].big, color: LEGACY_LEVELS[idx].color }
    : { level: lv.id, label: lv.name, big: lv.name, color: lv.color };
}

function getRankDisplay(i: number): string {
  if (i === 0) return "\ud83e\udd47";
  if (i === 1) return "\ud83e\udd48";
  if (i === 2) return "\ud83e\udd49";
  return String(i + 1);
}

function TierMaturityBar({ tier, pct, count, color }: { tier: string; pct: number; count: number; color: string }) {
  return (
    <div style={{ flex: 1, minWidth: 140 }}>
      <Flex justifyContent="space-between" alignItems="baseline" style={{ marginBottom: 4 }}>
        <span style={{ fontSize: 12, fontWeight: 700, color }}>{tier}</span>
        <span style={{ fontSize: 11, color: "rgba(255,255,255,0.4)" }}>{count} apps</span>
      </Flex>
      <div style={{ height: 10, borderRadius: 5, background: "rgba(255,255,255,0.1)", overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${pct}%`, borderRadius: 5,
          background: `linear-gradient(90deg, ${color}, ${color}cc)`, transition: "width 0.8s ease" }} />
      </div>
      <div style={{ fontSize: 20, fontWeight: 800, color, marginTop: 4, textAlign: "center" }}>{pct}%</div>
    </div>
  );
}

// ── Main component ──

export interface TierMaturityData {
  tier: string;
  count: number;
  pct: number;
  color: string;
}

export const MaturityLeaderboard = ({ onTierData }: { onTierData?: (data: TierMaturityData[], enterprisePct: number) => void }) => {
  const { model, custom, errors: modelErrors, isLoading: modelL } = useMaturityModel();
  const pillars = useMemo(() => pillarsFor(model, custom), [model, custom]);
  const totalMax = useMemo(() => pillars.reduce((sum, p) => sum + p.max, 0), [pillars]);
  const NONE = "data record(skip = true) | limit 0";
  // One bulk query per level of the model (the most levels is MAX_LEVELS; unused slots run nothing). Nothing runs until the
  // model has been read, so a customer's levels are never first scored with the built-in ones.
  const levelQuery = (i: number): string => (!modelL && i < model.levels.length ? bulkQueryForLevel(model.levels[i].id, model) : NONE);
  const levelQueries = Array.from({ length: MAX_LEVELS }, (_, i) => levelQuery(i));
  const r0 = useDqlWithCache({ query: levelQueries[0] });
  const r1 = useDqlWithCache({ query: levelQueries[1] });
  const r2 = useDqlWithCache({ query: levelQueries[2] });
  const r3 = useDqlWithCache({ query: levelQueries[3] });
  const r4 = useDqlWithCache({ query: levelQueries[4] });
  const r5 = useDqlWithCache({ query: levelQueries[5] });
  const r6 = useDqlWithCache({ query: levelQueries[6] });
  const levelResults = [r0, r1, r2, r3, r4, r5, r6];
  const { data: runbookCountsData, isLoading: runbookCountsL } = useAppFunction<{ counts?: Record<string, number> }>(
    { name: "getAllRunbookCounts", data: {} },
    { autoFetch: true, autoFetchOnUpdate: true }
  );
  const { data: cmdbLookupData, isLoading: cmdbLookupL, error: cmdbLookupErr } = useDql({ query: CMDB_LOOKUP_QUERY });
  const { data: cmdbFallbackData, isLoading: cmdbFallbackL } = useDql({
    query: cmdbLookupErr ? CMDB_FALLBACK_QUERY : "data record(skip = true) | limit 0",
  });

  const cmdbData = cmdbLookupErr ? cmdbFallbackData : cmdbLookupData;
  const cmdbL = cmdbLookupErr ? cmdbFallbackL : cmdbLookupL;

  const loading = modelL || levelResults.slice(0, model.levels.length).some((r) => r.isLoading) || cmdbL || runbookCountsL;

  const { scores, tierMaturity, enterprisePct } = useMemo(() => {
    const l1Data = levelResults[0].data;
    if (!l1Data?.records) return { scores: [], tierMaturity: [], enterprisePct: 0 };

    // Build lookup maps, one per level
    const makeMap = (records: Record<string, unknown>[] | undefined, scoreKey: string) => {
      const m = new Map<string, number>();
      (records || []).forEach((r) => m.set(String(r[APP_ID_FIELD]), Number(r[scoreKey] || 0)));
      return m;
    };
    const levelMaps = model.levels.map((lv, i) =>
      makeMap(levelResults[i].data?.records as Record<string, unknown>[] | undefined, `l${lv.id.slice(1)}Score`));

    // Runbooks Linked can't be computed in the bulk DQL (the Documents API has no DQL equivalent), so the level that
    // holds it never counts it in its DQL score: merge the live bulk count in here instead of double-counting.
    const runbookCounts = runbookCountsData?.counts ?? {};
    model.levels.forEach((lv, i) => {
      const weight = levelSignals(lv.id, model).filter((x) => x.signal.pass.kind === "client").reduce((sum, x) => sum + x.weight, 0);
      if (weight === 0) return;
      Array.from(levelMaps[i].keys()).forEach((appId) => {
        if ((runbookCounts[appId] ?? 0) > 0) levelMaps[i].set(appId, (levelMaps[i].get(appId) ?? 0) + weight);
      });
    });

    const cmdbMap = new Map<string, Record<string, unknown>>();
    ((cmdbData?.records || []) as Record<string, unknown>[]).forEach((r) => {
      cmdbMap.set(String(r.appId), r);
    });

    // All unique appIds from the first level
    const allApps: AppScore[] = Array.from(levelMaps[0].keys()).map((appId) => {
      const levelScores = levelMaps.map((m) => m.get(appId) || 0);
      const total = levelScores.reduce((sum, v) => sum + v, 0);
      const pct = totalMax > 0 ? Math.round((total / totalMax) * 100) : 0;
      const cmdb = cmdbMap.get(appId);
      return {
        appId,
        name: String(cmdb?.ciname || ""),
        tier: String(cmdb?.tier || ""),
        owner: String(cmdb?.app_owner_name || ""),
        levelScores, total, pct,
      };
    });

    // Enterprise maturity by tier
    // Tier values are interpreted through Settings -> Tier values (label, order, which count as critical).
    const tierAgg: Record<string, { sum: number; count: number; rank: number; raw: string }> = {};
    allApps.forEach((a) => {
      if (!a.tier) return;
      const info = tierInfo(a.tier);
      const t = info.label;
      if (!tierAgg[t]) tierAgg[t] = { sum: 0, count: 0, rank: info.rank < 0 ? 99 : info.rank, raw: a.tier };
      tierAgg[t].sum += a.pct;
      tierAgg[t].count += 1;
    });
    const tierMaturity = Object.entries(tierAgg)
      .sort(([a, x], [b, y]) => x.rank - y.rank || a.localeCompare(b))
      .map(([tier, d]) => ({ tier, count: d.count, pct: Math.round(d.sum / d.count), color: tierBarColor(d.raw) }));

    // Enterprise maturity level based on the critical tiers only
    const tier12Apps = allApps.filter((a) => a.tier && tierInfo(a.tier).critical);
    const enterprisePct = tier12Apps.length > 0 ? Math.round(tier12Apps.reduce((s, a) => s + a.pct, 0) / tier12Apps.length) : 0;

    const top25 = allApps.sort((a, b) => b.pct - a.pct || b.total - a.total).slice(0, 25);
    return { scores: top25, tierMaturity, enterprisePct };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- levelResults is rebuilt every render; its data objects are the real inputs
  }, [r0.data, r1.data, r2.data, r3.data, r4.data, r5.data, r6.data, model, totalMax, cmdbData, runbookCountsData]);

  useEffect(() => {
    if (onTierData && tierMaturity.length > 0) {
      onTierData(tierMaturity, enterprisePct);
    }
  }, [tierMaturity, enterprisePct, onTierData]);

  if (loading) {
    return (
      <div style={{ background: "linear-gradient(135deg, #1A2440, #1A2440)", borderRadius: 16, padding: 32,
        display: "flex", alignItems: "center", justifyContent: "center", gap: 12 }}>
        <ProgressCircle size="small" />
        <Paragraph style={{ color: "rgba(255,255,255,0.7)" }}>Computing maturity scores across all applications...</Paragraph>
      </div>
    );
  }

  const modelNote = modelErrors.length > 0
    ? `The maturity model table has a mistake, so the built-in levels are shown: ${modelErrors.slice(0, 3).join("; ")}${modelErrors.length > 3 ? ` (and ${modelErrors.length - 3} more)` : ""}`
    : "";
  const eColor = getGradeColor(enterprisePct);
  const enterpriseLevel = getMaturityLevel(enterprisePct, model, custom);
  const gridColumns = `32px 2fr 1fr ${pillars.map(() => "1fr").join(" ")} 1.2fr`;

  return (
    <Flex flexDirection="column" gap={20}>
      {modelNote && <Paragraph style={{ color: "#C93FDB", fontSize: 12 }}>{modelNote}</Paragraph>}
      {/* Enterprise Summary */}
      <div style={{ background: "linear-gradient(135deg, #1A2440 0%, #1A2440 100%)", borderRadius: 16,
        padding: "28px 32px", boxShadow: "0 4px 24px rgba(0,0,0,0.12)" }}>
        <div className="sre-enterprise-summary">
          <div className="sre-enterprise-left">
            {/* Maturity Level */}
            <Flex flexDirection="column" alignItems="center" gap={4}>
              <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.35)", letterSpacing: 1 }}>MATURITY LEVEL</span>
              <span className="sre-level-value" style={{
                fontSize: 64, fontWeight: 900, lineHeight: 1,
                color: eColor,
                textShadow: `0 0 30px ${eColor}40`,
              }}>
                {enterpriseLevel.level}
              </span>
              <span style={{
                fontSize: 11, fontWeight: 700, letterSpacing: 0.5,
                color: eColor, opacity: 0.8,
              }}>
                {enterpriseLevel.big}
              </span>
              <span style={{ fontSize: 8, color: "rgba(255,255,255,0.25)", marginTop: 2 }}>{CRITICAL_TIERS_NOTE}</span>
            </Flex>

            {/* Divider */}
            <div style={{ width: 1, height: 80, background: "rgba(255,255,255,0.1)" }} />

            {/* Percentage */}
            <Flex flexDirection="column" alignItems="center" gap={4}>
              <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.35)", letterSpacing: 1 }}>ENTERPRISE SCORE</span>
              <span className="sre-score-value" style={{ fontSize: 52, fontWeight: 900, color: eColor, lineHeight: 1 }}>{enterprisePct}%</span>
              <div style={{ width: 120, height: 6, borderRadius: 3, background: "rgba(255,255,255,0.08)", overflow: "hidden", marginTop: 4 }}>
                <div style={{ height: "100%", width: `${enterprisePct}%`, borderRadius: 3, background: eColor, transition: "width 0.8s ease" }} />
              </div>
            </Flex>
          </div>
          <div className="sre-enterprise-tiers">
            <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.35)", letterSpacing: 1, marginBottom: 12 }}>MATURITY BY BUSINESS CRITICALITY</div>
            <div className="sre-tier-grid">
              {tierMaturity.map((t) => <TierMaturityBar key={t.tier} {...t} />)}
            </div>
          </div>
        </div>
      </div>

      {/* Leaderboard */}
      <div style={{ background: "var(--sre-surface, #fff)", borderRadius: 16,
        border: "1px solid var(--sre-border)", overflow: "hidden", boxShadow: "0 2px 12px var(--sre-card-shadow)" }}>
        {/* Header */}
        <div style={{
          background: "linear-gradient(135deg, #49C2B3, #1966FF, #5E28E5, #8D1CDC)",
          padding: "16px 28px",
          display: "flex", justifyContent: "space-between", alignItems: "center",
        }}>
          <div>
            <div style={{ fontSize: 20, fontWeight: 900, color: "#fff" }}>SRE Maturity Leaders</div>
            <div style={{ fontSize: 11, color: "rgba(255,255,255,0.7)", marginTop: 2 }}>Top 25 Applications at {COMPANY_NAME}</div>
          </div>
          <div style={{ fontSize: 28 }}>{"\ud83c\udfc6"}</div>
        </div>

        {/* Column headers */}
        <div style={{
          display: "grid",
          gridTemplateColumns: gridColumns,
          padding: "8px 20px",
          borderBottom: "2px solid var(--sre-border)",
          gap: 6,
          alignItems: "center",
        }}>
          <span style={{ fontSize: 9, fontWeight: 700, color: "var(--sre-text-secondary)" }}>#</span>
          <span style={{ fontSize: 9, fontWeight: 700, color: "var(--sre-text-secondary)" }}>APPLICATION</span>
          <span style={{ fontSize: 9, fontWeight: 700, color: "var(--sre-text-secondary)", textAlign: "center" }}>LEVEL</span>
          {pillars.map((p) => (
            <span key={p.key} style={{ fontSize: 9, fontWeight: 800, color: p.color, textAlign: "center" }}>{p.label}</span>
          ))}
          <span style={{ fontSize: 9, fontWeight: 700, color: "var(--sre-text-secondary)", textAlign: "right" }}>OVERALL</span>
        </div>

        {/* Rows */}
        <div style={{ maxHeight: 750, overflowY: "auto" }}>
          {scores.map((app, i) => {
            const gc = getGradeColor(app.pct);
            const ml = getMaturityLevel(app.pct, model, custom);
            const isTop3 = i < 3;

            return (
              <div key={app.appId} style={{
                display: "grid",
                gridTemplateColumns: gridColumns,
                padding: "10px 20px",
                gap: 6,
                alignItems: "center",
                borderBottom: "1px solid var(--sre-border)",
                background: isTop3 ? `${gc}08` : i % 2 === 0 ? "transparent" : "var(--sre-table-stripe)",
              }}>
                {/* Rank */}
                <span style={{ fontSize: isTop3 ? 18 : 13, fontWeight: 800, color: isTop3 ? gc : "var(--sre-text-secondary)" }}>
                  {getRankDisplay(i)}
                </span>

                {/* App info — 4 lines: name, appId, tier, owner */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 800, color: "#1414D3", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {app.name || app.appId.toUpperCase()}
                  </div>
                  <div style={{ fontSize: 10, color: "var(--sre-text-secondary)", lineHeight: 1.4, marginTop: 1 }}>
                    <span style={{ fontWeight: 700 }}>{app.appId.toUpperCase()}</span>
                    {app.tier ? <span> &middot; {tierInfo(app.tier).label}</span> : ""}
                    {app.owner ? <span> &middot; {app.owner}</span> : ""}
                  </div>
                </div>

                {/* Level badge */}
                <div style={{ textAlign: "center" }}>
                  <div style={{
                    display: "inline-flex", flexDirection: "column", alignItems: "center",
                    padding: "4px 8px", borderRadius: 8,
                    background: `${ml.color}10`, border: `1px solid ${ml.color}25`,
                  }}>
                    <span style={{ fontSize: 16, fontWeight: 900, color: ml.color, lineHeight: 1 }}>{ml.level}</span>
                    <span style={{ fontSize: 7, fontWeight: 700, color: ml.color, opacity: 0.7, letterSpacing: 0.3, marginTop: 1 }}>{ml.label.toUpperCase()}</span>
                  </div>
                </div>

                {/* Pillar mini rings */}
                {pillars.map((p, pi) => (
                  <MiniRing key={p.key} score={app.levelScores[pi] ?? 0} max={p.max} color={p.color} />
                ))}

                {/* Overall */}
                <div style={{ textAlign: "right" }}>
                  <span style={{ fontSize: 20, fontWeight: 900, color: gc }}>{app.pct}%</span>
                  <div className="sre-overall-bar" style={{ width: "100%", height: 4, borderRadius: 2, background: "var(--sre-card-bg, rgba(0,0,0,0.06))", marginTop: 4, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${app.pct}%`, borderRadius: 2, background: gc, transition: "width 0.8s" }} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Flex>
  );
};
