// Public NJ address points and Monmouth County building geometry. Fixed hosts,
// no API key. A point outside a building or multiple intersecting outlines
// cannot safely identify the house.
const addressLayer = "https://services2.arcgis.com/XVOqAjTOJ5P6ngMu/ArcGIS/rest/services/AddressPoints/FeatureServer/0/query";
const buildingLayer = "https://services1.arcgis.com/PsDtSYIjNsyfjwcX/ArcGIS/rest/services/Building_Footprints/FeatureServer/0/query";

async function query<T>(endpoint: string, params: Record<string, string>): Promise<T | null> {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ ...params, f: "json" }).toString();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), cache: "no-store" });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

export async function lookupDedicatedCircuitFootprint(address: string): Promise<[number, number][] | null> {
  const [street, city, state] = address.trim().split(/\s*,\s*/);
  if (!street || !city || !/^NJ(?:\s+\d{5})?$/i.test(state ?? "")) return null;
  const match = /^(\d+[A-Z]?)\s+([A-Z0-9 .'’-]+)\s+(AVE(?:NUE)?|ST(?:REET)?|RD|ROAD|DR(?:IVE)?|CT|COURT|LN|LANE|PL(?:ACE)?|BLVD|BOULEVARD|WAY)\.?$/i.exec(street);
  if (!match) return null;
  const types: Record<string, string> = { AVE: "AVENUE", ST: "STREET", RD: "ROAD", DR: "DRIVE", CT: "COURT", LN: "LANE", PL: "PLACE", BLVD: "BOULEVARD" };
  const type = match[3].toUpperCase();
  const full = `${match[1]} ${match[2]} ${types[type] ?? type}`.toUpperCase().replaceAll("'", "''");
  const locality = city.toUpperCase().replace(/\s+TOWNSHIP$/, "").replaceAll("'", "''");
  const zip = state.trim().split(/\s+/)[1];
  const localityFilter = zip
    ? `POST_CODE = '${zip}'`
    : `UPPER(POST_COMM) IN ('${locality}', '${locality} TOWNSHIP', '${locality} TWP')`;
  const points = await query<{ features?: { geometry?: { x: number; y: number } }[] }>(addressLayer, {
    where: `UPPER(FULLADDR) = '${full}' AND (${localityFilter})`,
    outFields: "FULLADDR", returnGeometry: "true", outSR: "6527", resultRecordCount: "2",
  });
  const point = points?.features?.length === 1 ? points.features[0].geometry : null;
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const result = await query<{ features?: { geometry?: { rings?: number[][][] } }[] }>(buildingLayer, {
    where: "1=1", geometry: `${point.x},${point.y}`, geometryType: "esriGeometryPoint",
    inSR: "6527", outSR: "6527", spatialRel: "esriSpatialRelIntersects", returnGeometry: "true", resultRecordCount: "2",
  });
  const rings = result?.features?.length === 1 ? result.features[0].geometry?.rings : null;
  if (rings?.length !== 1 || rings[0].length < 4 || rings[0].length > 500) return null;
  const ring = rings[0];
  if (ring.some(point => point.length !== 2 || point.some(value => !Number.isFinite(value)))) return null;
  const left = Math.min(...ring.map(point => point[0]));
  const top = Math.max(...ring.map(point => point[1]));
  if (ring.every(([x]) => x === left) || ring.every(([, y]) => y === top)) return null;
  return ring.map(([x, y]) => [x - left, top - y]);
}
