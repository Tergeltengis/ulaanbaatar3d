// Shared: look up the OpenStreetMap building at a lat/lon via the public Overpass API
// and render its tags. OSM tag values are untrusted, so everything goes through textContent.

// Public instances are often overloaded or broken (timeouts, 502, HTML error pages
// with status 200), so query them all in parallel and take the first valid JSON.
const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

async function overpassQuery(q) {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 30000);
  try {
    return await Promise.any(OVERPASS_URLS.map(async (url) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Overpass ${res.status}`);
      const json = await res.json(); // throws on HTML error pages
      if (!Array.isArray(json.elements)) throw new Error('Bad Overpass response');
      return json;
    }));
  } catch {
    throw new Error('all Overpass servers failed or timed out');
  } finally {
    clearTimeout(timeout);
    ctrl.abort(); // cancel the slower requests
  }
}


const buildingCache = new Map();

/**
 * Returns the OSM building whose footprint contains the point (smallest one if nested);
 * if none contains it, the one with the nearest centre within ~25 m. Or null.
 * Result: { id, type, tags, contains, distance, geometry } (geometry = GeoJSON footprint).
 */
async function fetchBuildingInfo(lat, lon) {
  const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (buildingCache.has(cacheKey)) return buildingCache.get(cacheKey);

  const q = `[out:json][timeout:15];
    (way(around:25,${lat},${lon})["building"];
     relation(around:25,${lat},${lon})["building"];);
    out geom;`; // not "out tags geom": that drops relation members (multipolygon shapes)
  const json = await overpassQuery(q);

  let inside = null, nearest = null;
  for (const el of json.elements || []) {
    const { outers, inners } = buildingRings(el);
    if (!outers.length) continue;
    const base = { id: el.id, type: el.type, tags: el.tags || {}, geometry: ringsToGeoJSON(outers, inners) };

    const hit = outers.find((r) => pointInRing(lon, lat, r));
    const inHole = inners.some((r) => pointInRing(lon, lat, r));
    if (hit && !inHole) {
      const area = ringArea(hit);
      if (!inside || area < inside.area) inside = { ...base, contains: true, distance: 0, area };
      continue;
    }
    const [clon, clat] = ringCenter(outers[0]);
    const d = distanceMeters(lat, lon, clat, clon);
    if (!nearest || d < nearest.distance) nearest = { ...base, contains: false, distance: d };
  }
  const best = inside || nearest;
  buildingCache.set(cacheKey, best);
  return best;
}

// --- geometry helpers (coordinates as [lon, lat]) ---

/** Outer and inner (courtyard) rings of an Overpass way/relation returned with `out geom`. */
function buildingRings(el) {
  const toLine = (pts) => pts.map((p) => [p.lon, p.lat]);
  if (el.type === 'way' && el.geometry) return { outers: [toLine(el.geometry)], inners: [] };
  if (el.type === 'relation' && el.members) {
    const lines = (role) => el.members
      .filter((m) => m.type === 'way' && m.geometry && (m.role || 'outer') === role)
      .map((m) => toLine(m.geometry));
    return { outers: joinRings(lines('outer')), inners: joinRings(lines('inner')) };
  }
  return { outers: [], inners: [] };
}

const samePt = (a, b) => a[0] === b[0] && a[1] === b[1];

/** Multipolygon rings may be split across several ways: join them end to end. */
function joinRings(lines) {
  const rings = [];
  const open = lines.filter((l) => l.length > 1);
  while (open.length) {
    let ring = open.shift();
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
    if (ring.length > 2) rings.push(ring);
  }
  return rings;
}

function ringsToGeoJSON(outers, inners = []) {
  const close = (r) => (samePt(r[0], r[r.length - 1]) ? r : [...r, r[0]]);
  // Give each courtyard to the outer ring that contains it
  const polys = outers.map((o) => [close(o)]);
  for (const h of inners) {
    const owner = polys.find((p) => pointInRing(h[0][0], h[0][1], p[0]));
    if (owner) owner.push(close(h));
  }
  return polys.length === 1
    ? { type: 'Polygon', coordinates: polys[0] }
    : { type: 'MultiPolygon', coordinates: polys };
}

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** polygon = [outerRing, ...holes] */
function pointInPolygon(x, y, polygon) {
  return pointInRing(x, y, polygon[0]) && !polygon.slice(1).some((h) => pointInRing(x, y, h));
}

function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  return Math.abs(a / 2);
}

function ringCenter(ring) {
  let x = 0, y = 0;
  for (const [px, py] of ring) { x += px; y += py; }
  return [x / ring.length, y / ring.length];
}

function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Builds the popup content. `extra` = rows known locally (e.g. tile height). */
function renderBuildingInfo(info, extra = {}) {
  const root = document.createElement('div');
  root.className = 'binfo';
  const t = info ? info.tags : {};

  const title = document.createElement('div');
  title.className = 'binfo-title';
  title.textContent = t['name:en'] || t.name || (info ? 'Unnamed building' : 'No OSM building found here');
  root.appendChild(title);
  if (t.name && t['name:en'] && t.name !== t['name:en']) {
    const sub = document.createElement('div');
    sub.className = 'binfo-sub';
    sub.textContent = t.name;
    root.appendChild(sub);
  }

  const addr = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
  const rows = [
    ['Type', t.building && t.building !== 'yes' ? t.building : null],
    ['Use', t.amenity || t.shop || t.office || t.tourism || null],
    ['Levels', t['building:levels'] || null],
    ['Height', t.height ? `${t.height} m` : (extra.height != null ? `${extra.height} m (est.)` : null)],
    ['Address', addr || null],
    ['Built', t.start_date || null],
    ['Website', t.website || null],
  ];
  const table = document.createElement('table');
  for (const [k, v] of rows) {
    if (!v) continue;
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    tr.insertCell().textContent = v;
  }
  if (table.rows.length) root.appendChild(table);

  if (info && !info.contains) {
    const note = document.createElement('div');
    note.className = 'binfo-sub';
    note.textContent = `Nearest OSM building (${Math.round(info.distance)} m away) — may not be the one clicked`;
    root.appendChild(note);
  }

  if (info) {
    const a = document.createElement('a');
    a.href = `https://www.openstreetmap.org/${info.type}/${info.id}`;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'View / edit on OpenStreetMap ↗';
    root.appendChild(a);
  }
  return root;
}

function renderLoading() {
  const d = document.createElement('div');
  d.className = 'binfo';
  d.textContent = 'Looking up building…';
  return d;
}

function renderError(err) {
  const d = document.createElement('div');
  d.className = 'binfo';
  d.textContent = 'Lookup failed: ' + err.message;
  return d;
}

const BUILDING_INFO_CSS = `
  .binfo { font: 13px system-ui, sans-serif; min-width: 180px; max-width: 260px; }
  .binfo-title { font-weight: 600; font-size: 14px; }
  .binfo-sub { color: #718096; margin-bottom: 4px; }
  .binfo table { border-collapse: collapse; margin: 6px 0; }
  .binfo td { padding: 1px 8px 1px 0; vertical-align: top; }
  .binfo td:first-child { color: #718096; }
  .binfo a { color: #3182ce; }
`;
document.head.appendChild(Object.assign(document.createElement('style'), { textContent: BUILDING_INFO_CSS }));
