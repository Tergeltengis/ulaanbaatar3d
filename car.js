// A small cartoon 3D car in Mongolian colours (red body, blue stripe, gold trim), built
// from Three.js primitives (no model file) and drawn in a MapLibre custom 3D layer so it
// shares the map's depth buffer: buildings hide it and it sits on the terrain.
import * as THREE from 'https://unpkg.com/three@0.169.0/build/three.module.js';

const RED = 0xc8102e, BLUE = 0x0b3d91, GOLD = 0xffc61e, GLASS = 0x9fd3ff, TYRE = 0x222222, HUB = 0xdddddd;
// On-screen length: 80 px close up (zoom 18+), shrinking to 16 px when zoomed out (zoom 14-)
// so it stays visible without covering whole blocks.
const lengthPx = (zoom) => 16 * 2 ** (Math.max(0, Math.min(4, zoom - 14)) * Math.log2(80 / 16) / 4);
const MODEL_LENGTH = 4.2;    // model units from bumper to bumper

const mat = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.1, ...extra });

function box(w, h, d, color, pos, extra) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color, extra));
  m.position.set(...pos);
  return m;
}

function buildModel() {
  const root = new THREE.Group();  // on the ground, turned to the heading; front is +Z
  const body = new THREE.Group();  // rolls, pitches and bounces on its springs
  root.add(body);

  // Body: lower shell, bonnet and boot, rounded cabin with windows
  body.add(box(1.8, 0.6, 4.0, RED, [0, 0.75, 0]));
  body.add(box(1.82, 0.12, 4.02, BLUE, [0, 0.82, 0]));             // side stripe
  const cabin = new THREE.Mesh(new THREE.CapsuleGeometry(0.75, 1.0, 8, 16), mat(RED));
  cabin.rotation.x = Math.PI / 2;
  cabin.scale.set(1.15, 1, 0.75);
  cabin.position.set(0, 1.3, -0.2);
  body.add(cabin);
  const glass = mat(GLASS, { roughness: 0.1, metalness: 0.3 });
  const windscreen = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.5, 0.05), glass);
  windscreen.position.set(0, 1.42, 0.72);
  windscreen.rotation.x = -0.5;
  body.add(windscreen);
  const rear = windscreen.clone();
  rear.position.z = -1.12;
  rear.rotation.x = 0.5;
  body.add(rear);
  for (const x of [-0.87, 0.87]) body.add(new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.42, 1.3), glass).translateX(x).translateY(1.42).translateZ(-0.2));

  // Lights, bumpers and a gold roof sign
  for (const x of [-0.6, 0.6]) {
    body.add(new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), mat(0xfff7d6, { emissive: 0xfff2b0, emissiveIntensity: 0.6 }))
      .translateX(x).translateY(0.8).translateZ(2.0));
    body.add(box(0.35, 0.16, 0.05, 0xff3b3b, [x, 0.85, -2.01], { emissive: 0xaa0000, emissiveIntensity: 0.4 }));
  }
  body.add(box(1.9, 0.2, 0.2, GOLD, [0, 0.5, 2.05]));
  body.add(box(1.9, 0.2, 0.2, GOLD, [0, 0.5, -2.05]));
  body.add(box(0.7, 0.25, 0.35, GOLD, [0, 1.95, -0.2]));

  // Wheels that spin
  const wheels = [];
  for (const [x, z] of [[-0.95, 1.3], [0.95, 1.3], [-0.95, -1.3], [0.95, -1.3]]) {
    const wheel = new THREE.Group();
    wheel.position.set(x, 0.42, z);
    const tyre = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.32, 24), mat(TYRE, { roughness: 0.9 }));
    tyre.rotation.z = Math.PI / 2;
    wheel.add(tyre);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.34, 6), mat(HUB, { metalness: 0.6 }));
    hub.rotation.z = Math.PI / 2;
    wheel.add(hub);
    root.add(wheel);
    wheels.push(wheel);
  }

  // Soft shadow on the ground
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(2.3, 4.5),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.25, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.02;
  root.add(shadow);

  return { root, body, wheels };
}

/**
 * Add the car to the map.
 * car: shared state { pos: [lng, lat], heading (radians from north), mode: 'idle'|'driving'|'parked', since }
 * elevAt: (lngLat array) => ground height in metres in the 3D-layer frame (relative to the map centre)
 */
export function addCar(map, maplibregl, car, elevAt) {
  const model = buildModel();
  let turned = car.heading, lastPos = [...car.pos], spin = 0;

  map.addLayer({
    id: 'ub-car',
    type: 'custom',
    renderingMode: '3d',
    onAdd(_map, gl) {
      this.camera = new THREE.Camera();
      this.scene = new THREE.Scene();
      this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
      const sun = new THREE.DirectionalLight(0xfff2d9, 2.2);
      sun.position.set(2, 4, 3);
      this.scene.add(sun);
      this.scene.add(model.root);
      this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
      this.renderer.autoClear = false;
    },
    render(_gl, matrix) {
      const now = performance.now();
      const t = (now - car.since) / 1000;
      const lngLat = new maplibregl.LngLat(car.pos[0], car.pos[1]);

      // Size so the car is lengthPx(zoom) long on screen
      const metresPerPx = 40075016.686 * Math.cos(lngLat.lat * Math.PI / 180) / (512 * 2 ** map.getZoom());
      const unit = (lengthPx(map.getZoom()) * metresPerPx) / MODEL_LENGTH; // metres per model unit
      const merc = maplibregl.MercatorCoordinate.fromLngLat(lngLat, elevAt(car.pos));
      const s = merc.meterInMercatorCoordinateUnits() * unit;

      // Steer smoothly; body rolls into the turn. Front is +Z (south), so yaw = π - heading.
      let diff = car.heading - turned;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      turned += diff * 0.2;
      model.root.rotation.y = Math.PI - turned;

      // Wheels spin with the distance covered (in model units)
      const moved = Math.hypot((car.pos[0] - lastPos[0]) * Math.cos(lngLat.lat * Math.PI / 180), car.pos[1] - lastPos[1]) * 111320 / unit;
      lastPos = [...car.pos];
      spin += moved / 0.42;
      model.wheels.forEach((w) => { w.rotation.x = spin; });

      const driving = car.mode === 'driving';
      model.body.rotation.z = driving ? Math.max(-0.12, Math.min(0.12, diff * 0.6)) : 0;
      model.body.rotation.x = driving ? Math.sin(now / 90) * 0.01 : 0;
      model.body.position.y = driving ? Math.abs(Math.sin(now / 70)) * 0.03 : 0;
      if (car.mode === 'parked') {    // settle on the springs after braking
        const k = Math.min(1, t / 0.6);
        model.body.rotation.x = Math.sin(k * Math.PI * 2) * 0.06 * (1 - k);
        if (k >= 1) car.mode = 'idle';
      }

      const local = new THREE.Matrix4()
        .makeTranslation(merc.x, merc.y, merc.z)
        .scale(new THREE.Vector3(s, -s, s))
        .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
      this.camera.projectionMatrix = new THREE.Matrix4().fromArray(matrix).multiply(local);
      this.renderer.resetState();
      this.renderer.render(this.scene, this.camera);

      // Only keep the map redrawing while something moves
      if (driving || car.mode === 'parked' || Math.abs(diff) > 0.01) map.triggerRepaint();
    },
  });
}
