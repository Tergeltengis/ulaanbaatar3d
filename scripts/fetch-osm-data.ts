// Exports Ulaanbaatar's named buildings and named places (shops, offices, …) from
// OpenStreetMap into static GeoJSON, so the page needs no live Overpass calls.
//
//   node scripts/fetch-osm-data.ts      (Node 23.6+ runs TypeScript directly)
//
// Data © OpenStreetMap contributors, ODbL. Re-run to refresh.

import { mkdir, writeFile } from 'node:fs/promises';

const BBOX = '47.82,106.70,48.02,107.15'; // south,west,north,east
const OVERPASS_URLS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

type LonLat = [number, number];
type Ring = LonLat[];
interface OsmPoint { lat: number; lon: number }
interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  tags?: Record<string, string>;
  lat?: number; lon?: number;
  center?: OsmPoint;
  geometry?: OsmPoint[];
  members?: { type: string; role: string; geometry?: OsmPoint[] }[];
}

const BUILDING_KEYS = [
  'name', 'name:en', 'name:mn', 'building', 'building:levels', 'height', 'start_date',
  'addr:street', 'addr:housenumber', 'amenity', 'shop', 'office', 'tourism', 'website',
];
const POI_KEYS = ['name', 'name:en', 'amenity', 'shop', 'office', 'tourism', 'leisure', 'healthcare',
  'addr:street', 'addr:housenumber', 'level', 'website', 'opening_hours', 'cuisine'];

async function overpass(query: string): Promise<OsmElement[]> {
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'ub3d-data-export' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { elements?: OsmElement[] };
      if (!Array.isArray(json.elements)) throw new Error('no elements');
      console.log(`  ${url}: ${json.elements.length} elements`);
      return json.elements;
    } catch (err) {
      console.warn(`  ${url} failed: ${(err as Error).message}`);
    }
  }
  throw new Error('All Overpass servers failed');
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const pick = (tags: Record<string, string> = {}, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => tags[k]).map((k) => [k, tags[k]]));
const samePt = (a: LonLat, b: LonLat) => a[0] === b[0] && a[1] === b[1];
const toLine = (pts: OsmPoint[]): Ring => pts.map((p) => [round(p.lon), round(p.lat)]);
const close = (r: Ring): Ring => (samePt(r[0], r[r.length - 1]) ? r : [...r, r[0]]);

/** Multipolygon rings may be split across several ways: join them end to end. */
function joinRings(lines: Ring[]): Ring[] {
  const rings: Ring[] = [];
  const open = lines.filter((l) => l.length > 1);
  while (open.length) {
    let ring = open.shift()!;
    let grew = true;
    while (!samePt(ring[0], ring[ring.length - 1]) && grew) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const l = open[i], end = ring[ring.length - 1];
        if (samePt(end, l[0])) ring = ring.concat(l.slice(1));
        else if (samePt(end, l[l.length - 1])) ring = ring.concat(l.slice(0, -1).reverse());
        else continue;
        open.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring.length > 3) rings.push(close(ring));
  }
  return rings;
}

function pointInRing([x, y]: LonLat, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A point inside the ring for the label: centroid if inside, else the best of a few scan points. */
function labelPoint(ring: Ring): LonLat {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    a += f; cx += (ring[j][0] + ring[i][0]) * f; cy += (ring[j][1] + ring[i][1]) * f;
  }
  const c: LonLat = a ? [cx / (3 * a), cy / (3 * a)] : ring[0];
  if (pointInRing(c, ring)) return [round(c[0]), round(c[1])];
  // Concave shape: scan a horizontal line through the centroid and take the middle of the first span
  const xs: number[] = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > c[1]) !== (yj > c[1])) xs.push(xi + ((c[1] - yi) * (xj - xi)) / (yj - yi));
  }
  xs.sort((p, q) => p - q);
  return xs.length >= 2 ? [round((xs[0] + xs[1]) / 2), round(c[1])] : ring[0];
}

function buildingFeature(el: OsmElement) {
  let outers: Ring[] = [], inners: Ring[] = [];
  if (el.type === 'way' && el.geometry) outers = joinRings([toLine(el.geometry)]);
  if (el.type === 'relation' && el.members) {
    const lines = (role: string) => el.members!
      .filter((m) => m.type === 'way' && m.geometry && (m.role || 'outer') === role)
      .map((m) => toLine(m.geometry!));
    outers = joinRings(lines('outer'));
    inners = joinRings(lines('inner'));
  }
  if (!outers.length) return null;

  const polys: Ring[][] = outers.map((o) => [o]);
  for (const h of inners) polys.find((p) => pointInRing(h[0], p[0]))?.push(h);
  const geometry = polys.length === 1
    ? { type: 'Polygon', coordinates: polys[0] }
    : { type: 'MultiPolygon', coordinates: polys };

  return {
    type: 'Feature',
    id: `${el.type}/${el.id}`,
    geometry,
    properties: { osm: `${el.type}/${el.id}`, label: labelPoint(outers[0]), ...pick(el.tags, BUILDING_KEYS) },
  };
}

function poiFeature(el: OsmElement) {
  const p = el.type === 'node' ? { lat: el.lat!, lon: el.lon! } : el.center;
  if (!p) return null;
  return {
    type: 'Feature',
    id: `${el.type}/${el.id}`,
    geometry: { type: 'Point', coordinates: [round(p.lon), round(p.lat)] },
    properties: { osm: `${el.type}/${el.id}`, ...pick(el.tags, POI_KEYS) },
  };
}

async function main() {
  console.log('Named buildings…');
  const buildings = await overpass(`[out:json][timeout:170][bbox:${BBOX}];
    (way["building"]["name"]; relation["building"]["name"];); out geom;`);

  console.log('Named places…');
  const pois = await overpass(`[out:json][timeout:170][bbox:${BBOX}];
    (nwr["name"]["amenity"]; nwr["name"]["shop"]; nwr["name"]["office"];
     nwr["name"]["tourism"]; nwr["name"]["leisure"]; nwr["name"]["healthcare"];); out tags center;`);

  const fc = (features: unknown[]) => ({
    type: 'FeatureCollection',
    attribution: '© OpenStreetMap contributors, ODbL',
    generated: new Date().toISOString(),
    features,
  });
  const bFeatures = buildings.map(buildingFeature).filter(Boolean);
  const pFeatures = pois.map(poiFeature).filter(Boolean);

  await mkdir('data', { recursive: true });
  await writeFile('data/buildings.geojson', JSON.stringify(fc(bFeatures)));
  await writeFile('data/pois.geojson', JSON.stringify(fc(pFeatures)));
  console.log(`Wrote ${bFeatures.length} buildings, ${pFeatures.length} places to data/`);
}

main().catch((err) => { console.error(err); process.exit(1); });
