"use client";

import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { useSiteFetch } from "@/components/site/SiteContext";

type Point = [number, number];
type Pins = [Point | null, Point | null];

function insideOutline([x, y]: Point, outline: Point[]) {
  return outline.reduce((inside, [left, top], index) => {
    const [right, bottom] = outline[(index + 1) % outline.length];
    const crosses = (top > y) !== (bottom > y) && x < (right - left) * (y - top) / (bottom - top) + left;
    return crosses ? !inside : inside;
  }, false);
}

function PlacementMap({ outline, pin, label, onMove }: {
  outline: Point[];
  pin: Point | null;
  label: string;
  onMove: (point: Point) => void;
}) {
  const width = Math.max(...outline.map(([x]) => x));
  const height = Math.max(...outline.map(([, y]) => y));
  const markerRadius = Math.max(width, height) / 45;
  function place(event: PointerEvent<SVGSVGElement>) {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    onMove([point.x, point.y]);
  }
  function moveWithKeys(event: KeyboardEvent<SVGSVGElement>) {
    const directions: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const delta = directions[event.key];
    if (!delta && event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    const start = pin ?? outline.find(([x, y]) => insideOutline([x, y], outline)) ?? [width / 2, height / 2];
    if (delta) onMove([start[0] + delta[0], start[1] + delta[1]]);
    else if (insideOutline(start, outline)) onMove(start);
    else {
      for (let row = 1; row < 10; row++) {
        for (let column = 1; column < 10; column++) {
          const point: Point = [width * column / 10, height * row / 10];
          if (insideOutline(point, outline)) { onMove(point); return; }
        }
      }
    }
  }

  return (
    <div>
      <p className="mb-1 text-sm font-semibold text-navy">{label}</p>
      <svg
        className="h-44 w-full cursor-crosshair touch-none rounded-lg bg-sky-50 focus-visible:outline-electric"
        viewBox={`-3 -3 ${width + 6} ${height + 6}`}
        tabIndex={0}
        role="group"
        aria-label={`${label}. Press Enter to place the marker or arrow keys to move it one foot.`}
        onKeyDown={moveWithKeys}
        onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); place(event); }}
        onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) place(event); }}
      >
        <polygon points={outline.map((point) => point.join(",")).join(" ")} fill="white" stroke="#64799d" strokeWidth=".6" />
        {pin && <circle cx={pin[0]} cy={pin[1]} r={markerRadius} fill="#185ce0" />}
      </svg>
    </div>
  );
}

export default function DedicatedCircuitFootprint({ sourceLabel, destinationLabel, onUseDistance }: {
  sourceLabel: string;
  destinationLabel: string;
  onUseDistance: (feet: number) => void;
}) {
  const siteFetch = useSiteFetch();
  const [address, setAddress] = useState("");
  const [outline, setOutline] = useState<Point[] | null>(null);
  const [pins, setPins] = useState<Pins>([null, null]);
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState<"idle" | "loading" | "unavailable">("idle");
  const [first, second] = pins;
  const feet = first && second ? Math.max(1, Math.ceil(Math.abs(first[0] - second[0]) + Math.abs(first[1] - second[1]))) : null;

  async function lookup() {
    setConfirmed(false);
    setPins([null, null]);
    setOutline(null);
    setStatus("loading");
    try {
      const response = await siteFetch("/api/dedicated-circuit-footprint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: address.trim() }),
      });
      const data = response.ok ? await response.json() : null;
      if (data?.outline) {
        setOutline(data.outline);
        setStatus("idle");
        return;
      }
    } catch {
      // The manual measurement fields are always available.
    }
    setStatus("unavailable");
  }

  return (
    <details className="mt-5 rounded-xl border border-cardline p-4">
      <summary className="cursor-pointer text-sm font-bold text-navy">Estimate distance using your home’s outline</summary>
      <p className="mt-2 text-sm text-slate">Enter a Monmouth County address to look up the building outline in public GIS records.</p>
      <label className="mt-3 block text-sm font-semibold text-navy">
        Street address, town, and state
        <input
          type="text" maxLength={160} autoComplete="street-address" value={address} disabled={status === "loading"}
          onChange={(event) => { setAddress(event.target.value); setOutline(null); setStatus("idle"); }}
          placeholder="Street address, Town, NJ"
          className="mt-1 block w-full rounded-lg border border-cardline px-3 py-2 font-normal"
        />
      </label>
      <button type="button" disabled={!address.trim() || status === "loading"} onClick={lookup} className="mt-2 text-sm font-semibold text-electric disabled:opacity-50">
        {status === "loading" ? "Looking up the outline…" : "Find my home’s outline"}
      </button>
      {status === "unavailable" && <p role="status" className="mt-2 text-sm text-slate">We couldn’t confirm the outline. Use feet or steps below to continue.</p>}
      {outline && (
        <>
          <p className="my-2 text-sm text-slate">Both views have north at the top. Tap or drag to place each marker.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {[sourceLabel, destinationLabel].map((label, index) => (
              <PlacementMap key={label} outline={outline} pin={pins[index]} label={label} onMove={(point) => {
                if (insideOutline(point, outline)) setPins(([panel, outlet]) => index === 0 ? [point, outlet] : [panel, point]);
              }} />
            ))}
          </div>
          <label className="my-3 flex items-center gap-2 text-sm text-navy">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            This outline matches my home.
          </label>
          {confirmed && feet !== null ? (
            <button type="button" onClick={() => onUseDistance(feet)} className="text-sm font-semibold text-electric">
              Use about {feet} ft of horizontal distance
            </button>
          ) : null}
        </>
      )}
    </details>
  );
}
