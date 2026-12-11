# Ulaanbaatar 3D

Ulaanbaatar in 3D in the browser. Static files, no build step.

- `index.html`: MapLibre GL JS with OpenStreetMap 3D buildings (OpenFreeMap) and terrain (AWS Terrain Tiles). No API key needed.
- `cesium.html`: CesiumJS with Google Photorealistic 3D Tiles. Paste your own Google Maps API key (Map Tiles API) into the page; it's stored only in your browser's localStorage. Without a key it falls back to a flat OSM globe.
- `car.js`: the 3D cartoon car (Three.js, loaded on demand).
- `building-info.js`: click a building to see its name, floors, height, address and the named places inside it. Uses the local data first (instant); only buildings missing from it fall back to a live Overpass query, which can be slow or down.
- `data/buildings.geojson`, `data/pois.geojson`: Ulaanbaatar's named buildings (~4,500) and named places like shops, offices and cafés (~9,000), exported from OpenStreetMap. The MapLibre page also shows the building names as map labels, and restaurants, cafés, fast food, pubs, bars and PC gaming centers as coloured pins with names (one show/hide button per category in the panel; click a place for cuisine and opening hours).
- **My location**: the ◎ button under the zoom buttons centres the map on you and follows you as you move (a blue dot with an accuracy circle). The browser asks for permission first, and it works only over https or on localhost.
- **Map area**: panning and zooming out are limited to central Ulaanbaatar, from Dari-Ekh (north) to Zaisan (south) and from the 1st microdistrict (west) to Ulaankhuaran (east). Change `maxBounds` in `index.html` to widen it.
- **Compass**: the needle button under the location button shows which way the map faces. Click it for a small window with **Heading** and **Tilt** sliders and quick **North up**, **Flat** and **3D** buttons; Esc or a click on the map closes it.
- **🎨 Cartoon world**: a panel button that switches to an animated-film look: pastel buildings, warm light, green ground with soft purple hill shadows, bright water and sky, taller terrain (1.8×) and 🌳 trees on wood and grass areas. Click again for the normal look; the choice is remembered in the browser.
- **🚗 Car**: a cartoon 3D car in Mongolian colours (red body, blue stripe, gold trim) built from Three.js shapes in `car.js` and drawn as a MapLibre 3D layer, so buildings hide it and it sits on the terrain. Click a place pin and it drives along the roads (dotted trail, spinning wheels, leaning into turns) and parks on the street outside. The building the place is in turns bright gold with an orange outline and pulses while the car is on its way; once the car has parked, a place card opens (category icon and colour, type and cuisine chips, opening hours, building and floor, address, phone, website and OpenStreetMap buttons). Buildings themselves are not clickable. Car routes come from the free OpenStreetMap community router (routing.openstreetmap.de); if it can't be reached the car stays put.
- **Height fixes**: a few buildings have wrong heights in OpenStreetMap (e.g. the Shangri-La mall podium is tagged 25 floors). `HEIGHT_FIXES` in `index.html` overrides them by tile feature id (OSM way id × 10); remove an entry once the tags are fixed on openstreetmap.org.

## Refresh the OSM data

```bash
npm run data
```

Runs `scripts/fetch-osm-data.ts` (Node 23.6+ runs TypeScript directly) against public Overpass servers. Data © OpenStreetMap contributors, ODbL.

## Run

```bash
python3 -m http.server 8765
```

Then open http://localhost:8765.

If you use a Google key, restrict it to the Map Tiles API and to the websites (HTTP referrers) you serve from.
