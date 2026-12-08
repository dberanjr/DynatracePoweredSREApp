import React, { useMemo, useState } from "react";
import { functions } from "@dynatrace-sdk/app-utils";
import { useDemoMode } from "../demo/demoMode";
import { useMaturityModel } from "../hooks/useMaturityModel";
import {
  DEFAULT_MODEL,
  LEVEL_COLORS,
  MAX_LEVELS,
  MODEL_PLACEHOLDER,
  SIGNALS,
  defaultModelRows,
  draftErrors,
  draftFromModel,
  draftToRows,
  type DraftLevel,
  type MaturitySignal,
  type ModelDraft,
} from "../queries/maturityQueries";
import { buttonStyle, cardStyle, inputStyle, muted } from "./settingsStyles";

// Settings > Maturity model: the customer names their maturity levels and decides which signal counts toward which level.
// What is saved is the maturity_model lookup table (one row per scored signal); see parseModelRows in maturityQueries.ts.
// A signal with no level is not scored. With no custom table the built-in five levels apply.

type Draft = ModelDraft;
type Row = Record<string, string>;

const signalNote = (s: MaturitySignal): string | null => {
  if (s.pass.kind === "client") return "The app adds this point itself (it reads runbooks from Documents).";
  if (s.pass.kind === "fixed") return s.pass.value === 1 ? "Always scores 1 today." : "No data exists for this yet, so it always scores 0. It stays visible as a gap.";
  return null;
};

const Editor = ({ current }: { current: ReturnType<typeof useMaturityModel> }) => {
  const initial = useMemo(() => draftFromModel(current.model), [current.model]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [counter, setCounter] = useState(1);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [noPermission, setNoPermission] = useState(false);
  const demo = useDemoMode();

  const errors = draftErrors(draft);
  const rows = draftToRows(draft);
  const dirty = JSON.stringify(rows) !== JSON.stringify(defaultModelRows(current.model));
  const saveDisabled = errors.length > 0 || !dirty || saving || noPermission;
  const defaultLevelName = (id: string) => DEFAULT_MODEL.levels.find((l) => l.id === id)?.name ?? id;

  const patchLevel = (i: number, patch: Partial<DraftLevel>) =>
    setDraft((d) => ({ ...d, levels: d.levels.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
  const moveLevel = (i: number, by: -1 | 1) =>
    setDraft((d) => {
      const levels = [...d.levels];
      const j = i + by;
      if (j < 0 || j >= levels.length) return d;
      [levels[i], levels[j]] = [levels[j], levels[i]];
      return { ...d, levels };
    });
  const removeLevel = (i: number) =>
    setDraft((d) => {
      const key = d.levels[i].key;
      const assign = Object.fromEntries(Object.entries(d.assign).map(([s, k]) => [s, k === key ? "" : k]));
      return { ...d, levels: d.levels.filter((_, j) => j !== i), assign };
    });
  const addLevel = () => {
    setDraft((d) => ({ ...d, levels: [...d.levels, { key: `new${counter}`, name: "", color: LEVEL_COLORS[d.levels.length % LEVEL_COLORS.length] }] }));
    setCounter((c) => c + 1);
  };

  const save = async (toSave: Row[], reload = true) => {
    if (saving) return;
    if (demo) {
      setSaveError("Saving is disabled in demo mode. Turn Demo off to save to your tenant.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const res = await functions.call("saveLookup", { data: { table: "maturity_model", rows: toSave } });
      await res.json();
      if (reload) window.location.reload();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/permission|storage:files:write|403|401/i.test(msg)) setNoPermission(true);
      setSaveError(msg);
      setSaving(false);
    }
  };
  const resetToBuiltIn = () => {
    if (!window.confirm("Go back to the built-in maturity model? Your level names and signal assignments will be replaced (the previous table is kept as a backup).")) return;
    void save([{ signal_id: MODEL_PLACEHOLDER, level_order: "0", level_name: MODEL_PLACEHOLDER, level_color: "", weight: "" }]);
  };

  const levelStats = draft.levels.map((lv) => {
    const mine = SIGNALS.filter((s) => draft.assign[s.id] === lv.key);
    return { count: mine.length, max: mine.reduce((sum, s) => sum + (draft.weight[s.id] ?? 1), 0) };
  });
  const scored = Object.values(draft.assign).filter(Boolean).length;

  return (
    <div style={{ maxWidth: 920, padding: 24 }}>
      <h2 style={{ margin: "0 0 4px" }}>Maturity model</h2>
      <p style={{ marginTop: 0, color: muted }}>
        Name your own maturity levels and decide which signals count toward each one. A signal can be in one level, or left out of the score. Saved to{" "}
        <code>/lookups/dtsrepoweredapp/maturity_model</code>, so every user sees the same model.
      </p>

      <div role="status" style={{ ...cardStyle, borderColor: "#B7791F", background: "rgba(183,121,31,0.10)" }}>
        <strong>Where this applies today:</strong> the maturity leaderboard. The scorecards, the trend chart, the Definitions tab and the daily snapshot still use the
        built-in five levels until they are updated, so history recorded by the snapshot does not follow a custom model yet.
      </div>
      {current.errors.length > 0 && (
        <div role="alert" style={{ ...cardStyle, borderColor: "#C4233B", background: "rgba(196,35,59,0.10)" }}>
          <strong>The saved maturity model has a mistake, so the built-in model is in use:</strong> {current.errors.slice(0, 5).join("; ")}
        </div>
      )}
      {noPermission && (
        <div role="alert" style={{ ...cardStyle, borderColor: "#C4233B", background: "rgba(196,35,59,0.10)" }}>
          <strong>You can view this model but not change it.</strong> Saving needs permission to write lookup tables (<code>storage:files:write</code>).
        </div>
      )}

      <p style={{ color: muted, margin: "0 0 8px" }}>
        In use: <strong>{current.custom ? `your model (${current.model.levels.length} levels, ${current.model.assignments.length} signals)` : "the built-in model (5 levels, 30 signals)"}</strong>.
      </p>

      <h3 style={{ margin: "20px 0 8px" }}>Levels</h3>
      <div style={cardStyle}>
        {draft.levels.map((lv, i) => (
          <div key={lv.key} style={{ display: "grid", gridTemplateColumns: "28px 44px 1fr 150px auto", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontWeight: 800, color: muted }}>{i + 1}</span>
            <input type="color" aria-label={`Colour of level ${i + 1}`} value={/^#[0-9a-fA-F]{6}$/.test(lv.color) ? lv.color : "#888888"} onChange={(e) => patchLevel(i, { color: e.target.value })} style={{ width: 40, height: 30, padding: 0, border: "none", background: "transparent" }} />
            <input aria-label={`Name of level ${i + 1}`} style={{ ...inputStyle, fontFamily: "inherit" }} value={lv.name} placeholder="Level name" onChange={(e) => patchLevel(i, { name: e.target.value })} maxLength={60} />
            <span style={{ fontSize: 12, color: muted }}>{levelStats[i].count} signals · max {levelStats[i].max} points</span>
            <span style={{ display: "flex", gap: 4 }}>
              <button type="button" aria-label={`Move level ${i + 1} up`} disabled={i === 0} onClick={() => moveLevel(i, -1)} style={buttonStyle(false, i === 0)}>↑</button>
              <button type="button" aria-label={`Move level ${i + 1} down`} disabled={i === draft.levels.length - 1} onClick={() => moveLevel(i, 1)} style={buttonStyle(false, i === draft.levels.length - 1)}>↓</button>
              <button type="button" aria-label={`Remove level ${i + 1}`} disabled={draft.levels.length === 1} onClick={() => removeLevel(i)} style={buttonStyle(false, draft.levels.length === 1)}>Remove</button>
            </span>
          </div>
        ))}
        <button type="button" onClick={addLevel} disabled={draft.levels.length >= MAX_LEVELS} style={buttonStyle(false, draft.levels.length >= MAX_LEVELS)}>Add level</button>
        <span style={{ fontSize: 12, marginLeft: 10, color: muted }}>Up to {MAX_LEVELS} levels. Each level is one query when the leaderboard loads.</span>
      </div>

      <h3 style={{ margin: "20px 0 8px" }}>Signals</h3>
      <div style={cardStyle}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 150px 190px 80px", gap: 8, fontSize: 11, fontWeight: 700, color: muted, paddingBottom: 6, borderBottom: "1px solid var(--sre-border, rgba(128,128,128,0.25))" }}>
          <span>SIGNAL</span><span>BUILT-IN LEVEL</span><span>YOUR LEVEL</span><span>POINTS</span>
        </div>
        {SIGNALS.map((s) => {
          const note = signalNote(s);
          const level = draft.assign[s.id];
          return (
            <div key={s.id} style={{ display: "grid", gridTemplateColumns: "1fr 150px 190px 80px", gap: 8, alignItems: "center", padding: "7px 0", borderBottom: "1px solid var(--sre-border, rgba(128,128,128,0.12))" }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{s.name}</div>
                {note && <div style={{ fontSize: 11, color: muted }}>{note}</div>}
              </div>
              <span style={{ fontSize: 12, color: muted }}>{s.defaultLevel} · {defaultLevelName(s.defaultLevel)}</span>
              <select aria-label={`Level of ${s.name}`} value={level} onChange={(e) => setDraft((d) => ({ ...d, assign: { ...d.assign, [s.id]: e.target.value } }))} style={{ ...inputStyle, fontFamily: "inherit" }}>
                <option value="">Not scored</option>
                {draft.levels.map((lv, i) => <option key={lv.key} value={lv.key}>{i + 1}. {lv.name.trim() || "(unnamed)"}</option>)}
              </select>
              <select aria-label={`Points of ${s.name}`} value={draft.weight[s.id] ?? 1} disabled={!level} onChange={(e) => setDraft((d) => ({ ...d, weight: { ...d.weight, [s.id]: Number(e.target.value) } }))} style={{ ...inputStyle, fontFamily: "inherit" }}>
                {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          );
        })}
        <div style={{ fontSize: 12, color: muted, marginTop: 8 }}>{scored} of {SIGNALS.length} signals scored.</div>
      </div>

      {errors.length > 0 && dirty && (
        <div role="alert" style={{ ...cardStyle, borderColor: "#C4233B", background: "rgba(196,35,59,0.10)" }}>
          <strong>Fix before saving:</strong>
          <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>{errors.slice(0, 8).map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      )}
      {saveError && <div role="alert" style={{ color: "#C4233B", fontSize: 13, marginBottom: 12 }}>{saveError}</div>}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" onClick={() => void save(rows)} disabled={saveDisabled} style={buttonStyle(true, saveDisabled)}>{saving ? "Saving…" : "Save maturity model"}</button>
        <button type="button" onClick={() => setDraft(initial)} disabled={!dirty || saving} style={buttonStyle(false, !dirty || saving)}>Discard changes</button>
        {current.custom && <button type="button" onClick={resetToBuiltIn} disabled={saving || noPermission} style={buttonStyle(false, saving || noPermission)}>Go back to the built-in model</button>}
      </div>
    </div>
  );
};

export const MaturityModelSettings = () => {
  const current = useMaturityModel();
  if (current.isLoading) return <div style={{ padding: 24, color: muted }}>Reading the maturity model…</div>;
  // Keyed so the editor starts again from the saved model after a save reloads it.
  return <Editor key={current.custom ? "custom" : "built-in"} current={current} />;
};
