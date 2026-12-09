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

/** Returns { id, type, tags, distance } for the nearest building within ~25 m, or null. */
async function fetchBuildingInfo(lat, lon) {
  const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (buildingCache.has(cacheKey)) return buildingCache.get(cacheKey);

  const q = `[out:json][timeout:15];
    (way(around:25,${lat},${lon})["building"];
     relation(around:25,${lat},${lon})["building"];);
    out tags center;`;
  const json = await overpassQuery(q);

  let best = null;
  for (const el of json.elements || []) {
    if (!el.center) continue;
    const d = distanceMeters(lat, lon, el.center.lat, el.center.lon);
    if (!best || d < best.distance) best = { id: el.id, type: el.type, tags: el.tags || {}, distance: d };
  }
  buildingCache.set(cacheKey, best);
  return best;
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
