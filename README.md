# Ulaanbaatar 3D

Ulaanbaatar in 3D in the browser. Static files, no build step.

- `index.html`: MapLibre GL JS with OpenStreetMap 3D buildings (OpenFreeMap) and terrain (AWS Terrain Tiles). No API key needed.
- `cesium.html`: CesiumJS with Google Photorealistic 3D Tiles. Paste your own Google Maps API key (Map Tiles API) into the page; it's stored only in your browser's localStorage. Without a key it falls back to a flat OSM globe.
- `building-info.js`: click a building to look up its OpenStreetMap tags via public Overpass API servers (these can be slow or down).

## Run

```bash
python3 -m http.server 8765
```

Then open http://localhost:8765.

If you use a Google key, restrict it to the Map Tiles API and to the websites (HTTP referrers) you serve from.
