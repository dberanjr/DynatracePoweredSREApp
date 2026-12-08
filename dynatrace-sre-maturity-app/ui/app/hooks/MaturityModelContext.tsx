import React, { createContext, useContext, useMemo } from "react";
import { useMaturityModel } from "./useMaturityModel";
import { DEFAULT_MODEL, levelMax, levelSignals, signalOfCheckKey, type MaturityModel } from "../queries/maturityQueries";
import { LEVEL_META } from "../components/checkDetailConfigs";

// The maturity model the pages score and lay themselves out with, read once (the maturity_model table, else the built-in model)
// and shared. LevelInfo is what a page needs to draw a level: its title, colour and how many checks it holds.
export interface LevelInfo {
  id: string;
  /** Position in the model, from 0. */
  index: number;
  title: string;
  color: string;
  summary: string;
  outcome: string;
  checkCount: number;
  max: number;
}

export interface ModelContextValue {
  model: MaturityModel;
  custom: boolean;
  errors: string[];
  isLoading: boolean;
  levels: LevelInfo[];
  /** Information about a level; a neutral placeholder for an id the model does not have (old history, for example). */
  levelInfo: (id: string) => LevelInfo;
  /** The level that currently holds the check with this scorecard key ("4. Runbooks Linked"), if it is scored at all. */
  levelOfCheck: (key: string) => LevelInfo | undefined;
}

const UNKNOWN_COLOR = "#8A8F99";

export const buildLevelInfos = (model: MaturityModel, custom: boolean): LevelInfo[] =>
  model.levels.map((lv, index) => {
    const held = levelSignals(lv.id, model);
    const max = levelMax(lv.id, model);
    // The built-in model keeps the descriptions written for it; a customer's levels are described by what they hold.
    const legacy = !custom ? LEVEL_META[lv.id] : undefined;
    return {
      id: lv.id,
      index,
      title: legacy?.title ?? lv.name,
      color: legacy?.color ?? lv.color,
      summary: legacy?.summary ?? `Signals in this level: ${held.map((h) => h.signal.name).join(", ")}.`,
      outcome: legacy?.outcome ?? `${held.length} ${held.length === 1 ? "signal" : "signals"}, ${max} ${max === 1 ? "point" : "points"}.`,
      checkCount: held.length,
      max,
    };
  });

// The overall level an application or the enterprise is at, from its overall percentage. Built-in model: the thresholds and names the
// leaderboard has always used. A customer's model: its levels share 0-100% evenly. `big` is the longer name used in large badges.
export interface PctLevel { level: string; label: string; big: string; color: string }
const LEGACY_PCT_LEVELS = [
  { from: 0, label: "Observe", big: "Observability", color: "#3BACF0" },
  { from: 30, label: "Measured", big: "Measured", color: "#1966FF" },
  { from: 50, label: "AI-Assisted", big: "AI-Assisted", color: "#5E28E5" },
  { from: 65, label: "Proactive", big: "Proactive", color: "#8D1CDC" },
  { from: 80, label: "Autonomous", big: "Autonomous", color: "#49C2B3" },
];

export const levelForPct = (pct: number, model: MaturityModel, custom: boolean): PctLevel => {
  const n = model.levels.length;
  const legacy = !custom && n === LEGACY_PCT_LEVELS.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const from = legacy ? LEGACY_PCT_LEVELS[i].from : (i * 100) / n;
    if (pct >= from) idx = i;
  }
  const lv = model.levels[idx];
  return legacy
    ? { level: lv.id, label: LEGACY_PCT_LEVELS[idx].label, big: LEGACY_PCT_LEVELS[idx].big, color: LEGACY_PCT_LEVELS[idx].color }
    : { level: lv.id, label: lv.name, big: lv.name, color: lv.color };
};

export const makeModelContext = (model: MaturityModel, custom: boolean, errors: string[], isLoading: boolean): ModelContextValue => {
  const levels = buildLevelInfos(model, custom);
  const levelInfo = (id: string): LevelInfo =>
    levels.find((l) => l.id === id) ?? { id, index: -1, title: id, color: UNKNOWN_COLOR, summary: "", outcome: "", checkCount: 0, max: 0 };
  const levelOfCheck = (key: string): LevelInfo | undefined => {
    const signal = signalOfCheckKey(key);
    const assignment = signal ? model.assignments.find((a) => a.signal === signal.id) : undefined;
    return assignment ? levels.find((l) => l.id === assignment.level) : undefined;
  };
  return { model, custom, errors, isLoading, levels, levelInfo, levelOfCheck };
};

const BUILT_IN = makeModelContext(DEFAULT_MODEL, false, [], false);
const Ctx = createContext<ModelContextValue>(BUILT_IN);

/** Reads the maturity model once for everything below it. */
export const MaturityModelProvider = ({ children }: { children: React.ReactNode }) => {
  const { model, custom, errors, isLoading } = useMaturityModel();
  const value = useMemo(() => makeModelContext(model, custom, errors, isLoading), [model, custom, errors, isLoading]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
};

export const useModelContext = (): ModelContextValue => useContext(Ctx);
