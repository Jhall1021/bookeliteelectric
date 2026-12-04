"use client";

import { useState } from "react";
import { TILE_OUTLET_TASKS, tileOutletLaborHours } from "@/lib/electrical/tileOutletLabor";

type Decision = { operationKey: string; hoursPerUnit: number };

export default function TileOutletLaborSetup({ decisions }: { decisions: Decision[] }) {
  const [minutes, setMinutes] = useState(() => {
    const hoursByKey = new Map(decisions.map(({ operationKey, hoursPerUnit }) => [operationKey, hoursPerUnit]));
    return Object.fromEntries(TILE_OUTLET_TASKS.map(({ key, minutes }) => [
      key, String(Math.round((hoursByKey.get(key) ?? minutes / 60) * 600) / 10),
    ]));
  });
  const [configured, setConfigured] = useState(Boolean(tileOutletLaborHours(1, decisions)));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const rows = TILE_OUTLET_TASKS.map(({ key }) => ({ operationKey: key, hoursPerUnit: minutes[key].trim() ? Number(minutes[key]) / 60 : NaN }));
  const valid = Boolean(tileOutletLaborHours(1, rows));

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const response = await fetch("/api/portal/labor-calibration", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "operation-decisions", decisions: rows.map((row) => ({
          ...row, source: "DIRECT", basis: { method: "DIRECT_ENTRY", scenarioKeys: [] },
        })) }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error ?? "Could not save tile labor.");
      }
      setConfigured(true);
      setMessage("Tile labor saved.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save tile labor.");
    } finally { setSaving(false); }
  }

  return <section className="mt-5 rounded-card border border-cardline bg-white p-5 shadow-card">
    <h2 className="font-display text-lg font-bold text-navy">Outlet and jack openings in tile</h2>
    <p className="mt-1 text-sm text-slate">Setup and cleanup apply once per wiring route. Cutting time applies to every tile opening.</p>
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      {TILE_OUTLET_TASKS.map((task) => <label key={task.key} className="rounded-xl border border-cardline p-3 text-sm font-semibold text-navy">
        {task.name}
        <span className="mt-2 flex items-center gap-2">
          <input type="number" step="0.1" min="0" value={minutes[task.key]} onChange={(event) => {
            setMinutes((current) => ({ ...current, [task.key]: event.target.value })); setMessage("");
          }} disabled={saving} className="w-24 rounded-lg border border-cardline px-2 py-1.5" />
          <span className="text-xs font-normal text-slate">minutes per {task.per}</span>
        </span>
      </label>)}
    </div>
    {!valid && <p className="mt-2 text-xs text-red-700">Enter nonnegative times and make the upper cleanup time at least as long as the lower time.</p>}
    <button type="button" disabled={!valid || saving} onClick={() => { void save(); }} className="mt-4 rounded-pill bg-electric px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
      {saving ? "Saving…" : configured ? "Save tile labor" : "Approve tile labor for estimates"}
    </button>
    {message && <p role="status" className="mt-2 text-sm text-slate">{message}</p>}
  </section>;
}
