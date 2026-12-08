import React, { useMemo, useState } from "react";
import { functions } from "@dynatrace-sdk/app-utils";
import { useDemoMode } from "../demo/demoMode";
import { useMaturityModel } from "../hooks/useMaturityModel";
import {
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
import { buttonStyle, cardStyle, muted } from "./settingsStyles";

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


// One signal as a row of a scorecard: a coloured rail, its number, its name and, underneath, its points and a keyboard-friendly "move to".
const SignalRow = ({ signal, index, color, weight, levels, currentKey, dragging, onDragStart, onDragEnd, onWeight, onMove }: {
  signal: MaturitySignal; index: number; color: string; weight: number; levels: DraftLevel[]; currentKey: string; dragging: boolean;
  onDragStart: (e: React.DragEvent) => void; onDragEnd: () => void; onWeight: (w: number) => void; onMove: (levelKey: string) => void;
}) => {
  const note = signalNote(signal);
  return (
    <div draggable onDragStart={onDragStart} onDragEnd={onDragEnd} title={`${note ? note + " " : ""}Built-in level: ${signal.defaultLevel}. Drag to another level to change it.`} style={{ display: "flex", cursor: "grab", opacity: dragging ? 0.4 : 1, borderBottom: "1px solid var(--line-soft, rgba(128,128,128,0.12))", background: "var(--card, transparent)" }}>
      <div style={{ width: 4, flexShrink: 0, background: color }} />
      <div style={{ flex: 1, minWidth: 0, padding: "7px 10px" }}>
        <div style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
          {index > 0 && <span style={{ fontSize: 12, fontWeight: 900, color, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>{index}.</span>}
          <span style={{ fontSize: 12.5, fontWeight: 600, lineHeight: 1.3 }}>{signal.name}</span>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4 }}>
          <select aria-label={`Points of ${signal.name}`} value={weight} onChange={(e) => onWeight(Number(e.target.value))} style={{ fontSize: 10.5, padding: "1px 2px", borderRadius: 4, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit" }}>
            {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} {n === 1 ? "pt" : "pts"}</option>)}
          </select>
          <select aria-label={`Move ${signal.name} to`} value="" onChange={(e) => { if (e.target.value !== "") onMove(e.target.value === "none" ? "" : e.target.value); }} style={{ fontSize: 10.5, padding: "1px 2px", borderRadius: 4, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit" }}>
            <option value="">Move to…</option>
            {levels.filter((l) => l.key !== currentKey).map((l) => <option key={l.key} value={l.key}>{l.name.trim() || "(unnamed level)"}</option>)}
            {currentKey !== "" && <option value="none">Not scored</option>}
          </select>
          {note && <span style={{ fontSize: 10, color: muted, fontStyle: "italic", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{signal.pass.kind === "client" ? "added by the app" : signal.pass.kind === "fixed" && signal.pass.value === 0 ? "no data yet, always 0" : "always 1"}</span>}
        </div>
      </div>
    </div>
  );
};

const Editor = ({ current }: { current: ReturnType<typeof useMaturityModel> }) => {
  const initial = useMemo(() => draftFromModel(current.model), [current.model]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [counter, setCounter] = useState(1);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [noPermission, setNoPermission] = useState(false);
  const demo = useDemoMode();
  // Drag and drop: the signal being dragged, and the card it is over ("" is the Not scored tray).
  const [dragId, setDragId] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);

  const errors = draftErrors(draft);
  const rows = draftToRows(draft);
  const dirty = JSON.stringify(rows) !== JSON.stringify(defaultModelRows(current.model));
  const saveDisabled = errors.length > 0 || !dirty || saving || noPermission;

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
  const moveSignal = (signalId: string, levelKey: string) => setDraft((d) => ({ ...d, assign: { ...d.assign, [signalId]: levelKey } }));
  const dropOn = (levelKey: string) => (e: React.DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain") || dragId;
    if (id && SIGNALS.some((x) => x.id === id)) moveSignal(id, levelKey);
    setDragId(null);
    setOverKey(null);
  };
  const dropTarget = (levelKey: string) => ({
    onDragOver: (e: React.DragEvent) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (overKey !== levelKey) setOverKey(levelKey); },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOverKey(null); },
    onDrop: dropOn(levelKey),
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
  const unscoredSignals = SIGNALS.filter((s) => !draft.assign[s.id]);

  return (
    <div style={{ maxWidth: 1400, padding: 24 }}>
      <h2 style={{ margin: "0 0 4px" }}>Maturity model</h2>
      <p style={{ marginTop: 0, color: muted }}>
        Name your own maturity levels and decide which signals count toward each one. A signal can be in one level, or left out of the score. Saved to{" "}
        <code>/lookups/dtsrepoweredapp/maturity_model</code>, so every user sees the same model.
      </p>

      <div role="status" style={{ ...cardStyle, borderColor: "#B7791F", background: "rgba(183,121,31,0.10)" }}>
        <strong>Where this applies:</strong> the maturity leaderboard, the scorecards (and their definitions), the landing page and the daily snapshot. The pages
        titled for a built-in level (AI Ops, Proactive, Golden Signals) and the Readiness page are not driven by the model.{" "}
        <strong>Changing the model changes the scale of the scores:</strong> snapshot history recorded before the change is on the old levels (each point on the trend
        chart keeps its own).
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

      <p style={{ color: muted, margin: "16px 0 8px", fontSize: 13 }}>
        This is how your scorecards will be laid out. <strong>Drag a signal onto the level it belongs to</strong>, or onto Not scored to leave it out of the score.
        Rename, recolour and reorder the levels in their headers.
      </p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "stretch" }}>
        {draft.levels.map((lv, i) => {
          const mine = SIGNALS.filter((s) => draft.assign[s.id] === lv.key);
          const over = overKey === lv.key && dragId !== null;
          return (
            <div key={lv.key} {...dropTarget(lv.key)} style={{ flex: "1 1 250px", minWidth: 250, maxWidth: 360, display: "flex", flexDirection: "column", borderRadius: 12, overflow: "hidden", background: "var(--card, #fff)", border: over ? `2px solid ${lv.color}` : "1px solid var(--line, rgba(128,128,128,0.3))", boxShadow: over ? `0 0 0 3px ${lv.color}33` : "none", transition: "box-shadow 0.12s" }}>
              <div style={{ height: 3, background: lv.color, flexShrink: 0 }} />
              <div style={{ padding: "11px 12px 8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 17, fontWeight: 900, color: lv.color, fontVariantNumeric: "tabular-nums" }}>L{i + 1}</span>
                  <input aria-label={`Name of level ${i + 1}`} value={lv.name} placeholder="Level name" maxLength={60} onChange={(e) => patchLevel(i, { name: e.target.value })} style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 600, padding: "3px 6px", borderRadius: 5, border: "1px solid transparent", background: "transparent", color: "inherit", fontFamily: "inherit" }} onFocus={(e) => { e.currentTarget.style.border = "1px solid rgba(128,128,128,0.5)"; }} onBlur={(e) => { e.currentTarget.style.border = "1px solid transparent"; }} />
                  <input type="color" aria-label={`Colour of level ${i + 1}`} value={/^#[0-9a-fA-F]{6}$/.test(lv.color) ? lv.color : "#888888"} onChange={(e) => patchLevel(i, { color: e.target.value })} style={{ width: 24, height: 24, padding: 0, border: "none", background: "transparent", cursor: "pointer" }} />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
                  <div style={{ flex: 1, height: 5, borderRadius: 3, background: "var(--panel, #F7F8FA)", overflow: "hidden" }}>
                    <div style={{ height: "100%", width: mine.length ? "100%" : "0%", background: lv.color, opacity: 0.35 }} />
                  </div>
                  <span style={{ fontSize: 12, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{levelStats[i].max} pts</span>
                  <span style={{ fontSize: 11, color: muted }}>{levelStats[i].count} signals</span>
                </div>
                <div style={{ display: "flex", gap: 4, marginTop: 6 }}>
                  <button type="button" aria-label={`Move level ${i + 1} left`} disabled={i === 0} onClick={() => moveLevel(i, -1)} style={{ ...buttonStyle(false, i === 0), padding: "2px 8px", fontSize: 11 }}>◀</button>
                  <button type="button" aria-label={`Move level ${i + 1} right`} disabled={i === draft.levels.length - 1} onClick={() => moveLevel(i, 1)} style={{ ...buttonStyle(false, i === draft.levels.length - 1), padding: "2px 8px", fontSize: 11 }}>▶</button>
                  <button type="button" aria-label={`Remove level ${i + 1}`} disabled={draft.levels.length === 1} onClick={() => removeLevel(i)} style={{ ...buttonStyle(false, draft.levels.length === 1), padding: "2px 8px", fontSize: 11, marginLeft: "auto" }}>Remove</button>
                </div>
              </div>
              <div style={{ flex: 1, minHeight: 56, borderTop: "1px solid var(--line-soft, rgba(128,128,128,0.15))" }}>
                {mine.length === 0 && <div style={{ padding: 16, fontSize: 12, color: muted, textAlign: "center" }}>Drop signals here</div>}
                {mine.map((sg, n) => (
                  <SignalRow key={sg.id} signal={sg} index={n + 1} color={lv.color} weight={draft.weight[sg.id] ?? 1} levels={draft.levels} currentKey={lv.key}
                    dragging={dragId === sg.id}
                    onDragStart={(e) => { e.dataTransfer.setData("text/plain", sg.id); e.dataTransfer.effectAllowed = "move"; setDragId(sg.id); }}
                    onDragEnd={() => { setDragId(null); setOverKey(null); }}
                    onWeight={(w) => setDraft((d) => ({ ...d, weight: { ...d.weight, [sg.id]: w } }))}
                    onMove={(key) => moveSignal(sg.id, key)} />
                ))}
              </div>
            </div>
          );
        })}
        {draft.levels.length < MAX_LEVELS && (
          <button type="button" onClick={addLevel} style={{ flex: "0 0 120px", minHeight: 120, borderRadius: 12, border: "2px dashed rgba(128,128,128,0.4)", background: "transparent", color: muted, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>
            + Add level<div style={{ fontSize: 10, fontWeight: 400, marginTop: 4 }}>up to {MAX_LEVELS}</div>
          </button>
        )}
      </div>

      <div {...dropTarget("")} style={{ marginTop: 16, borderRadius: 12, padding: 12, border: overKey === "" && dragId !== null ? "2px dashed #1414D3" : "2px dashed rgba(128,128,128,0.35)", background: overKey === "" && dragId !== null ? "rgba(20,20,211,0.05)" : "transparent" }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 2 }}>Not scored ({unscoredSignals.length})</div>
        <div style={{ fontSize: 11, color: muted, marginBottom: 8 }}>Signals here are not part of any level and do not count toward the score.</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))", gap: 8 }}>
          {unscoredSignals.length === 0 && <span style={{ fontSize: 12, color: muted }}>Every signal is scored. Drag one here to leave it out.</span>}
          {unscoredSignals.map((sg) => (
            <div key={sg.id} style={{ border: "1px solid var(--line, rgba(128,128,128,0.3))", borderRadius: 8, overflow: "hidden", background: "var(--card, #fff)" }}>
              <SignalRow signal={sg} index={0} color="#8A8F99" weight={draft.weight[sg.id] ?? 1} levels={draft.levels} currentKey="" dragging={dragId === sg.id}
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", sg.id); e.dataTransfer.effectAllowed = "move"; setDragId(sg.id); }}
                onDragEnd={() => { setDragId(null); setOverKey(null); }}
                onWeight={(w) => setDraft((d) => ({ ...d, weight: { ...d.weight, [sg.id]: w } }))}
                onMove={(key) => moveSignal(sg.id, key)} />
            </div>
          ))}
        </div>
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
