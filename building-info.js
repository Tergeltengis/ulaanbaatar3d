// Shared: find the OpenStreetMap building at a lat/lon and render its tags.
// 1. Local data (data/*.geojson, exported by scripts/fetch-osm-data.ts): named buildings
//    and named places. Instant, no network calls.
// 2. Only for buildings not in the local data: a background Overpass lookup for address/levels.
// OSM tag values are untrusted, so everything goes through textContent.

// --- local data ---

let localDataPromise = null;
function loadLocalData() {
  localDataPromise ??= Promise.all(
    ['data/buildings.geojson', 'data/pois.geojson'].map((u) => fetch(u).then((r) => {
      if (!r.ok) throw new Error(`${u}: ${r.status}`);
      return r.json();
    })),
  ).then(([buildings, pois]) => {
    for (const f of buildings.features) f.bbox = polygonsOf(f.geometry).reduce(extendBbox, null);
    return { buildings, pois };
  });
  return localDataPromise;
}

const polygonsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);
function extendBbox(b, poly) {
  for (const [x, y] of poly[0]) {
    if (!b) b = [x, y, x, y];
    else { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
  }
  return b;
}
const inBbox = (b, x, y) => b && x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];

function featureToInfo(f) {
  const [type, id] = f.properties.osm.split('/');
  return { id: Number(id), type, tags: f.properties, contains: true, distance: 0, geometry: f.geometry };
}

/**
 * Local lookup. `footprint` (optional GeoJSON Polygon of the clicked building) is used to
 * find named places inside it. Returns { building: info|null, pois: [tags…] }.
 */
async function lookupLocal(lat, lon, footprint) {
  const { buildings, pois } = await loadLocalData();
  let hit = null, hitArea = Infinity;
  for (const f of buildings.features) {
    if (!inBbox(f.bbox, lon, lat)) continue;
    for (const poly of polygonsOf(f.geometry)) {
      if (!pointInPolygon(lon, lat, poly)) continue;
      const area = ringArea(poly[0]);
      if (area < hitArea) { hit = f; hitArea = area; }
    }
  }

  // Named places inside the building (or within 10 m of the click if we have no outline)
  const area = hit ? polygonsOf(hit.geometry) : footprint ? [footprint.coordinates] : null;
  const areaBbox = area ? area.reduce(extendBbox, null) : null;
  const inside = pois.features.filter((p) => {
    const [x, y] = p.geometry.coordinates;
    if (area) return inBbox(areaBbox, x, y) && area.some((poly) => pointInPolygon(x, y, poly));
    return distanceMeters(lat, lon, y, x) < 10;
  }).map((p) => p.properties);

  return { building: hit ? featureToInfo(hit) : null, pois: inside };
}

/**
 * Full flow used by both pages. Calls render(domNode, info) once with the local result
 * (instant) and again if the background live lookup finds more for an unnamed building.
 */
async function describeBuilding(lat, lon, { footprint, height, housenumber, render }) {
  let local;
  try {
    local = await lookupLocal(lat, lon, footprint);
  } catch (err) {
    console.warn('Local OSM data unavailable', err);
    local = { building: null, pois: [] };
  }
  const extra = { height, pois: local.pois, knownBuilding: !!footprint, housenumber };
  if (local.building) return render(renderBuildingInfo(local.building, extra), local.building);

  render(renderBuildingInfo(null, { ...extra, status: 'Not in the named-building data. Checking OSM for details…' }), null);
  try {
    const live = await fetchBuildingInfo(lat, lon);
    render(renderBuildingInfo(live, { ...extra, status: live ? null : 'No OSM building found here.' }), live);
  } catch {
    render(renderBuildingInfo(null, { ...extra, status: 'Live OSM lookup unavailable (public servers busy).' }), null);
  }
}

// --- live lookup (fallback) ---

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

/** A point inside polygon ([outer, ...holes]): centroid if inside, else mid of a scan-line span. */
function interiorPoint(polygon) {
  const ring = polygon[0];
  const c = ringCenter(ring);
  if (pointInPolygon(c[0], c[1], polygon)) return c;
  const xs = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > c[1]) !== (yj > c[1])) xs.push(xi + ((c[1] - yi) * (xj - xi)) / (yj - yi));
  }
  xs.sort((a, b) => a - b);
  for (let k = 0; k + 1 < xs.length; k += 2) {
    const p = [(xs[k] + xs[k + 1]) / 2, c[1]];
    if (pointInPolygon(p[0], p[1], polygon)) return p;
  }
  return ring[0];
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

/**
 * Builds the popup content. `extra`: { height (tile estimate), pois (tags of named places
 * inside), status (grey note line), knownBuilding (a building was clicked, even if unnamed),
 * housenumber (from the map tiles, used as the title when there's no name or address) }.
 */
function renderBuildingInfo(info, extra = {}) {
  const root = document.createElement('div');
  root.className = 'binfo';
  const t = info ? info.tags : {};
  const pois = extra.pois || [];

  // Unnamed buildings: use the address as the title, like osm.org draws the house number
  const addr = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
  const name = t.name || t['name:en'];
  const titleIsAddr = !name && !!addr;
  const titleIsNumber = !name && !addr && !!extra.housenumber;
  const title = document.createElement('div');
  title.className = 'binfo-title';
  title.textContent = name || addr || (titleIsNumber ? extra.housenumber : null) ||
    (info || extra.knownBuilding ? 'Unnamed building' : 'No named building here');
  root.appendChild(title);
  const subText = t.name && t['name:en'] && t.name !== t['name:en'] ? t['name:en']
    : titleIsAddr ? 'No name in OSM, shown by address'
    : titleIsNumber ? 'House number (no name in OSM)' : null;
  if (subText) {
    const sub = document.createElement('div');
    sub.className = 'binfo-sub';
    sub.textContent = subText;
    root.appendChild(sub);
  }

  const rows = [
    ['Type', t.building && t.building !== 'yes' ? t.building : null],
    ['Use', t.amenity || t.shop || t.office || t.tourism || null],
    ['Levels', t['building:levels'] || null],
    ['Height', t.height ? `${t.height} m` : (extra.height != null ? `${extra.height} m (est.)` : null)],
    ['Address', titleIsAddr ? null : addr || null],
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

  if (pois.length) {
    const head = document.createElement('div');
    head.className = 'binfo-head';
    head.textContent = `Inside (${pois.length})`;
    root.appendChild(head);
    const ul = document.createElement('ul');
    for (const p of pois.slice(0, 8)) {
      const li = document.createElement('li');
      const kind = p.amenity || p.shop || p.office || p.tourism || p.leisure || p.healthcare || '';
      li.textContent = p.name + (kind ? ` · ${kind.replace(/_/g, ' ')}` : '');
      ul.appendChild(li);
    }
    if (pois.length > 8) {
      const li = document.createElement('li');
      li.className = 'binfo-sub';
      li.textContent = `+${pois.length - 8} more`;
      ul.appendChild(li);
    }
    root.appendChild(ul);
  }

  if (extra.status) {
    const s = document.createElement('div');
    s.className = 'binfo-sub';
    s.textContent = extra.status;
    root.appendChild(s);
  }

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

// --- places (restaurants, cafés, …) ---

/** Food & drink kinds shown on the map, with label, pin colour and icon. */
const FOOD_KINDS = {
  restaurant: { label: 'Restaurant', color: '#e8590c', emoji: '🍽️' },
  cafe: { label: 'Café', color: '#8b5a2b', emoji: '☕' },
  fast_food: { label: 'Fast food', color: '#f59f00', emoji: '🍔' },
  pub: { label: 'Pub', color: '#7048e8', emoji: '🍺' },
  bar: { label: 'Bar', color: '#7048e8', emoji: '🍸' },
  ice_cream: { label: 'Ice cream', color: '#d6336c', emoji: '🍦' },
  food_court: { label: 'Food court', color: '#e8590c', emoji: '🍽️' },
};

/** All pin kinds on the map: food & drink plus gaming centers. */
const PLACE_KINDS = {
  ...FOOD_KINDS,
  gaming: { label: 'PC / gaming center', color: '#0b7285', emoji: '🎮' },
};

// Gaming centers aren't tagged consistently in Ulaanbaatar's OSM data: some are
// internet cafés or arcades, many are only recognisable by name.
const GAMING_NAME = /\bpc\b.*\bgame|game\s*(center|centre|arena|club|zone|house)|e-?sport|internet\s*caf[eé]|интернэ?т\s*(кафе|caf[eé])|тоглоомын\s*төв|\b(pc|game)\s*bang/i;
const NOT_GAMING = { leisure: ['playground', 'pitch', 'park'], shop: ['supermarket', 'mall', 'clothes'] };

/** Map pin kind for a place's tags (a FOOD_KINDS key or 'gaming'), or null. */
function placeKind(p) {
  if (FOOD_KINDS[p.amenity]) {
    return p.amenity === 'cafe' && GAMING_NAME.test(`${p.name} ${p['name:en'] || ''}`) ? 'gaming' : p.amenity;
  }
  if (p.amenity === 'internet_cafe' || p.leisure === 'amusement_arcade') return 'gaming';
  if (Object.entries(NOT_GAMING).some(([k, vals]) => vals.includes(p[k]))) return null;
  // adult_gaming_centre is OSM's tag for gambling halls: only count it with a PC/e-sport name
  return GAMING_NAME.test(`${p.name} ${p['name:en'] || ''}`) ? 'gaming' : null;
}

/** Popup content for one named place (tags from data/pois.geojson, plus `kind` from placeKind). */
/**
 * Place card: a coloured header with the category icon, name chips, detail rows and
 * action buttons. extra.building = name of the building the place is in (optional).
 * Everything is set with textContent; links are only used if they are http(s).
 */
function renderPlaceInfo(p, extra = {}) {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const nice = (v) => v.replace(/_/g, ' ').replace(/;/g, ', ');
  const rawKind = p.amenity || p.shop || p.office || p.tourism || p.leisure || p.healthcare || '';
  const look = PLACE_KINDS[p.kind] || FOOD_KINDS[rawKind] || { label: rawKind ? nice(rawKind) : 'Place', color: '#4a5568', emoji: '📍' };

  const root = el('div', 'pcard');
  root.style.setProperty('--accent', look.color);

  const head = el('div', 'pcard-head');
  head.appendChild(el('div', 'pcard-icon', look.emoji));
  const titles = el('div', 'pcard-titles');
  titles.appendChild(el('div', 'pcard-title', p.name || p['name:en'] || 'Unnamed place'));
  if (p.name && p['name:en'] && p.name !== p['name:en']) titles.appendChild(el('div', 'pcard-sub', p['name:en']));
  head.appendChild(titles);
  root.appendChild(head);

  const body = el('div', 'pcard-body');
  const chips = el('div', 'pcard-chips');
  chips.appendChild(el('span', 'pcard-chip main', look.label));
  for (const c of (p.cuisine ? p.cuisine.split(';') : []).slice(0, 4)) chips.appendChild(el('span', 'pcard-chip', nice(c.trim())));
  body.appendChild(chips);

  const addr = [p['addr:street'], p['addr:housenumber']].filter(Boolean).join(' ');
  const where = [extra.building, p.level != null && p.level !== '' ? `floor ${p.level}` : null].filter(Boolean).join(' · ');
  const rows = [
    ['🕒', p.opening_hours ? nice(p.opening_hours) : null],
    ['🏢', where || null],
    ['📍', addr || null],
    ['📞', p.phone || p['contact:phone'] || null],
  ].filter(([, v]) => v);
  if (rows.length) {
    const list = el('ul', 'pcard-rows');
    for (const [icon, text] of rows) {
      const li = el('li');
      li.appendChild(el('span', 'pcard-row-icon', icon));
      li.appendChild(el('span', null, text));
      list.appendChild(li);
    }
    body.appendChild(list);
  }

  const actions = el('div', 'pcard-actions');
  const site = p.website || p['contact:website'];
  if (site && /^https?:\/\//i.test(site)) {
    const a = el('a', 'pcard-btn primary', 'Website');
    a.href = site; a.target = '_blank'; a.rel = 'noopener noreferrer';
    actions.appendChild(a);
  }
  if (p.osm) {
    const a = el('a', 'pcard-btn', 'OpenStreetMap ↗');
    a.href = `https://www.openstreetmap.org/${p.osm}`; a.target = '_blank'; a.rel = 'noopener noreferrer';
    actions.appendChild(a);
  }
  if (actions.children.length) body.appendChild(actions);
  root.appendChild(body);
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
  .binfo-head { font-weight: 600; margin-top: 6px; }
  .binfo ul { margin: 2px 0 6px; padding-left: 16px; max-height: 140px; overflow: auto; }
  /* Place card */
  .ub-card-popup .maplibregl-popup-content { padding: 0; border-radius: 14px; overflow: hidden;
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.28); }
  .ub-card-popup .maplibregl-popup-close-button { color: #fff; font-size: 20px; width: 30px; height: 30px;
    top: 6px; right: 6px; border-radius: 50%; }
  .ub-card-popup .maplibregl-popup-close-button:hover { background: rgba(255, 255, 255, 0.2); }
  .pcard { --accent: #4a5568; font: 13px/1.4 system-ui, sans-serif; width: 260px; color: #1a202c; }
  .pcard-head { display: flex; gap: 10px; align-items: center; padding: 14px 40px 14px 14px; color: #fff;
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 65%, #000)); }
  .pcard-icon { flex: none; width: 40px; height: 40px; border-radius: 50%; background: #fff;
    display: grid; place-items: center; font-size: 22px; box-shadow: 0 2px 6px rgba(0,0,0,0.25); }
  .pcard-title { font-size: 15px; font-weight: 700; line-height: 1.25; }
  .pcard-sub { font-size: 12px; opacity: 0.85; }
  .pcard-body { padding: 10px 14px 14px; }
  .pcard-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
  .pcard-chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #edf2f7; color: #4a5568;
    text-transform: capitalize; }
  .pcard-chip.main { background: color-mix(in srgb, var(--accent) 15%, #fff); color: var(--accent); font-weight: 600; }
  .pcard-rows { list-style: none; margin: 0 0 10px; padding: 0; }
  .pcard-rows li { display: flex; gap: 8px; padding: 4px 0; border-top: 1px solid #edf2f7; }
  .pcard-rows li:first-child { border-top: 0; }
  .pcard-row-icon { flex: none; width: 18px; text-align: center; }
  .pcard-actions { display: flex; gap: 6px; }
  .pcard-btn { flex: 1; text-align: center; padding: 6px 8px; border-radius: 8px; text-decoration: none;
    font-weight: 600; font-size: 12px; border: 1px solid #e2e8f0; color: #2d3748; }
  .pcard-btn:hover { background: #f7fafc; }
  .pcard-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .pcard-btn.primary:hover { filter: brightness(1.08); }
`;
document.head.appendChild(Object.assign(document.createElement('style'), { textContent: BUILDING_INFO_CSS }));
