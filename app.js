// OrientaPilot : interface mobile.
import { makeProjection, bearingXY, distXY } from './geo.js';
import { computeTransform, applyH, cssMatrix3d } from './homography.js';
import { fetchOverpass } from './osm.js';
import { DEFAULT_SETTINGS, CLASS_LABELS } from './costs.js';
import { buildGPX, densify } from './gpx.js';
import { detectForbidden, F_OFF, F_ZONE, F_ROUTE } from './forbid.js';
import { autoFit, darkLinePoints, roadDistance } from './autofit.js';
import { C } from './costs.js';
import { idbGet, idbSet, loadState, saveState } from './store.js';

const L = window.L;
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------------------------------------------------------------- état
const DEFAULT_CENTER = [47.2525, 0.3950]; // Cheillé / La Chapelle-Saint-Blaise
const S = Object.assign(
  {
    origin: null, // {lat0, lon0}
    bbox: null, // {s,w,n,e}
    settings: { ...DEFAULT_SETTINGS },
    duration: 180,
    margin: 10,
    planMode: 'mixte',
    photo: null, // {w,h}
    cal: [], // [{img:[x,y], geo:[lat,lon]}]
    controls: [], // [{id,num,score,img:[x,y]}]
    start: null, // {img}
    finish: null,
    plan: null, // {nodes:[ids], T, order:[ids], time, score, legs:[{pts:[[lat,lon]],min,len}]}
    race: { startTime: null, visited: [], target: null },
    forbidComps: [], // composantes violettes détectées [{id,type,auto,cx,cy,sizeM}]
    forbidManual: [], // [{id, kind:'poly'|'line', type, img:[[x,y]...]}]
    sheets: [], // feuilles inactives (A3, A5…) : {id,name,photo,cal,forbidComps,forbidManual}
    sheetId: '1',
    mode: 'mixte',
    opacity: 0.75,
    view: null,
  },
  loadState() || {}
);
S.settings = { ...DEFAULT_SETTINGS, ...S.settings };
export const VERSION = 'v4.1';
document.getElementById('appVer').textContent = VERSION;

// ---------------------------------------------------------------- mise à jour de l'appli
// Efface le cache de l'appli (pas celui des fonds de carte), recharge chaque fichier depuis le serveur puis redémarre.
async function forceUpdate() {
  const el = document.getElementById('busy');
  if (el) { el.classList.remove('hidden'); document.getElementById('busyText').textContent = 'Mise à jour de l’appli…'; }
  try {
    const t = Date.now();
    let files = ['./', 'index.html', 'sw.js'];
    try {
      const sw = await (await fetch('sw.js?t=' + t, { cache: 'no-store' })).text();
      const m = sw.match(/const FILES = \[([\s\S]*?)\];/);
      if (m) files = files.concat([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
    } catch {
      // hors ligne : surtout ne rien effacer, l'appli doit continuer à marcher
      if (el) el.classList.add('hidden');
      toast('Pas de réseau : mise à jour impossible, l’appli reste comme elle est', 4000);
      return;
    }
    if ('serviceWorker' in navigator) await navigator.serviceWorker.getRegistration('./').then(r=>r?.scope===new URL('./',location.href).href?r.update():null);
    if (window.caches) for (const k of await caches.keys()) if (k.startsWith('op26-obsolete-')) await caches.delete(k);
    await Promise.all(files.map((f) => fetch(f, { cache: 'reload' }).catch(() => null)));
  } catch { /* on recharge quand même */ }
  location.replace(location.pathname + '?u=' + Date.now());
}
document.getElementById('btnUpdate').addEventListener('click', forceUpdate);
// une version plus récente est-elle en ligne ?
(async () => {
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const { v } = await r.json();
    if (v && v !== VERSION) {
      const el = document.getElementById('appVer');
      el.textContent = `${VERSION} → ${v} : toucher ici`;
      el.classList.add('new');
      el.addEventListener('click', forceUpdate);
    }
  } catch { /* hors ligne */ }
})();
let H = null, Hinv = null, proj = null, gridInfo = null, photoURL = null;
let pendingCal = null, currentLeg = null, gps = null;
const save = () => { try { S.race.leg = typeof currentLeg !== 'undefined' ? currentLeg : null; } catch { /* démarrage */ } syncGeo(); saveState(S); };

// ---------------------------------------------------------------- utilitaires UI
function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function busy(text) {
  $('#busy').classList.toggle('hidden', text == null);
  if (text != null) $('#busyText').textContent = text;
}
const fmtMin = (m) => {
  if (!isFinite(m)) return '—';
  const s = Math.round(m * 60);
  const h = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
};
const fmtM = (m) => (m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m');

// ---------------------------------------------------------------- worker
const worker = new Worker('worker.js', { type: 'module' });
let rpcId = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const { id, result, error, progress } = e.data;
  const p = pending.get(id);
  if (!p) return;
  if (progress != null) return p.onProgress && p.onProgress(progress);
  pending.delete(id);
  error ? p.reject(new Error(error)) : p.resolve(result);
};
function call(type, payload, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, type, payload });
  });
}

// ---------------------------------------------------------------- cartes
const IGN = (layer, fmt) =>
  `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=normal&TILEMATRIXSET=PM&FORMAT=${fmt}&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`;
const baseLayers = {
  'IGN Plan': L.tileLayer(IGN('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', 'image/png'), { maxZoom: 19, maxNativeZoom: 17, attribution: '© IGN' }),
  'IGN Photo': L.tileLayer(IGN('ORTHOIMAGERY.ORTHOPHOTOS', 'image/jpeg'), { maxZoom: 19, maxNativeZoom: 19, attribution: '© IGN' }),
  OSM: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }),
};
const geo = L.map('geomap', { zoomControl: false, attributionControl: true }).setView(S.view?.c || DEFAULT_CENTER, S.view?.z || 14);
baseLayers['IGN Plan'].addTo(geo);
L.control.layers(baseLayers, null, { position: 'topright' }).addTo(geo);
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(geo);
geo.on('moveend', () => { S.view = { c: [geo.getCenter().lat, geo.getCenter().lng], z: geo.getZoom() }; save(); });

const photo = L.map('photomap', { crs: L.CRS.Simple, minZoom: -6, maxZoom: 4, zoomSnap: 0.25, zoomControl: false, attributionControl: false });
photo.setView([0, 0], 0);
let photoLayer = null;
const imgToLL = (p) => L.latLng(-p[1], p[0]);
const llToImg = (ll) => [ll.lng, -ll.lat];

// Superposition projective de la photo sur la carte.
// Superposition de la photo sur la carte, dessinée dans un canevas de la taille de l'écran
// (une image transformée en 3D de plusieurs milliers de px saturait la mémoire graphique du téléphone :
// blocs noirs, boutons qui disparaissent). Déformation projective approchée par une grille de triangles.
const ProjectiveImage = L.Layer.extend({
  onAdd(map) {
    this._cv = L.DomUtil.create('canvas', 'photo-overlay leaflet-zoom-hide');
    this._cv.style.position = 'absolute';
    this._cv.style.pointerEvents = 'none';
    this._cv.style.opacity = this.opacity;
    map.getPane(this.pane || 'overlayPane').appendChild(this._cv);
    map.on('moveend zoomend viewreset resize', this._update, this);
    if (!this._src) {
      // source réduite (≤ 2048 px) : assez pour l'écran, légère en mémoire
      const im = new Image();
      im.onload = () => {
        const k = Math.min(1, 2048 / Math.max(im.width, im.height));
        const c = document.createElement('canvas');
        c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        this._src = c; this._k = k;
        this._update();
      };
      im.src = this.url;
    }
    this._update();
  },
  onRemove(map) {
    this._cv.remove();
    map.off('moveend zoomend viewreset resize', this._update, this);
  },
  setOpacity(o) { this.opacity = o; if (this._cv) this._cv.style.opacity = o; },
  _update() {
    const map = this._map;
    if (!map || !(this.toGeo ? this.ready() : H) || !this._cv) return;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._draw(); });
  },
  _draw() {
    const map = this._map;
    if (!map || !(this.toGeo ? this.ready() : H) || !this._src) return;
    const toGeo = this.toGeo || imgToGeo;
    const size = map.getSize(), m = 0.25; // marge pour le glissement
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(size.x * (1 + 2 * m)), Hh = Math.round(size.y * (1 + 2 * m));
    const cv = this._cv;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(Hh * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(Hh * dpr);
      cv.style.width = W + 'px'; cv.style.height = Hh + 'px';
    }
    const origin = map.containerPointToLayerPoint([-size.x * m, -size.y * m]);
    L.DomUtil.setPosition(cv, origin);
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    const N = 12, w = this.w, h = this.h, sk = this._k, src = this._src;
    const P = [];
    for (let r = 0; r <= N; r++) for (let c = 0; c <= N; c++) {
      const ip = [(c / N) * w, (r / N) * h];
      const lp = map.latLngToLayerPoint(toGeo(ip));
      P.push([ip[0] * sk, ip[1] * sk, (lp.x - origin.x) * dpr, (lp.y - origin.y) * dpr]);
    }
    const tri = (a, b, c) => {
      // affine source -> écran pour le triangle (a,b,c)
      const [x0, y0, u0, v0] = a, [x1, y1, u1, v1] = b, [x2, y2, u2, v2] = c;
      const d = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (!d) return;
      const A = ((u1 - u0) * (y2 - y0) - (u2 - u0) * (y1 - y0)) / d;
      const B = ((u2 - u0) * (x1 - x0) - (u1 - u0) * (x2 - x0)) / d;
      const Cc = ((v1 - v0) * (y2 - y0) - (v2 - v0) * (y1 - y0)) / d;
      const D = ((v2 - v0) * (x1 - x0) - (v1 - v0) * (x2 - x0)) / d;
      const E = u0 - A * x0 - B * y0, F = v0 - Cc * x0 - D * y0;
      // triangle légèrement agrandi pour masquer les joints
      const gx = (u0 + u1 + u2) / 3, gy = (v0 + v1 + v2) / 3;
      const ex = (u, v) => { const dx = u - gx, dy = v - gy, l = Math.hypot(dx, dy) || 1; return [u + (dx / l) * 0.8, v + (dy / l) * 0.8]; };
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.beginPath();
      const p0 = ex(u0, v0), p1 = ex(u1, v1), p2 = ex(u2, v2);
      ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]); ctx.closePath();
      ctx.clip();
      ctx.setTransform(A, Cc, B, D, E, F);
      // seulement le morceau de photo utile (rapide)
      const sx = Math.max(0, Math.floor(Math.min(x0, x1, x2)) - 2), sy = Math.max(0, Math.floor(Math.min(y0, y1, y2)) - 2);
      const sw = Math.min(src.width, Math.ceil(Math.max(x0, x1, x2)) + 2) - sx, sh = Math.min(src.height, Math.ceil(Math.max(y0, y1, y2)) + 2) - sy;
      if (sw > 0 && sh > 0) ctx.drawImage(src, sx, sy, sw, sh, sx, sy, sw, sh);
      ctx.restore();
    };
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      const a = P[r * (N + 1) + c], b = P[r * (N + 1) + c + 1], d = P[(r + 1) * (N + 1) + c], e = P[(r + 1) * (N + 1) + c + 1];
      tri(a, b, e); tri(a, e, d);
    }
  },
});
let overlay = null;

function imgToGeo(p) {
  const xy = applyH(H, p);
  const [lat, lon] = proj.toLatLon(xy[0], xy[1]);
  return L.latLng(lat, lon);
}
const imgToXY = (p) => applyH(H, p);
const llToXY = (ll) => proj.toXY(ll.lat, ll.lng);
const xyToLL = (xy) => proj.toLatLon(xy[0], xy[1]);

// ---------------------------------------------------------------- feuilles multiples
// Balises, départ et arrivée gardent la feuille où ils ont été posés (img) et leur position terrain (geo).
const SH = () => S.sheetId || '1';
const onSheet = (c) => !c.sheet || c.sheet === SH();
function cXY(c) {
  if (!c) return null;
  if (onSheet(c) && H) return imgToXY(c.img);
  return c.geo && proj ? proj.toXY(c.geo[0], c.geo[1]) : null;
}
function cLL(c) {
  const xy = cXY(c);
  if (!xy) return null;
  const [a, b] = xyToLL(xy);
  return L.latLng(a, b);
}
function cImg(c) {
  if (!c) return null;
  if (onSheet(c)) return c.img;
  if (c.geo && Hinv && proj) {
    const p = applyH(Hinv, proj.toXY(c.geo[0], c.geo[1]));
    if (S.photo && p[0] > -50 && p[1] > -50 && p[0] < S.photo.w + 50 && p[1] < S.photo.h + 50) return p;
  }
  return null;
}
function syncGeo() {
  if (!H || !proj) return;
  for (const c of [...S.controls, S.start, S.finish]) {
    if (!c || !onSheet(c)) continue;
    c.sheet = SH();
    const g = imgToGeo(c.img);
    c.geo = [g.lat, g.lng];
  }
}
// balises du parcours sans doublon (même numéro posé sur deux feuilles)
function PC() {
  const seen = new Map();
  for (const c of S.controls) {
    const k = c.num || c.id;
    const prev = seen.get(k);
    if (!prev || (onSheet(c) && !onSheet(prev))) seen.set(k, c);
  }
  return S.controls.filter((c) => seen.get(c.num || c.id) === c);
}

function ensureProj() {
  if (!S.origin) {
    const c = geo.getCenter();
    S.origin = { lat0: c.lat, lon0: c.lng };
    save();
  }
  proj = makeProjection(S.origin.lat0, S.origin.lon0);
}

// ---------------------------------------------------------------- onglets
let currentTab = null;
function showTab(name) {
  if(name!=='course'&&returnLine)exitReturn();
  if((name==='course'||name==='troncon')&&$('#launch').hidden)startPosition();
  if (currentTab === 'calage' && name !== 'calage' && sim) endAlign(true);
  currentTab = name;
  document.body.dataset.tab = name;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  const sec = $('#tab-' + name);
  const g = sec.querySelector('.slot.geo'), p = sec.querySelector('.slot.photo');
  if (g) g.appendChild($('#geomap'));
  if (p) p.appendChild($('#photomap'));
  setTimeout(() => { geo.invalidateSize(); photo.invalidateSize(); overlay && overlay._map && overlay._update(); }, 0);
  refreshLayers();
  localStorage.setItem('orientapilot26_tab', name);
  if (name === 'balises') autoDetect();
  if (name === 'course') { requestWake(); updateHud(); }
  if (name === 'zone') setTimeout(checkReady2, 500);
  showRef();
  updateExpress();
}
$$('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------------------------------------------------------------- calques
const calGeoLayer = L.layerGroup().addTo(geo);
const calImgLayer = L.layerGroup().addTo(photo);
const ctlImgLayer = L.layerGroup().addTo(photo);
const ctlGeoLayer = L.layerGroup().addTo(geo);
const planLayer = L.layerGroup().addTo(geo);
const legLayer = L.layerGroup().addTo(geo);
const segLayer = L.layerGroup().addTo(geo);
const zoneLayer = L.layerGroup().addTo(geo);
let gridOverlay = null;
const gpsMarker = L.marker([0, 0], { icon: L.divIcon({ className: '', html: '<div class="mk mk-gps"></div>', iconSize: [18, 18] }), interactive: false, zIndexOffset: 1000 });
const gpsCircle = L.circle([0, 0], { radius: 10, color: '#2f81f7', weight: 1, fillOpacity: 0.1, interactive: false });

function refreshLayers() {
  const t = currentTab;
  calGeoLayer.clearLayers();
  calImgLayer.clearLayers();
  if (t === 'calage') drawCal();
  ctlImgLayer.clearLayers();
  if (t === 'balises' || t === 'calage') drawCtlImg();
  drawCtlGeo();
  drawZone();
  planLayer.clearLayers();
  if (t === 'plan' || t === 'course') drawPlan();
  legLayer.clearLayers();
  if (t === 'course') drawLeg();
  segLayer.clearLayers();
  if (t === 'troncon') { drawSeg(); renderSegGrid(); }
  if (overlay) {
    const want = H && (t === 'calage' || t === 'plan' || t === 'course' || t === 'troncon');
    if (want && !geo.hasLayer(overlay)) overlay.addTo(geo);
    if (!want && geo.hasLayer(overlay)) geo.removeLayer(overlay);
  }
  if (gridOverlay) {
    const want = t === 'zone' && $('#chkGrid').checked;
    if (want && !geo.hasLayer(gridOverlay)) gridOverlay.addTo(geo);
    if (!want && geo.hasLayer(gridOverlay)) geo.removeLayer(gridOverlay);
  }
  updateInfos();
}

// ---------------------------------------------------------------- 1. ZONE
function drawZone() {
  zoneLayer.clearLayers();
  if (S.bbox && currentTab === 'zone') L.rectangle([[S.bbox.s, S.bbox.w], [S.bbox.n, S.bbox.e]], { color: '#f0883e', weight: 2, fill: false, interactive: false }).addTo(zoneLayer);
}

async function buildGridFromOSM(osm) {
  ensureProj();
  const [x1, y1] = proj.toXY(S.bbox.s, S.bbox.w), [x2, y2] = proj.toXY(S.bbox.n, S.bbox.e);
  gridInfo = await call('build', { osm, origin: S.origin, bboxXY: { minX: x1, minY: y1, maxX: x2, maxY: y2 }, cell: 5 });
  makeGridOverlay();
  updateInfos();
}

const CLASS_COLORS = ['#c8c8a0', '#ffffff', '#f2f2f2', '#000000', '#4caf50', '#1b5e20', '#d4e157', '#ffcc80', '#a1887f', '#bdbdbd', '#2196f3', '#424242', '#e91e63', '#64b5f6', '#0d47a1', '#9c27b0', '#4dd0e1', '#795548', '#aed581', '#33691e', '#ff0000', '#ff9800'];
function makeGridOverlay() {
  if (!gridInfo) return;
  const { W, H: Hh, cls } = gridInfo;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = Hh;
  const ctx = cv.getContext('2d');
  const im = ctx.createImageData(W, Hh);
  const rgb = CLASS_COLORS.map((h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
  for (let r = 0; r < Hh; r++)
    for (let c = 0; c < W; c++) {
      const v = cls[r * W + c], o = ((Hh - 1 - r) * W + c) * 4, k = rgb[v] || [255, 0, 0];
      im.data[o] = k[0]; im.data[o + 1] = k[1]; im.data[o + 2] = k[2]; im.data[o + 3] = 170;
    }
  ctx.putImageData(im, 0, 0);
  if (gridOverlay) geo.removeLayer(gridOverlay);
  gridOverlay = L.imageOverlay(cv.toDataURL(), [[S.bbox.s, S.bbox.w], [S.bbox.n, S.bbox.e]], { opacity: 0.7 });
  refreshLayers();
}

$('#btnZone').addEventListener('click', async () => {
  let b = geo.getBounds();
  const c = b.getCenter();
  const kmLat = 1 / 110.574, kmLon = 1 / (111.32 * Math.cos((c.lat * Math.PI) / 180));
  const maxKm = 7;
  let s = b.getSouth(), n = b.getNorth(), w = b.getWest(), e = b.getEast();
  if ((n - s) / kmLat > maxKm) { s = c.lat - (maxKm / 2) * kmLat; n = c.lat + (maxKm / 2) * kmLat; }
  if ((e - w) / kmLon > maxKm) { w = c.lng - (maxKm / 2) * kmLon; e = c.lng + (maxKm / 2) * kmLon; }
  S.bbox = { s, w, n, e };
  if (!S.origin || !H) S.origin = { lat0: (s + n) / 2, lon0: (w + e) / 2 };
  save();
  try {
    busy('Téléchargement des données OSM…');
    const osm = await fetchOverpass(S.bbox, (m) => busy(m));
    await idbSet('osm', osm);
    busy('Construction de la grille de terrain…');
    await buildGridFromOSM(osm);
    await applyForbiddenNow();
    toast(`Zone prête : ${osm.elements.length} objets OSM`);
  } catch (err) {
    toast('Erreur : ' + err.message, 5000);
  } finally {
    busy(null);
  }
});

$('#chkGrid').addEventListener('change', refreshLayers);

// Préchargement des tuiles IGN Plan de la zone (z12 à z17) pour l'usage hors ligne.
$('#btnTiles').addEventListener('click', async () => {
  if (!S.bbox) return toast('Télécharge d’abord la zone');
  const urls = zoneUrls();
  await downloadTiles(urls);
});
function zoneUrls(){
  if(!S.bbox)return [];
  const urls = [];
  const tpl = IGN('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', 'image/png');
  for (let z = 12; z <= 17; z++) {
    const t1 = geo.project([S.bbox.n, S.bbox.w], z).divideBy(256).floor();
    const t2 = geo.project([S.bbox.s, S.bbox.e], z).divideBy(256).floor();
    for (let x = t1.x; x <= t2.x; x++) for (let y = t1.y; y <= t2.y; y++) urls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  }
  return urls;
}
async function downloadTiles(urls){
  const cache = await caches.open('op26-tiles');
  let done = 0, fail = 0;
  busy(`Fonds hors ligne : 0 / ${urls.length}`);
  const queue = urls.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const u = queue.shift();
      try {
        if (!(await cache.match(u))) {
          const r = await fetch(u, { mode: 'cors' });
          if (r.ok) await cache.put(u, r); else fail++;
        }
      } catch { fail++; }
      done++;
      if (done % 20 === 0) busy(`Fonds hors ligne : ${done} / ${urls.length}`);
    }
  }));
  busy(null);
  toast(`${urls.length - fail} tuiles en cache${fail ? `, ${fail} échecs` : ''}`);
  await checkReady2();
}

// ---------------------------------------------------------------- 2. PHOTO + CALAGE
async function setPhotoBlob(blob, w, h) {
  if (photoURL) URL.revokeObjectURL(photoURL);
  photoURL = URL.createObjectURL(blob);
  if (photoLayer) photo.removeLayer(photoLayer);
  const bounds = L.latLngBounds([[-h, 0], [0, w]]);
  photoLayer = L.imageOverlay(photoURL, bounds).addTo(photo);
  photo.setMaxBounds(bounds.pad(0.5));
  photo.fitBounds(bounds);
  if (overlay && geo.hasLayer(overlay)) geo.removeLayer(overlay);
  overlay = new ProjectiveImage();
  Object.assign(overlay, { url: photoURL, w, h, opacity: S.opacity });
}

async function loadImage(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const MAX = 4096;
  const k = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
  return { blob, w, h };
}

const onPhotoFile = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  busy('Chargement de la photo…');
  try {
    const { blob, w, h } = await loadImage(f);
    await idbSet('photo', blob);
    const hadData = S.cal.length || S.controls.some(onSheet);
    S.photo = { w, h };
    S.cal = []; S.plan = null;
    S.race = { startTime: S.race.startTime, visited: [], target: null }; currentLeg = null;
    S.controls = S.controls.filter((c) => !onSheet(c));
    if (S.start && onSheet(S.start)) S.start = null;
    if (S.finish && onSheet(S.finish)) S.finish = null;
    S.forbidComps = []; S.forbidManual = []; forbidAuto = null; makeForbidOverlay();
    await idbSet('forbidAuto', null);
    H = Hinv = null;
    save();
    await setPhotoBlob(blob, w, h);
    refreshLayers();
    renderSheets();
    toast(hadData ? 'Nouvelle photo : calage et balises de cette feuille remis à zéro' : 'Photo chargée');
  } catch (err) {
    toast('Photo illisible : ' + err.message, 5000);
  } finally {
    busy(null);
    e.target.value = '';
  }
};
$('#filePhoto').addEventListener('change', onPhotoFile);
$('#fileGallery').addEventListener('change', onPhotoFile);

function recomputeH() {
  H = Hinv = null;
  const real = S.cal.filter((c) => !c.v);
  const used = real.length >= 4 ? real : S.cal;
  if (used.length >= 2) {
    ensureProj();
    try {
      const t = computeTransform(used.map((c) => c.img), used.map((c) => proj.toXY(c.geo[0], c.geo[1])));
      H = t.H; Hinv = t.Hinv;
      S._res = t.residuals; S._rms = t.rms; S._kind = t.kind;
    } catch (err) {
      S._res = null;
      toast(err.message);
    }
  }
  if (overlay) overlay._update && overlay._map && overlay._update();
}

const calIcon = (n, pend) => L.divIcon({ className: '', html: `<div class="mk mk-cal${pend ? ' pending' : ''}">${n}</div>`, iconSize: [22, 22] });
function drawCal() {
  S.cal.forEach((c, i) => {
    if (c.v) return;
    const mi = L.marker(imgToLL(c.img), { icon: calIcon(i + 1), draggable: true }).addTo(calImgLayer);
    mi.on('drag', () => { c.img = llToImg(mi.getLatLng()); liveCal(); });
    mi.on('dragend', () => { c.img = llToImg(mi.getLatLng()); afterCal(); });
    const mg = L.marker(c.geo, { icon: calIcon(i + 1), draggable: true }).addTo(calGeoLayer);
    mg.on('drag', () => { const ll = mg.getLatLng(); c.geo = [ll.lat, ll.lng]; liveCal(); });
    mg.on('dragend', () => { const ll = mg.getLatLng(); c.geo = [ll.lat, ll.lng]; afterCal(); });
  });
  if (pendingCal) L.marker(imgToLL(pendingCal), { icon: calIcon(S.cal.length + 1, true) }).addTo(calImgLayer);
}
// pendant un glisser : on recale la superposition en direct (sans tout redessiner)
let liveT = 0;
function liveCal() {
  const now = performance.now();
  if (now - liveT < 60) return;
  liveT = now;
  recomputeH();
  if (overlay && H) {
    if (!geo.hasLayer(overlay)) overlay.addTo(geo);
    overlay._update();
  }
  updateInfos();
}

function afterCal() {
  recomputeH();
  save();
  refreshLayers();
  applyForbiddenSoon();
}

photo.on('click', (e) => {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  if (currentTab === 'calage') {
    if (knownCal) {
      const img = llToImg(e.latlng), k = knownCal, g = getFixed()[k];
      knownCal = null; showKnown();
      if (!g) return;
      ensureProj();
      S[k] = { img, sheet: SH() };
      addCalPair(img, L.latLng(g[0], g[1]));
      toast(k === 'start' ? 'Départ calé ✓' : 'Arrivée calée ✓', 2500);
      return;
    }
    pendingCal = llToImg(e.latlng);
    refreshLayers();
    if (H) { const ll = imgToGeo(pendingCal); geo.setView(ll, Math.max(geo.getZoom(), 16), { animate: false }); }
    toast(H ? 'La carte est centrée sur la position estimée : touche le repère exact' : 'Maintenant touche le même endroit sur la carte (en bas)');
  } else if (currentTab === 'balises') {
    const p = llToImg(e.latlng);
    if (tool === 'fzone' || tool === 'froute') addDraftPoint(p);
    else if (tool === 'fpass') { S.forbidManual.push({ id: 'p' + Date.now().toString(36), kind: 'pass', type: F_OFF, img: [p] }); save(); applyForbiddenNow(); refreshLayers(); toast('Passage ajouté : la route interdite se franchit ici'); }
    else if (tool === 'fedit') toggleForbidAt(p);
    else addControlAt(p);
  }
});
geo.on('click', (e) => {
  if (currentTab === 'course' && simOn) return setSimPos(e.latlng.lat, e.latlng.lng);
  if (currentTab !== 'calage' || sim) return;
  if (!pendingCal) return toast('Touche d’abord un repère sur la photo (en haut), ou utilise 🎯 Viser');
  addCalPair(pendingCal, e.latlng);
});
function addCalPair(img, ll) {
  ensureProj();
  S.cal.push({ img, geo: [ll.lat, ll.lng] });
  pendingCal = null;
  afterCal();
  if (S.cal.filter((c) => !c.v).length === 2 && !S.cal.some((c) => c.fit)) {
    if (gridInfo) setTimeout(() => runAutoFit(true), 100);
    else toast('Calage rapide fait. Télécharge la zone (onglet 1) pour que l’appli ajuste la photo toute seule sur les routes.', 5000);
  }
}

// ✨ Ajustement automatique sur les routes et chemins OSM
const FIT_CLASSES = new Set([C.ROAD_BIG, C.ROAD_SMALL, C.PATH, C.MOTORWAY, C.BUILDING, C.FENCE, C.FORBIDDEN_ROUTE]);
let fitDist = null, fitDistFor = null;
async function runAutoFit(auto) {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  if (!H) return toast('Pose d’abord 2 points de calage (ou 🖐 Superposer)');
  if (!gridInfo) return toast('Télécharge d’abord la zone (onglet 1)');
  busy('Ajustement de la photo sur les routes et chemins…');
  await new Promise((r) => setTimeout(r, 50));
  try {
    if (fitDistFor !== gridInfo) { fitDist = roadDistance(gridInfo, FIT_CLASSES, 150); fitDistFor = gridInfo; }
    const blob = await idbGet('photo');
    const bmp = await createImageBitmap(blob);
    const AW = Math.min(1400, S.photo.w), scale = AW / S.photo.w;
    const w = AW, h = Math.round(S.photo.h * scale);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, w, h);
    const pts = darkLinePoints(ctx.getImageData(0, 0, w, h).data, w, h, 5000).map(([x, y]) => [x / scale, y / scale]);
    if (pts.length < 200) throw new Error('pas assez de traits noirs sur la photo');
    const anchors = S.cal.filter((c) => !c.v).map((c) => ({ img: c.img, xy: proj.toXY(c.geo[0], c.geo[1]) }));
    const r = autoFit(pts, H, gridInfo, fitDist, anchors, { size: S.photo, maxM: 120 });
    const gain = r.before - r.after;
    if (gain < 0.3) { if (!auto) toast(`Déjà bien calé (écart moyen aux routes ${r.after.toFixed(0)} m)`); return; }
    const { w: pw, h: ph } = S.photo;
    const virt = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.5, 0.5], [0.5, 0.1], [0.5, 0.9], [0.1, 0.5], [0.9, 0.5]].map(([u, v]) => {
      const img = [u * pw, v * ph];
      return { img, geo: xyToLL(applyH(r.H, img)), v: true, fit: true };
    });
    S.cal = [...S.cal.filter((c) => !c.v), ...virt];
    afterCal();
    toast(`Photo ajustée sur les routes ✓ (écart moyen ${r.before.toFixed(0)} → ${r.after.toFixed(0)} m). Vérifie avec la transparence ; ↶ annule.`, 6000);
  } catch (err) {
    toast('Ajustement impossible : ' + err.message, 4000);
  } finally {
    busy(null);
  }
}

// Viseur : on vise au centre de la photo, puis au centre de la carte (le doigt ne cache rien)
$('#btnAim').addEventListener('click', () => {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  if (!pendingCal) {
    pendingCal = llToImg(photo.getCenter());
    refreshLayers();
    if (H) syncGeoToPhoto(true);
    toast(H ? 'Ajuste la carte (en bas) sous le viseur, puis 🎯 Viser' : 'Place maintenant le viseur de la carte (en bas) au même endroit, puis 🎯 Viser', 3500);
  } else {
    addCalPair(pendingCal, geo.getCenter());
  }
});

// Au départ, on est sur le triangle : la position GPS donne un point de calage
$('#btnHere').addEventListener('click', () => {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  if (!gps) return toast('Pas encore de position GPS');
  if (gps.acc > 25) toast(`GPS peu précis (±${Math.round(gps.acc)} m)`);
  const st = S.start && onSheet(S.start) ? S.start.img : null;
  const img = pendingCal || st || llToImg(photo.getCenter());
  addCalPair(img, L.latLng(gps.lat, gps.lon));
  toast('Point GPS ajouté sur ' + (pendingCal ? 'le point visé' : st ? 'le triangle de départ' : 'le centre du viseur'));
});

// La carte suit la photo (même centre, même échelle) dès qu'un calage existe
let syncing = false;
function syncGeoToPhoto(force) {
  if (!H || currentTab !== 'calage' || (!force && !$('#chkSync').checked) || syncing) return;
  syncing = true;
  const c = llToImg(photo.getCenter());
  const ll = imgToGeo(c);
  const mPerScreenPx = mPerPhotoPx() / Math.pow(2, photo.getZoom());
  const z = Math.log2((156543.03 * Math.cos((ll.lat * Math.PI) / 180)) / mPerScreenPx);
  geo.setView(ll, Math.max(10, Math.min(19, Math.round(z * 4) / 4)), { animate: false });
  setTimeout(() => (syncing = false), 50);
}
photo.on('moveend zoomend', () => syncGeoToPhoto(false));

$('#rngOpacityCal').addEventListener('input', (e) => {
  S.opacity = parseFloat(e.target.value);
  $('#rngOpacity').value = S.opacity;
  overlay && overlay.setOpacity(S.opacity);
  save();
});

$('#btnCalUndo').addEventListener('click', () => {
  if (pendingCal) pendingCal = null;
  else if (S.cal.some((c) => c.fit)) S.cal = S.cal.filter((c) => !c.fit);
  else S.cal.pop();
  afterCal();
});
$('#btnCalClear').addEventListener('click', () => {
  if (!S.cal.length) return;
  S.cal = []; pendingCal = null;
  afterCal();
});


// ---------------------------------------------------------------- 2b. SUPERPOSER (calage en un geste)
// La photo transparente est posée sur la carte ; un doigt la déplace, deux doigts la tournent
// et la mettent à l'échelle. Validation = points de calage virtuels, affinables ensuite.
let sim = null; // {tx, ty, s, th, cx, cy}
const gestureEl = L.DomUtil.create('div', 'gesture', geo.getContainer());
L.DomEvent.disableClickPropagation(gestureEl);
L.DomEvent.disableScrollPropagation(gestureEl);

function simToH(q) {
  const c = Math.cos(q.th), n = Math.sin(q.th), s = q.s;
  return [s * c, s * n, q.tx - s * c * q.cx - s * n * q.cy, s * n, -s * c, q.ty - s * n * q.cx + s * c * q.cy, 0, 0, 1];
}
function applySim() {
  H = simToH(sim);
  Hinv = invH(H);
  if (overlay) { if (!geo.hasLayer(overlay)) overlay.addTo(geo); overlay._update(); }
}
function invH(M) {
  const [a, b, c, d, e, f, g, h, i] = M;
  const A = e * i - f * h, B = -(d * i - f * g), Cc = d * h - e * g, det = a * A + b * B + c * Cc;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), Cc, -(a * h - b * g), a * e - b * d].map((v) => v / det);
}

function startAlign() {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  ensureProj();
  const cx = S.photo.w / 2, cy = S.photo.h / 2;
  if (H) {
    // on part du calage actuel
    const o = applyH(H, [cx, cy]), e = applyH(H, [cx + 100, cy]);
    sim = { tx: o[0], ty: o[1], s: Math.hypot(e[0] - o[0], e[1] - o[1]) / 100, th: Math.atan2(e[1] - o[1], e[0] - o[0]), cx, cy };
  } else {
    // carte A3 au 1/10 000 ≈ 4,2 km sur sa grande longueur ; la photo la cadre à ~90 %
    const s = 4200 / Math.max(S.photo.w, S.photo.h);
    const at = gps ? proj.toXY(gps.lat, gps.lon) : llToXY(geo.getCenter());
    sim = { tx: at[0], ty: at[1], s, th: 0, cx, cy };
    if (gps && S.start && onSheet(S.start)) {
      // le triangle de départ sous la position GPS
      const p = [S.start.img[0] - cx, S.start.img[1] - cy];
      sim.tx = at[0] - s * p[0]; sim.ty = at[1] + s * p[1];
    }
  }
  $('#tab-calage').classList.add('aligning');
  $('#alignBar').style.display = '';
  $('#alignNav').style.display = '';
  $('#calBar').style.display = 'none';
  gestureEl.classList.add('on');
  geo.dragging.disable(); geo.touchZoom.disable(); geo.scrollWheelZoom.disable(); geo.doubleClickZoom.disable();
  if (S.opacity > 0.75 || S.opacity < 0.3) { S.opacity = 0.55; overlay && overlay.setOpacity(S.opacity); $('#rngOpacityCal').value = S.opacity; }
  setTimeout(() => {
    geo.invalidateSize();
    applySim();
    const ll = xyToLL([sim.tx, sim.ty]);
    const span = sim.s * Math.max(S.photo.w, S.photo.h);
    const z = Math.log2((156543.03 * Math.cos((ll[0] * Math.PI) / 180) * geo.getSize().x) / (span * 1.1));
    geo.setView(ll, Math.max(11, Math.min(17, Math.floor(z))), { animate: false });
    overlay && overlay._update();
  }, 50);
  $('#calInfo').innerHTML = 'Un doigt : déplacer la photo. Deux doigts : tourner et ajuster la taille. Aligne les chemins et routes, puis ✓ Valider. Les boutons tournent d’un quart de tour. Pour bouger la carte de fond : ＋ / － et les flèches.';
}

function endAlign(validate) {
  $('#tab-calage').classList.remove('aligning');
  $('#alignBar').style.display = 'none';
  $('#alignNav').style.display = 'none';
  $('#calBar').style.display = '';
  gestureEl.classList.remove('on');
  geo.dragging.enable(); geo.touchZoom.enable(); geo.scrollWheelZoom.enable(); geo.doubleClickZoom.enable();
  if (validate && sim) {
    const Hs = simToH(sim);
    const { w, h } = S.photo;
    const virt = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.5, 0.5]].map(([u, v]) => {
      const img = [u * w, v * h];
      const ll = xyToLL(applyH(Hs, img));
      return { img, geo: ll, v: true };
    });
    S.cal = [...S.cal.filter((c) => !c.v), ...virt];
    sim = null;
    afterCal();
    if (gridInfo) setTimeout(() => runAutoFit(true), 100);
    else toast('Calage fait. Pour l’affiner, ajoute 2 ou 3 vrais points (🎯 Viser) là où ça décale.', 4500);
  } else {
    sim = null;
    recomputeH();
    refreshLayers();
  }
  setTimeout(() => { geo.invalidateSize(); photo.invalidateSize(); }, 50);
}

// gestes
const pts = new Map();
const toXYc = (e) => {
  const r = geo.getContainer().getBoundingClientRect();
  return llToXY(geo.containerPointToLatLng([e.clientX - r.left, e.clientY - r.top]));
};
let gPrev = null;
function gestureState() {
  const a = [...pts.values()];
  if (a.length === 1) return { n: 1, p: a[0] };
  if (a.length >= 2) return { n: 2, p1: a[0], p2: a[1] };
  return null;
}
gestureEl.addEventListener('pointerdown', (e) => { gestureEl.setPointerCapture(e.pointerId); pts.set(e.pointerId, toXYc(e)); gPrev = gestureState(); });
gestureEl.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId) || !sim) return;
  pts.set(e.pointerId, toXYc(e));
  const cur = gestureState();
  if (!cur || !gPrev || cur.n !== gPrev.n) { gPrev = cur; return; }
  if (cur.n === 1) {
    sim.tx += cur.p[0] - gPrev.p[0];
    sim.ty += cur.p[1] - gPrev.p[1];
  } else {
    const vp = [gPrev.p2[0] - gPrev.p1[0], gPrev.p2[1] - gPrev.p1[1]], vn = [cur.p2[0] - cur.p1[0], cur.p2[1] - cur.p1[1]];
    const lp = Math.hypot(...vp), ln = Math.hypot(...vn);
    if (lp > 1 && ln > 1) {
      const k = ln / lp, dth = Math.atan2(vn[1], vn[0]) - Math.atan2(vp[1], vp[0]);
      const mp = [(gPrev.p1[0] + gPrev.p2[0]) / 2, (gPrev.p1[1] + gPrev.p2[1]) / 2], mn = [(cur.p1[0] + cur.p2[0]) / 2, (cur.p1[1] + cur.p2[1]) / 2];
      rotateScaleAbout(mp, mn, k, dth);
    }
  }
  gPrev = cur;
  requestAnimationFrame(applySim);
});
const gEnd = (e) => { pts.delete(e.pointerId); gPrev = gestureState(); };
gestureEl.addEventListener('pointerup', gEnd);
gestureEl.addEventListener('pointercancel', gEnd);
// molette (ordinateur) : zoom de la photo, Maj+molette : rotation
gestureEl.addEventListener('wheel', (e) => {
  if (!sim) return;
  e.preventDefault();
  const m = toXYc(e);
  if (e.shiftKey) rotateScaleAbout(m, m, 1, (e.deltaY > 0 ? 1 : -1) * 0.01);
  else rotateScaleAbout(m, m, e.deltaY > 0 ? 0.98 : 1.02, 0);
  applySim();
}, { passive: false });

function rotateScaleAbout(mp, mn, k, dth) {
  const c = Math.cos(dth), n = Math.sin(dth);
  const dx = sim.tx - mp[0], dy = sim.ty - mp[1];
  sim.tx = mn[0] + k * (c * dx - n * dy);
  sim.ty = mn[1] + k * (n * dx + c * dy);
  sim.s *= k;
  sim.th += dth;
}
const rotView = (deg) => { if (!sim) return; const m = llToXY(geo.getCenter()); rotateScaleAbout(m, m, 1, (deg * Math.PI) / 180); applySim(); };
$('#alRotL').addEventListener('click', () => rotView(90));
$('#alRotR').addEventListener('click', () => rotView(-90));
$('#alFineL').addEventListener('click', () => rotView(2));
$('#alFineR').addEventListener('click', () => rotView(-2));
$('#alOk').addEventListener('click', () => endAlign(true));
$('#btnFit').addEventListener('click', () => runAutoFit(false));
// déplacer / zoomer la carte de fond pendant la superposition (les doigts restent pour la photo)
const navFond = (fn) => () => { fn(); setTimeout(() => overlay && overlay._update(), 300); };
$('#anIn').addEventListener('click', navFond(() => geo.zoomIn(1)));
$('#anOut').addEventListener('click', navFond(() => geo.zoomOut(1)));
const panStep = (dx, dy) => navFond(() => { const sz = geo.getSize(); geo.panBy([dx * sz.x * 0.33, dy * sz.y * 0.33]); });
$('#anL').addEventListener('click', panStep(-1, 0));
$('#anR').addEventListener('click', panStep(1, 0));
$('#anU').addEventListener('click', panStep(0, -1));
$('#anD').addEventListener('click', panStep(0, 1));
$('#btnAlign').addEventListener('click', startAlign);

// ---------------------------------------------------------------- 3. BALISES
let tool = 'c1', editing = null;
$$('#ctlTools button, #forbidTools button[data-tool]').forEach((b) =>
  b.addEventListener('click', () => {
    if (draft && draft.pts.length) finishDraft();
    tool = b.dataset.tool;
    $$('#ctlTools button, #forbidTools button[data-tool]').forEach((x) => x.classList.toggle('sel', x === b));
    if (tool === 'fzone' || tool === 'froute') toast(tool === 'fzone' ? 'Touche les sommets de la zone interdite, puis Terminer' : 'Touche les points le long de la route interdite, puis Terminer', 3500);
    if (tool === 'fpass') toast('Touche chaque passage conseillé )( sur une route interdite', 3500);
    if (tool === 'fedit') toast('Touche une zone ou une route pour changer son type (zone → route → ignoré)', 3500);
  })
);
const nextNum = () => Math.max(30, ...S.controls.map((c) => c.num || 0)) + 1;
function addControlAt(img) {
  if (tool === 'pan') return;
  // pavé encore ouvert : on valide la balise en cours avant d'en poser une autre
  if (editing && !$('#ctlEdit').classList.contains('hidden')) {
    $('#ctlOk').click();
    if (editing) return;
  }
  if (tool === 'start') S.start = { img, sheet: SH() };
  else if (tool === 'finish') S.finish = { img, sheet: SH() };
  else {
    const c = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), num: nextNum(), score: tool === 'c5' ? 5 : 1, img, sheet: SH() };
    S.controls.push(c);
    openEdit(c, true);
  }
  S.plan = null;
  save();
  refreshLayers();
}
// pavé numérique : un toucher sur la carte crée la balise, on tape son numéro, ✓, et on passe à la suivante
let kpNew = false, kpScore = 1;
function openEdit(c, isNew = false) {
  editing = c;
  kpNew = isNew;
  kpScore = c.score;
  $('#ctlEdit').classList.remove('hidden');
  $('#ctlNum').value = isNew ? '' : String(c.num);
  kpShowScore();
}
function kpShowScore() {
  $('#kpS1').classList.toggle('sel', kpScore === 1);
  $('#kpS5').classList.toggle('sel', kpScore === 5);
}
function closeEdit() {
  editing = null;
  $('#ctlEdit').classList.add('hidden');
  S.plan = null;
  save();
  refreshLayers();
}
$$('#ctlEdit [data-k]').forEach((b) => b.addEventListener('click', () => {
  const f = $('#ctlNum');
  if (b.dataset.k === 'back') f.value = f.value.slice(0, -1);
  else if (f.value.length < 3) f.value += b.dataset.k;
}));
$('#kpS1').addEventListener('click', () => { kpScore = 1; kpShowScore(); });
$('#kpS5').addEventListener('click', () => { kpScore = 5; kpShowScore(); });
$('#ctlOk').addEventListener('click', () => {
  if (!editing) return;
  const n = parseInt($('#ctlNum').value, 10);
  if (n) {
    const dup = S.controls.find((c) => c !== editing && c.num === n && c.sheet === editing.sheet);
    if (dup) return toast(`La balise ${n} est déjà posée sur cette carte`);
    editing.num = n;
  }
  editing.score = kpScore;
  closeEdit();
});
$('#ctlDel').addEventListener('click', () => {
  if (!editing) return;
  S.controls = S.controls.filter((c) => c !== editing);
  closeEdit();
});
$('#ctlCancel').addEventListener('click', () => {
  if (!editing) return;
  if (kpNew) S.controls = S.controls.filter((c) => c !== editing);
  closeEdit();
});
// clavier physique (ordinateur)
document.addEventListener('keydown', (e) => {
  if (!editing || $('#ctlEdit').classList.contains('hidden')) return;
  if (/^[0-9]$/.test(e.key)) $(`#ctlEdit [data-k="${e.key}"]`).click();
  else if (e.key === 'Backspace') $('#ctlEdit [data-k="back"]').click();
  else if (e.key === 'Enter') $('#ctlOk').click();
  else if (e.key === 'Escape') $('#ctlCancel').click();
});

function ctlIcon(c, extra = '') {
  return L.divIcon({ className: '', html: `<div class="mk mk-ctl${c.score === 5 ? ' five' : ''}${extra}">${c.num}</div>`, iconSize: c.score === 5 ? [34, 34] : [30, 30] });
}
const startIcon = L.divIcon({ className: '', html: '<div class="mk-start"></div>', iconSize: [30, 26], iconAnchor: [15, 17] });
const finishIcon = L.divIcon({ className: '', html: '<div class="mk mk-finish"></div>', iconSize: [30, 30] });

function drawCtlImg() {
  drawForbidImg();
  const draggable = currentTab === 'balises' && !tool.startsWith('f');
  // balises de cette feuille, et celles des autres feuilles projetées dessus (en pâle)
  const moveTo = (c, m) => { c.img = llToImg(m.getLatLng()); c.sheet = SH(); S.plan = null; save(); refreshLayers(); };
  for (const c of PC()) {
    const p = cImg(c);
    if (!p) continue;
    const m = L.marker(imgToLL(p), { icon: ctlIcon(c, onSheet(c) ? '' : ' other'), draggable }).addTo(ctlImgLayer);
    m.on('click', () => currentTab === 'balises' && openEdit(c));
    m.on('dragend', () => moveTo(c, m));
  }
  for (const [o, icon] of [[S.start, startIcon], [S.finish, finishIcon]]) {
    const p = cImg(o);
    if (!p) continue;
    const m = L.marker(imgToLL(p), { icon, draggable, opacity: onSheet(o) ? 1 : 0.55 }).addTo(ctlImgLayer);
    m.on('dragend', () => moveTo(o, m));
  }
}

function drawCtlGeo() {
  ctlGeoLayer.clearLayers();
  if (!proj || !(currentTab === 'plan' || currentTab === 'course' || currentTab === 'calage')) return;
  const inPlan = new Set(S.plan ? S.plan.order : []);
  const visited = new Set(S.race.visited);
  for (const c of PC()) {
    const ll = cLL(c);
    if (!ll) continue;
    let extra = '';
    if (visited.has(c.id)) extra += ' done';
    if (S.plan && !inPlan.has(c.id)) extra += ' skip';
    if (c.id === S.race.target && currentTab === 'course') extra += ' next';
    const m = L.marker(ll, { icon: ctlIcon(c, extra) }).addTo(ctlGeoLayer);
    const pick = () => {
      S.race.target = c.id;
      currentLeg = null;
      save();
      refreshLayers();
      $('#btnGo').click();
    };
    m.on('click', () => {
      if (currentTab === 'troncon') return segTo(c.id);
      if (currentTab !== 'course') return;
      if (mapLocked) return toast('Carte verrouillée 🔒 : utilise ◀ ▶, appuie longtemps sur une balise, ou touche 🔒 pour déverrouiller', 3500);
      pick();
    });
    m.on('contextmenu', () => { if (currentTab === 'course') { navigator.vibrate && navigator.vibrate(60); pick(); } });
  }
  if (cLL(S.start)) L.marker(cLL(S.start), { icon: startIcon, interactive: false }).addTo(ctlGeoLayer);
  if (cLL(S.finish)) L.marker(cLL(S.finish), { icon: finishIcon, interactive: false }).addTo(ctlGeoLayer);
}


// ---------------------------------------------------------------- 3b. INTERDITS
let forbidAuto = null; // {labels, raw1, w, h, scale}
let forbidOverlay = null, draft = null;
const forbidImgLayer = L.layerGroup().addTo(photo);
const F_LABEL = ['ignoré', 'zone interdite', 'route interdite'];

function mPerPhotoPx() {
  const c = [S.photo.w / 2, S.photo.h / 2];
  return distXY(imgToXY(c), imgToXY([c[0] + 10, c[1]])) / 10;
}

$('#btnDetect').addEventListener('click', () => runDetect(false));
// lancée toute seule à la première ouverture de l'onglet Balises une fois la carte calée
function autoDetect() {
  if (!S.photo || !H || forbidAuto || runDetect.running) return;
  setTimeout(() => runDetect(true), 300);
}
async function runDetect(auto) {
  if (!S.photo) return toast('Prends d’abord la photo du plan');
  if (!H) return toast('Cale d’abord la photo (onglet 2)');
  runDetect.running = true;
  busy('Lecture automatique des zones et voies interdites (≈ 10 s)…');
  await new Promise((r) => setTimeout(r, 50));
  try {
    const blob = await idbGet('photo');
    const bmp = await createImageBitmap(blob);
    const AW = Math.min(1400, S.photo.w);
    const scale = AW / S.photo.w;
    const w = AW, h = Math.round(S.photo.h * scale);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const mPerPx = mPerPhotoPx() / scale;
    const exclude = [
      ...S.controls.map(cImg).filter(Boolean).map((p) => ({ x: p[0] * scale, y: p[1] * scale, rM: 45 })),
      ...[S.start, S.finish].map(cImg).filter(Boolean).map((p) => ({ x: p[0] * scale, y: p[1] * scale, rM: 55 })),
    ];
    const res = detectForbidden(rgba, w, h, { mPerPx, exclude });
    // numéros de balises et petits textes violets près des postes : ignorés
    const ctlXY = S.controls.map(cImg).filter(Boolean).map((p) => [p[0] * scale, p[1] * scale]);
    for (const c of res.comps) {
      if (c.type === F_OFF) continue;
      const near = ctlXY.some((p) => Math.hypot(p[0] - c.cx, p[1] - c.cy) * mPerPx < 120);
      if (near && c.sizeM < 150) c.type = c.auto = F_OFF;
    }
    forbidAuto = { labels: res.labels, raw1: res.raw1, w, h, scale };
    await idbSet('forbidAuto', forbidAuto);
    S.forbidComps = res.comps.filter((c) => c.type !== F_OFF || c.sizeM >= 60).map((c) => ({ id: c.id, type: c.type, auto: c.auto, cx: c.cx, cy: c.cy, sizeM: c.sizeM }));
    save();
    makeForbidOverlay();
    await applyForbiddenNow();
    const nz = S.forbidComps.filter((c) => c.type === F_ZONE).length, nr = S.forbidComps.filter((c) => c.type === F_ROUTE).length;
    toast(`Interdits lus sur la photo : ${nz} zone(s) et ${nr} voie(s). Touche ✎ puis l’élément pour corriger une erreur.`, 7000);
  } catch (err) {
    toast('Erreur d’analyse : ' + err.message, 5000);
  } finally {
    runDetect.running = false;
    busy(null);
    refreshLayers();
  }
}

function makeForbidOverlay() {
  if (forbidOverlay) { photo.removeLayer(forbidOverlay); forbidOverlay = null; }
  if (!forbidAuto || !S.photo) return;
  const { labels, raw1, w, h } = forbidAuto;
  const types = new Uint8Array(65536).fill(255);
  for (const c of S.forbidComps) types[c.id] = c.type;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const im = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const id = labels[i];
    if (!id) continue;
    const t = types[id];
    const o = i * 4;
    if (t === F_ZONE) { im.data[o] = 255; im.data[o + 3] = 110; }
    else if (t === F_ROUTE && raw1[i]) { im.data[o] = 255; im.data[o + 1] = 150; im.data[o + 3] = 230; }
    else if (t === F_OFF) { im.data[o] = 120; im.data[o + 1] = 120; im.data[o + 2] = 120; im.data[o + 3] = 50; }
  }
  ctx.putImageData(im, 0, 0);
  forbidOverlay = L.imageOverlay(cv.toDataURL(), [[-S.photo.h, 0], [0, S.photo.w]], { interactive: false });
  if (currentTab === 'balises') forbidOverlay.addTo(photo);
}

function drawForbidImg() {
  forbidImgLayer.clearLayers();
  if (forbidOverlay) {
    const want = currentTab === 'balises';
    if (want && !photo.hasLayer(forbidOverlay)) forbidOverlay.addTo(photo);
    if (!want && photo.hasLayer(forbidOverlay)) photo.removeLayer(forbidOverlay);
  }
  if (currentTab !== 'balises') return;
  const style = (t) => ({ color: t === F_ZONE ? '#ff0000' : t === F_ROUTE ? '#ff9800' : '#888', weight: t === F_ROUTE ? 5 : 3, fillOpacity: 0.3, dashArray: t === F_OFF ? '4 6' : null, interactive: false });
  for (const m of S.forbidManual) {
    const lls = m.img.map(imgToLL);
    if (m.kind === 'pass') {
      L.marker(lls[0], { icon: L.divIcon({ className: '', html: '<div style="color:#3fb950;font-weight:900;font-size:18px;text-shadow:0 0 3px #000">)(</div>', iconSize: [20, 20] }), interactive: false }).addTo(forbidImgLayer);
      continue;
    }
    (m.kind === 'poly' ? L.polygon(lls, style(m.type)) : L.polyline(lls, style(m.type))).addTo(forbidImgLayer);
  }
  if (draft) {
    const lls = draft.pts.map(imgToLL);
    const st = { ...style(draft.kind === 'poly' ? F_ZONE : F_ROUTE), dashArray: '6 4' };
    (draft.kind === 'poly' && lls.length >= 3 ? L.polygon(lls, st) : L.polyline(lls, st)).addTo(forbidImgLayer);
    lls.forEach((ll) => L.circleMarker(ll, { radius: 4, color: '#fff', interactive: false }).addTo(forbidImgLayer));
  }
}

function addDraftPoint(p) {
  if (!draft) draft = { kind: tool === 'fzone' ? 'poly' : 'line', pts: [] };
  draft.pts.push(p);
  $('#drawBar').classList.remove('hidden');
  $('#drawInfo').textContent = `${draft.kind === 'poly' ? 'Zone' : 'Route'} : ${draft.pts.length} point(s)`;
  drawForbidImg();
}
function finishDraft() {
  if (draft && draft.pts.length >= (draft.kind === 'poly' ? 3 : 2)) {
    S.forbidManual.push({ id: 'f' + Date.now().toString(36), kind: draft.kind, type: draft.kind === 'poly' ? F_ZONE : F_ROUTE, img: draft.pts });
    save();
    applyForbiddenNow();
  } else if (draft) toast('Pas assez de points : forme annulée');
  draft = null;
  $('#drawBar').classList.add('hidden');
  refreshLayers();
}
$('#drawDone').addEventListener('click', finishDraft);
$('#drawCancel').addEventListener('click', () => { draft = null; $('#drawBar').classList.add('hidden'); refreshLayers(); });

function pointInPoly(p, poly) {
  let ins = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function distSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function toggleForbidAt(p) {
  const tol = 25 / Math.pow(2, photo.getZoom()); // ~25 px écran
  // formes dessinées à la main : zone → supprimée ; route → infranchissable → supprimée
  for (let k = S.forbidManual.length - 1; k >= 0; k--) {
    const m = S.forbidManual[k];
    const hit = m.kind === 'pass' ? Math.hypot(p[0] - m.img[0][0], p[1] - m.img[0][1]) < tol * 1.5 : m.kind === 'poly' ? pointInPoly(p, m.img) : m.img.some((q, i) => i > 0 && distSeg(p, m.img[i - 1], q) < tol);
    if (!hit) continue;
    if (m.kind === 'line' && m.type === F_ROUTE) { m.type = F_ZONE; toast('Trait infranchissable'); }
    else { S.forbidManual.splice(k, 1); toast('Forme supprimée'); }
    save(); applyForbiddenNow(); refreshLayers();
    return;
  }
  if (forbidAuto) {
    const { labels, w, h, scale } = forbidAuto;
    const x = Math.round(p[0] * scale), y = Math.round(p[1] * scale);
    let id = 0;
    const r = Math.max(1, Math.round(tol * scale));
    for (let dy = -r; dy <= r && !id; dy++) for (let dx = -r; dx <= r && !id; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) id = labels[yy * w + xx];
    }
    const c = id && S.forbidComps.find((q) => q.id === id);
    if (c) {
      c.type = c.type === F_ZONE ? F_ROUTE : c.type === F_ROUTE ? F_OFF : F_ZONE;
      toast('→ ' + F_LABEL[c.type]);
      save(); makeForbidOverlay(); applyForbiddenNow(); refreshLayers();
      return;
    }
  }
  toast('Rien à modifier ici');
}

let forbidTimer = null;
function applyForbiddenSoon() { clearTimeout(forbidTimer); forbidTimer = setTimeout(applyForbiddenNow, 600); }
// interdits de la feuille active, prêts pour le calcul (coordonnées terrain)
function bakeForbid() {
  if (!H) return null;
  let auto = null;
  if (forbidAuto) {
    const types = new Uint8Array(65536);
    for (const c of S.forbidComps) types[c.id] = c.type;
    auto = { ...forbidAuto, types };
  }
  const manual = S.forbidManual.map((m) => ({ type: m.type, kind: m.kind, xy: m.img.map(imgToXY) }));
  manual.sort((a, b) => (a.kind === 'pass') - (b.kind === 'pass'));
  // emprise de la carte photographiée : l'itinéraire ne doit pas en sortir
  const { w, h } = S.photo;
  const quad = [[0, 0], [w, 0], [w, h], [0, h]].map(imgToXY);
  return { auto, Hinv, manual, quad };
}
const baked = {}; // interdits des autres feuilles

async function applyForbiddenNow() {
  if (!gridInfo) return;
  const sheets = [bakeForbid(), ...Object.entries(baked).filter(([id]) => id !== SH()).map(([, b]) => b)].filter(Boolean);
  if (!sheets.length && !gridInfo.forbidApplied) return;
  try {
    // Hinv : local XY -> px photo
    const r = await call('forbid', { sheets });
    gridInfo.cls = r.cls;
    gridInfo.forbidApplied = true;
    gridInfo.forbid = r;
    if (S.plan) $('#planInfo').dataset.stale = '1';
    makeGridOverlay();
    updateInfos();
  } catch (err) {
    toast('Interdits : ' + err.message);
  }
}

// ---------------------------------------------------------------- 3c. FEUILLES (A3, A5…)
function sheetList() {
  S.sheets = S.sheets || [];
  if (!S.sheets.some((e) => e.id === SH())) S.sheets.push({ id: SH(), name: 'Carte ' + (S.sheets.length + 1) });
  return S.sheets;
}
function renderSheets() {
  const list = sheetList();
  for (const sel of $$('.selSheet')) {
    sel.innerHTML = list.map((e) => `<option value="${e.id}"${e.id === SH() ? ' selected' : ''}>${e.name}${(e.id === SH() ? S.photo : e.photo) ? '' : ' (sans photo)'}</option>`).join('');
  }
  $$('.sheetBar').forEach((b) => b.classList.toggle('multi', list.length > 1));
}
async function stashActive() {
  const e = sheetList().find((x) => x.id === SH());
  for (const c of [...S.controls, S.start, S.finish]) if (c && !c.sheet) c.sheet = SH();
  syncGeo();
  Object.assign(e, { photo: S.photo, cal: S.cal, forbidComps: S.forbidComps, forbidManual: S.forbidManual });
  await idbSet('photo:' + e.id, (await idbGet('photo')) || null);
  await idbSet('forbidAuto:' + e.id, forbidAuto);
  baked[e.id] = bakeForbid();
  await idbSet('forbidBaked:' + e.id, baked[e.id]);
}
async function activateSheet(id) {
  const e = sheetList().find((x) => x.id === id) || { id };
  S.sheetId = id;
  S.photo = e.photo || null; S.cal = e.cal || []; S.forbidComps = e.forbidComps || []; S.forbidManual = e.forbidManual || [];
  const blob = (await idbGet('photo:' + id)) || null;
  await idbSet('photo', blob);
  forbidAuto = (await idbGet('forbidAuto:' + id)) || null;
  await idbSet('forbidAuto', forbidAuto);
  delete baked[id];
  pendingCal = null;
  if (blob && S.photo) await setPhotoBlob(blob, S.photo.w, S.photo.h);
  else {
    if (photoLayer) { photo.removeLayer(photoLayer); photoLayer = null; }
    if (overlay && geo.hasLayer(overlay)) geo.removeLayer(overlay);
    overlay = null;
  }
  recomputeH();
  makeForbidOverlay();
  save();
  renderSheets();
  refreshLayers();
  updateInfos();
  applyForbiddenNow();
}
async function switchSheet(id) {
  if (id === SH()) return;
  busy('Changement de carte…');
  try { await stashActive(); await activateSheet(id); } finally { busy(null); }
  const e = S.sheets.find((x) => x.id === id);
  toast(e.photo ? `${e.name} : ses balises et celles des autres cartes sont affichées` : `${e.name} : prends sa photo puis cale-la`, 3500);
}
$$('.selSheet').forEach((sel) => sel.addEventListener('change', (ev) => switchSheet(ev.target.value)));
$$('.btnSheetAdd').forEach((b) => b.addEventListener('click', async () => {
  const list = sheetList();
  const id = String(Math.max(0, ...list.map((e) => parseInt(e.id, 10) || 0)) + 1);
  list.push({ id, name: 'Carte ' + (list.length + 1) });
  await switchSheet(id);
}));
$$('.btnSheetDel').forEach((b) => b.addEventListener('click', async () => {
  const list = sheetList();
  const id = SH();
  const e = list.find((x) => x.id === id);
  const nCtl = S.controls.filter((c) => c.sheet === id || !c.sheet).length;
  const last = list.length < 2;
  const msg = `Supprimer « ${e ? e.name : 'cette carte'} » ?\n\nSa photo, son calage, ses interdits${nCtl ? ` et ses ${nCtl} balise(s)` : ''} seront effacés.` + (last ? '\nTu pourras ensuite reprendre une photo.' : '');
  if (!window.confirm(msg)) return;
  busy('Suppression de la carte…');
  try {
    S.controls = S.controls.filter((c) => c.sheet && c.sheet !== id);
    if (S.start && (!S.start.sheet || S.start.sheet === id)) S.start = null;
    if (S.finish && (!S.finish.sheet || S.finish.sheet === id)) S.finish = null;
    S.plan = null;
    delete baked[id];
    for (const k of ['photo:', 'forbidAuto:', 'forbidBaked:']) await idbSet(k + id, null);
    if (last) {
      // seule carte : on la vide
      Object.assign(e, { photo: null, cal: [], forbidComps: [], forbidManual: [] });
      await activateSheet(id);
    } else {
      S.sheets = list.filter((x) => x.id !== id);
      S.sheets.forEach((x, k) => { if (/^Carte \d+$/.test(x.name)) x.name = 'Carte ' + (k + 1); });
      S.sheetId = S.sheets[0].id;
      await activateSheet(S.sheetId);
    }
  } finally { busy(null); }
  toast(last ? 'Carte effacée : reprends une photo' : 'Carte supprimée');
}));

// ---------------------------------------------------------------- 4. PLAN
const finishNode = () => S.finish || S.start;

function bindSettings() {
  const map = [['#setDuration', 'duration', S], ['#setMargin', 'margin', S], ['#setPace', 'pace', S.settings], ['#setCtl', 'controlTime', S.settings], ['#setNight', 'night', S.settings]];
  for (const [sel, key, obj] of map) {
    const el = $(sel);
    el.value = obj[key];
    el.addEventListener('change', () => {
      const val=parseFloat(el.value);
      if(!Number.isFinite(val)||val<(key==='controlTime'?0:key==='margin'?5:0.1)){el.value=obj[key];toast(key==='margin'?'Marge minimale de 5 minutes':'Valeur invalide');return}
      obj[key] = val;
      if (sel === '#setNight') $('#nightVal').textContent = '×' + obj[key];
      save();
    });
  }
  $('#nightVal').textContent = '×' + S.settings.night;
  $('#setPlanMode').value = S.planMode;
  $('#setPlanMode').addEventListener('change', (e) => { S.planMode = e.target.value; save(); });
}

function checkReady(needStart = true) {
  if (!gridInfo) { toast('Télécharge d’abord la zone (onglet 1)'); return false; }
  if (!proj || (!H && !S.controls.some((c) => c.geo))) { toast('Cale d’abord la photo (onglet 2)'); return false; }
  if (needStart && !cXY(S.start)) { toast('Place le départ (onglet 3)'); return false; }
  if (!PC().length) { toast('Place les balises (onglet 3)'); return false; }
  const lost = PC().filter((c) => !cXY(c));
  if (lost.length) { toast(`Balises ${lost.map((c) => c.num).join(', ')} : leur feuille n’est pas calée`, 4000); return false; }
  return true;
}

// Nœuds : 0 = départ, 1 = arrivée, 2.. = balises
async function computeMatrix() {
  const ctl = PC();
  const pts = [cXY(S.start), cXY(finishNode()), ...ctl.map(cXY)];
  const isControl = [false, false, ...ctl.map(() => true)];
  const T = await call('matrix', { points: pts, isControl, settings: S.settings, mode: 'mixte' }, (p) => busy(`Calcul des temps entre balises… ${Math.round(p * 100)} %`));
  return { nodes: ['start', 'finish', ...ctl.map((c) => c.id)], T };
}

async function routeLegs(order, fromXY) {
  // order : ids de balises ; départ = fromXY (ou départ), arrivée = arrivée
  const seq = [fromXY || cXY(S.start), ...order.map((id) => cXY(S.controls.find((c) => c.id === id))), cXY(finishNode())];
  const legs = [];
  for (let k = 1; k < seq.length; k++) {
    busy(`Tracé des itinéraires ${k} / ${seq.length - 1}…`);
    try {
      const r = await call('route', { mode: S.planMode, from: seq[k - 1], to: seq[k], settings: S.settings });
      legs.push({ pts: r.pts.map(xyToLL), min: r.minutes, len: r.lengthM });
    } catch {
      legs.push({ pts: [xyToLL(seq[k - 1]), xyToLL(seq[k])], min: NaN, len: distXY(seq[k - 1], seq[k]) });
    }
  }
  return legs;
}

$('#btnPlan').addEventListener('click', async () => {
  if (!checkReady()) return;
  try {
    busy('Calcul des temps entre balises…');
    const { nodes, T } = await computeMatrix();
    const scores = nodes.map((id) => S.controls.find((c) => c.id === id)?.score || 0);
    busy('Optimisation du circuit…');
    const budget = planBudget();
    if (budget <= 0) throw new Error('l’heure d’arrivée est déjà passée');
    const res = await call('optimize', { T, scores, start: 0, finish: 1, budget, visited: [] });
    const order = res.route.slice(1, -1).map((i) => nodes[i]);
    const legs = await routeLegs(order);
    S.plan = { nodes, T, order, time: res.time, score: res.score, legs };
    delete $('#planInfo').dataset.stale;
    S.race.visited = [];
    S.race.target = order[0] || null;
    save();
    refreshLayers();
    toast(`${res.score} pts en ${fmtMin(res.time)}`);
  } catch (err) {
    toast('Erreur : ' + err.message, 5000);
  } finally {
    busy(null);
  }
});

function drawPlan() {
  if (!S.plan || !S.plan.legs) return;
  S.plan.legs.forEach((l, i) => {
    L.polyline(l.pts, { color: '#f0883e', weight: currentTab === 'course' ? 3 : 4, opacity: 0.85, dashArray: currentTab === 'course' ? '6 6' : null, interactive: false }).addTo(planLayer);
    if (currentTab === 'plan' && l.pts.length > 1) {
      const mid = l.pts[Math.floor(l.pts.length / 2)];
      L.marker(mid, { icon: L.divIcon({ className: '', html: `<div style="color:#f0883e;font-weight:700;text-shadow:0 0 3px #000">${i + 1}</div>`, iconSize: [16, 16] }), interactive: false }).addTo(planLayer);
    }
  });
}

function renderPlanList() {
  const ol = $('#planList');
  ol.innerHTML = '';
  if (!S.plan) { $('#planInfo').innerHTML = ''; return; }
  const visited = new Set(S.race.visited);
  let cum = 0;
  S.plan.order.forEach((id, i) => {
    const c = S.controls.find((x) => x.id === id);
    if (!c) return;
    const leg = S.plan.legs[i];
    cum += leg ? leg.min + S.settings.controlTime : 0;
    const li = document.createElement('li');
    li.className = (visited.has(id) ? 'done ' : '') + (c.score === 5 ? 'five' : '');
    li.textContent = `${c.num} (${c.score} pt${c.score > 1 ? 's' : ''}) · ${leg ? fmtM(leg.len) + ' · ' + fmtMin(leg.min) : ''} · cumul ${fmtMin(cum)}`;
    ol.appendChild(li);
  });
  const last = S.plan.legs[S.plan.order.length];
  if (last) cum += last.min;
  const li = document.createElement('li');
  li.textContent = `Arrivée · ${fmtM(last ? last.len : 0)} · total ${fmtMin(cum)}`;
  ol.appendChild(li);
  const skipped = PC().filter((c) => !S.plan.order.includes(c.id) && !visited.has(c.id));
  const total = PC().reduce((a, c) => a + c.score, 0);
  const dist = S.plan.legs.reduce((a, l) => a + l.len, 0);
  $('#planInfo').innerHTML = `<b>${S.plan.score} / ${total} pts</b> · ${S.plan.order.length} balises · ${fmtM(dist)} · estimé <b>${fmtMin(S.plan.time)}</b> (budget ${Math.round(planBudget())} min)` +
    (skipped.length ? `<br>Laissées : ${skipped.map((c) => c.num + (c.score === 5 ? '★' : '')).join(', ')}` : '');
}

// ---------------------------------------------------------------- 5. COURSE
$$('#modeSeg button').forEach((b) => {
  b.classList.toggle('sel', b.dataset.mode === S.mode);
  b.addEventListener('click', () => {
    S.mode = b.dataset.mode;
    $$('#modeSeg button').forEach((x) => x.classList.toggle('sel', x === b));
    save();
    if (targetCtl()) $('#btnGo').click();
    else toast('Touche d’abord une balise sur la carte : l’itinéraire ' + S.mode + ' se calcule tout seul', 4000);
  });
});

function elapsedMin() {
  return S.race.startTime ? (Date.now() - S.race.startTime) / 60000 : 0;
}
// Temps restant (min) : jusqu'à l'heure d'arrivée saisie, sinon durée moins chrono
function remainingMin() {
  if (S.finishAt) {
    const [hh, mm] = String(S.finishAt).split(':').map(Number);
    if (Number.isFinite(hh) && Number.isFinite(mm)) {
      const t = new Date();
      t.setHours(hh, mm, 0, 0);
      let rem = (t - Date.now()) / 60000;
      if (rem < -12 * 60) rem += 24 * 60; // arrivée après minuit (ex. 00:30 saisi à 21:00)
      if (rem > 12 * 60) rem -= 24 * 60; // heure d'hier tout juste passée
      return rem;
    }
  }
  return dur() - elapsedMin();
}
// valeurs sûres : un champ vide ou invalide ne doit jamais casser le calcul
const num = (v, def) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : def);
const dur = () => { const d = num(S.duration, 0); return d > 0 ? d : 180; };
const margin = () => Math.max(0, num(S.margin, 0));
// budget du plan : temps restant jusqu'à l'heure d'arrivée (si saisie), plafonné par la durée de course si elle est remplie
function planBudget() {
  const d = num(S.duration, 0);
  let b;
  if (S.finishAt) b = d > 0 ? Math.min(d, remainingMin()) : remainingMin();
  else b = remainingMin();
  return b - margin();
}
$$('.setFinishAt').forEach((el) => {
  el.value = S.finishAt || '';
  el.addEventListener('change', () => {
    S.finishAt = el.value || null;
    $$('.setFinishAt').forEach((o) => { o.value = el.value; });
    save();
    toast(S.finishAt ? `Arrivée avant ${S.finishAt} : il reste ${fmtMin(remainingMin())}` : 'Heure d’arrivée effacée');
  });
});

function currentXY() {
  if (gps && proj) return proj.toXY(gps.lat, gps.lon);
  // sans GPS : dernière balise pointée, sinon départ
  const last = S.race.visited[S.race.visited.length - 1];
  const c = last && S.controls.find((x) => x.id === last);
  if (c) return cXY(c);
  return cXY(S.start);
}

function targetCtl() {
  return S.controls.find((c) => c.id === S.race.target) || null;
}

$('#btnGo').addEventListener('click', async () => {
  if (!checkReady(false)) return;
  const t = targetCtl();
  if (!t) return toast('Touche une balise sur la carte pour la choisir');
  const from = currentXY();
  if (!from) return toast('Pas de position GPS');
  try {
    busy('Calcul de l’itinéraire…');
    const r = await call('route', { mode: S.mode, from, to: cXY(t), settings: S.settings });
    currentLeg = { target: t.id, mode: S.mode, pts: r.pts.map(xyToLL), min: r.minutes, len: r.lengthM, blocked: r.blocked };
    save();
    refreshLayers();
    if (r.blocked) toast('Attention : la ligne droite traverse un obstacle (eau, bâtiment…)', 4000);
  } catch (err) {
    toast('Erreur : ' + err.message, 4000);
  } finally {
    busy(null);
  }
});

function drawLeg() {
  if (!currentLeg) return;
  L.polyline(currentLeg.pts, { color: '#00e5ff', weight: 6, opacity: 0.9, interactive: false }).addTo(legLayer);
}

function raceSeq() {
  // ordre de navigation : circuit prévu puis les autres balises par numéro
  const inPlan = S.plan && S.plan.order ? S.plan.order.filter((id) => S.controls.some((c) => c.id === id)) : [];
  const rest = PC().filter((c) => !inPlan.includes(c.id)).sort((a, b) => a.num - b.num).map((c) => c.id);
  return [...inPlan, ...rest];
}
function stepTarget(dir) {
  const seq = raceSeq();
  if (!seq.length) return toast('Pas encore de balises');
  let i = seq.indexOf(S.race.target);
  i = i < 0 ? (dir > 0 ? 0 : seq.length - 1) : (i + dir + seq.length) % seq.length;
  S.race.target = seq[i];
  currentLeg = null;
  save();
  refreshLayers();
  const c = targetCtl();
  toast(`Balise ${c.num}${S.race.visited.includes(c.id) ? ' (déjà pointée : touche ↩ pour la dé-pointer)' : ''}`);
  $('#btnGo').click();
}
$('#btnPrev').addEventListener('click', () => stepTarget(-1));
$('#btnNext').addEventListener('click', () => stepTarget(1));
let lastPunch = null; // { id, t } : annulation possible pendant quelques secondes
const UNDO_MS = 8000;
function updatePunchBtn() {
  const b = $('#btnPunch');
  if (lastPunch && Date.now() - lastPunch.t < UNDO_MS) {
    const c = S.controls.find((x) => x.id === lastPunch.id);
    b.textContent = `↩ Annuler ${c ? c.num : ''}`;
    b.classList.add('undo'); b.classList.remove('pulse');
    return;
  }
  const t = targetCtl();
  const done = t && S.race.visited.includes(t.id);
  b.textContent = done ? `↩ Dé-pointer ${t.num}` : '✓ Pointée';
  b.classList.toggle('undo', !!done);
}
$('#btnPunch').addEventListener('click', () => {
  if (lastPunch && Date.now() - lastPunch.t < UNDO_MS) {
    const id = lastPunch.id;
    lastPunch = null;
    S.race.visited = S.race.visited.filter((x) => x !== id);
    S.race.target = id;
    currentLeg = null;
    save();
    refreshLayers();
    $('#btnGo').click();
    navigator.vibrate && navigator.vibrate([80, 60, 80]);
    return toast('Pointage annulé', 2500);
  }
  const t = targetCtl();
  if (!t) return toast('Touche d’abord une balise sur la carte');
  if (S.race.visited.includes(t.id)) {
    S.race.visited = S.race.visited.filter((id) => id !== t.id);
    save();
    refreshLayers();
    toast(`Balise ${t.num} dé-pointée. Touche 🔄 pour refaire le circuit avec elle.`, 4000);
    return;
  }
  S.race.visited.push(t.id);
  lastPunch = { id: t.id, t: Date.now() };
  setTimeout(updatePunchBtn, UNDO_MS + 100);
  navigator.vibrate && navigator.vibrate(250);
  const next = S.plan ? S.plan.order.find((id) => !S.race.visited.includes(id)) : null;
  S.race.target = next || null;
  currentLeg = null;
  save();
  refreshLayers();
  if (next) $('#btnGo').click();
  if (watchOn()) {
    const nc = next && S.controls.find((c) => c.id === next), from = currentXY();
    const info = nc && from ? `→ ${nc.num} (${nc.score} pt) · ${fmtM(distXY(from, cXY(nc)))} · Az ${Math.round(bearingXY(from, cXY(nc)))}°` : 'Direction arrivée';
    alertAll(`${t.num} pointée ✓`, info, [150], 'punch');
  }
  toast(`${t.num} pointée ✓${next ? ' · suivante : ' + S.controls.find((c) => c.id === next).num : ' · direction arrivée'} (erreur ? touche ↩ Annuler)`, 4000);
});

$('#btnReplan').addEventListener('click', async () => {
  if (!checkReady()) return;
  const from = currentXY();
  try {
    if (!from) return toast('Pas de position : active le GPS ou la simulation');
    if (remainingMin() - margin() <= 0) return toast('Plus de temps avant l’heure d’arrivée : file à l’arrivée !', 4000);
    busy('Nouveau circuit depuis ta position…');
    if (!S.plan || !S.plan.T) {
      const m = await computeMatrix();
      S.plan = { ...(S.plan || {}), nodes: m.nodes, T: m.T, order: [], legs: [] };
    }
    const { nodes } = S.plan;
    // nouvelle matrice : nœud 0 = position actuelle (remplace le départ)
    const ctl = PC();
    const pts = [from, cXY(finishNode()), ...ctl.map(cXY)];
    const T0 = await call('matrix', { points: pts, isControl: [false, false, ...ctl.map(() => true)], settings: S.settings, mode: 'mixte' }, (p) => busy(`Temps entre balises… ${Math.round(p * 100)} %`));
    const ids = ['pos', 'finish', ...ctl.map((c) => c.id)];
    const scores = ids.map((id) => S.controls.find((c) => c.id === id)?.score || 0);
    const visitedIdx = ids.map((id, i) => (S.race.visited.includes(id) ? i : -1)).filter((i) => i >= 0);
    const budget = remainingMin() - margin();
    const res = await call('optimize', { T: T0, scores, start: 0, finish: 1, budget, visited: visitedIdx });
    const order = res.route.slice(1, -1).map((i) => ids[i]);
    const legs = await routeLegs(order, from);
    S.plan = { nodes, T: S.plan.T, order: [...S.race.visited, ...order], time: res.time, score: res.score, legs: [...S.race.visited.map(() => ({ pts: [], min: 0, len: 0 })), ...legs] };
    S.race.target = order[0] || null;
    currentLeg = null;
    save();
    refreshLayers();
    const eta = new Date(Date.now() + res.time * 60000);
    const hh = `${String(eta.getHours()).padStart(2, '0')}:${String(eta.getMinutes()).padStart(2, '0')}`;
    const done = S.race.visited.reduce((a, id) => a + (S.controls.find((c) => c.id === id)?.score || 0), 0);
    $('#replanInfo').innerHTML = `Nouveau circuit : <b>${order.length} balises, +${res.score} pts</b> (total ${done + res.score}) · arrivée prévue <b>${hh}</b>${S.finishAt ? ' (limite ' + S.finishAt + ')' : ''} · ordre ${order.map((id) => S.controls.find((c) => c.id === id).num).join(' → ')} → arrivée`;
    toast(`Circuit refait depuis ta position : +${res.score} pts, arrivée vers ${hh}`, 4000);
    if (S.race.target) $('#btnGo').click();
  } catch (err) {
    toast('Erreur : ' + err.message, 5000);
  } finally {
    busy(null);
  }
});

// Un seul nom, court et unique, pour le fichier, le parcours et la trace :
// c'est ce nom qu'Outdooractive et la montre affichent.
function gpxName(label) {
  const d = new Date();
  return `MN ${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')} ${label}`;
}
function gpxOut(label, pts, wpts, desc) {
  const name = gpxName(label);
  const file = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9h-]+/g, '_').replace(/_+$/, '') + '.gpx';
  download(file, buildGPX(name, [{ name, pts: denseLL(pts) }], wpts, desc));
  return name;
}
const modeLabel = (m) => ({ direct: 'Direct', mixte: 'Mixte', chemins: 'Chemins' }[m] || m);

function download(name, text) {
  const blob = new Blob([text], { type: 'application/gpx+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
const llToXYarr = (p) => proj.toXY(p[0], p[1]);
const denseLL = (pts) => densify(pts.map(llToXYarr), 15).map(xyToLL);

$('#btnGpxLeg').addEventListener('click', () => {
  if (!currentLeg) return toast('Calcule d’abord un itinéraire');
  const t = S.controls.find((c) => c.id === currentLeg.target);
  const ll = cLL(t);
  const name = `Vers ${t.num} (${currentLeg.mode})`;
  gpxOut(`vers ${t.num} ${modeLabel(currentLeg.mode)} ${fmtM(currentLeg.len)}`, currentLeg.pts, [{ name: `${t.num} (${t.score} pt)`, lat: ll.lat, lon: ll.lng }], `Tronçon jusqu’à la balise ${t.num} (${t.score} pt), mode ${modeLabel(currentLeg.mode)}`);
});

$('#btnGpxPlan').addEventListener('click', () => {
  if (!S.plan || !S.plan.legs) return toast('Calcule d’abord le circuit');
  const all = [];
  for (const l of S.plan.legs) for (const p of l.pts) all.push(p);
  const wpts = S.plan.order.map((id, i) => {
    const c = S.controls.find((x) => x.id === id);
    const ll = cLL(c);
    return { name: `${String(i + 1).padStart(2, '0')}-${c.num}${c.score === 5 ? '*' : ''}`, lat: ll.lat, lon: ll.lng, desc: `${c.score} pt` };
  });
  const f = cLL(finishNode());
  wpts.push({ name: 'Arrivee', lat: f.lat, lon: f.lng });
  gpxOut(`Circuit ${S.plan.order.length} bal ${S.plan.score}pts`, all, wpts, `Circuit complet Mégal'O Night : ${S.plan.order.length} balises, ${S.plan.score} pts, du départ à l’arrivée`);
});

// ---------------------------------------------------------------- 6. TRONÇON
// Itinéraire seul, de ma position jusqu'à une balise choisie, avec son GPX.
let segLeg = null, segTarget = null, segMode = localStorage.getItem('orientapilot26_segmode') || 'mixte';
function drawSeg() {
  if (segLeg) L.polyline(segLeg.pts, { color: '#00e5ff', weight: 7, opacity: 0.95, interactive: false }).addTo(segLayer);
}
function renderSegGrid() {
  const g = $('#segGrid');
  const list = PC().slice().sort((a, b) => a.num - b.num);
  g.innerHTML = '';
  if (!list.length) { g.innerHTML = '<p class="hint">Pas encore de balises (onglet 3).</p>'; return; }
  for (const c of list) {
    const b = document.createElement('button');
    b.textContent = c.num + (c.score === 5 ? '★' : '');
    b.className = (c.score === 5 ? 'five ' : '') + (S.race.visited.includes(c.id) ? 'done ' : '') + (c.id === segTarget ? 'sel' : '');
    b.addEventListener('click', () => segTo(c.id));
    g.appendChild(b);
  }
  const f = document.createElement('button');
  f.textContent = '🏁'; f.title = 'Arrivée'; f.className = segTarget === 'finish' ? 'sel' : '';
  f.addEventListener('click', () => segTo('finish'));
  g.appendChild(f);
}
$$('#segMode button').forEach((b) => {
  b.classList.toggle('sel', b.dataset.mode === segMode);
  b.addEventListener('click', () => {
    segMode = b.dataset.mode;
    localStorage.setItem('orientapilot26_segmode', segMode);
    $$('#segMode button').forEach((x) => x.classList.toggle('sel', x === b));
    if (segTarget) segTo(segTarget);
  });
});
async function segTo(id) {
  if (!checkReady(false)) return;
  segTarget = id;
  const c = id === 'finish' ? finishNode() : S.controls.find((x) => x.id === id);
  const to = c && cXY(c), from = currentXY();
  if (!to) return toast('Balise introuvable');
  if (!from) return toast('Pas de position : active le GPS ou la simulation (onglet Course)');
  renderSegGrid();
  try {
    busy('Calcul du tronçon…');
    const r = await call('route', { mode: segMode, from, to, settings: S.settings });
    segLeg = { id, name: id === 'finish' ? 'Arrivee' : String(c.num), mode: segMode, pts: r.pts.map(xyToLL), min: r.minutes, len: r.lengthM };
    $('#segInfo').textContent = `→ ${id === 'finish' ? 'Arrivée' : c.num} · ${segMode} · ${fmtM(r.lengthM)} · ~${fmtMin(r.minutes)} · Az ${Math.round(bearingXY(from, to))}°`;
    refreshLayers();
    geo.fitBounds(L.latLngBounds(segLeg.pts), { padding: [40, 40], animate: false });
  } catch (err) {
    toast('Erreur : ' + err.message, 4000);
  } finally { busy(null); }
}
$('#btnSegGpx').addEventListener('click', () => {
  if (!segLeg) return toast('Choisis d’abord une balise');
  const end = segLeg.pts[segLeg.pts.length - 1];
  const ll = Array.isArray(end) ? { lat: end[0], lng: end[1] } : end;
  const name = `Vers ${segLeg.name} (${segLeg.mode})`;
  gpxOut(`vers ${segLeg.name === 'Arrivee' ? 'Arrivee' : segLeg.name} ${modeLabel(segLeg.mode)} ${fmtM(segLeg.len)}`, segLeg.pts, [{ name: segLeg.name, lat: ll.lat, lon: ll.lng }], `Tronçon depuis ma position, mode ${modeLabel(segLeg.mode)}`);
  toast('GPX du tronçon enregistré : ouvre-le avec Outdooractive', 3500);
});

// GPX de tout le circuit restant (balises non pointées puis arrivée), pour Outdooractive
$('#btnGpxRest').addEventListener('click', () => {
  if (!S.plan || !S.plan.legs) return toast('Calcule d’abord le circuit (🔄)');
  const all = [], wpts = [];
  let k = 0;
  S.plan.order.forEach((id, i) => {
    if (S.race.visited.includes(id)) return;
    const c = S.controls.find((x) => x.id === id);
    const leg = S.plan.legs[i];
    if (leg) for (const p of leg.pts) all.push(p);
    const ll = cLL(c);
    if (ll) wpts.push({ name: `${String(++k).padStart(2, '0')}-${c.num}${c.score === 5 ? '*' : ''}`, lat: ll.lat, lon: ll.lng, desc: `${c.score} pt` });
  });
  const last = S.plan.legs[S.plan.order.length];
  if (last) for (const p of last.pts) all.push(p);
  const f = cLL(finishNode());
  if (f) wpts.push({ name: 'Arrivee', lat: f.lat, lon: f.lng });
  if (all.length < 2) return toast('Plus de tracé à exporter : touche 🔄 pour refaire le circuit');
  const hh = new Date().toTimeString().slice(0, 5).replace(':', 'h');
  const pts = wpts.length - 1, sc = S.plan.order.filter((id) => !S.race.visited.includes(id)).reduce((a, id) => a + (S.controls.find((c) => c.id === id)?.score || 0), 0);
  gpxOut(`Reste ${pts} bal ${sc}pts`, all, wpts, `Circuit restant depuis ma position jusqu’à l’arrivée : ${pts} balises, ${sc} pts`);
  toast(`GPX du circuit restant : ${k} balises jusqu’à l’arrivée. Ouvre-le avec Outdooractive.`, 4000);
});

$('#rngOpacity').value = S.opacity;
$('#rngOpacityCal').value = S.opacity;
$('#rngOpacity').addEventListener('input', (e) => {
  S.opacity = parseFloat(e.target.value);
  $('#rngOpacityCal').value = S.opacity;
  overlay && overlay.setOpacity(S.opacity);
  save();
});

let wakeLock = null;
async function requestWake() {
  if (!$('#chkWake').checked || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock.request('screen'); } catch { /* refusé */ }
}
$('#chkWake').checked = localStorage.getItem('orientapilot26_wake') !== '0';
$('#chkWake').addEventListener('change', async (e) => {
  localStorage.setItem('orientapilot26_wake', e.target.checked ? '1' : '0');
  if (e.target.checked) { await requestWake(); if (!wakeLock) toast('Écran allumé non disponible'); }
  else { wakeLock && wakeLock.release(); wakeLock = null; }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && currentTab === 'course') requestWake(); });

// ---------------------------------------------------------------- PRÉPARATION ZONE + PRÊT POUR SAMEDI
const idleBusy = () => new Promise((res) => { const t = setInterval(() => { if ($('#busy').classList.contains('hidden')) { clearInterval(t); res(); } }, 300); });
$('#btnZonePreset').addEventListener('click', async () => {
  const [lat, lon] = DEFAULT_CENTER;
  const dLat = 3 / 110.574, dLon = 3 / (111.32 * Math.cos((lat * Math.PI) / 180));
  geo.fitBounds([[lat - dLat, lon - dLon], [lat + dLat, lon + dLon]], { animate: false });
  await new Promise((r) => setTimeout(r, 300));
  // la zone visible peut être un peu plus petite que 6 km sur un téléphone : on force le cadre
  const origGet = geo.getBounds;
  geo.getBounds = () => L.latLngBounds([lat - dLat, lon - dLon], [lat + dLat, lon + dLon]);
  try { $('#btnZone').click(); await new Promise((r) => setTimeout(r, 300)); await idleBusy(); } finally { geo.getBounds = origGet; }
  if (!gridInfo) return toast('La zone n’a pas pu être téléchargée : vérifie le réseau et recommence', 5000);
  $('#btnTiles').click();
  await new Promise((r) => setTimeout(r, 300));
  await idleBusy();
  checkReady2();
});
async function checkReady2() {
  const rows = [];
  const ok = (b, txt, fix) => rows.push(`<div class="${b ? 'ok' : 'ko'}">${b ? '✔' : '✖'} ${txt}${!b && fix ? ' : ' + fix : ''}</div>`);
  ok(!!gridInfo, 'Zone de course téléchargée', 'touche ⬇ Préparer la zone');
  const wanted=zoneUrls();
  let nt=0;
  try {const urls=new Set((await (await caches.open('op26-tiles')).keys()).map(q=>q.url));nt=wanted.filter(u=>urls.has(new URL(u).href)).length} catch{}
  ok(wanted.length&&nt===wanted.length,'IGN Plan · '+nt+' / '+wanted.length+' tuiles dans la zone','prépare la zone puis teste en mode avion');
  ok(!!(navigator.serviceWorker && navigator.serviceWorker.controller), 'Appli disponible sans réseau', 'ferme puis rouvre l’appli une fois');
  rows.push('<h4>Contrôles complémentaires</h4>');
  ok(matchMedia('(display-mode: standalone)').matches, 'Appli installée sur l’écran d’accueil', 'menu ⋮ de Chrome, Ajouter à l’écran d’accueil');
  ok(!!gps && Date.now() - lastFix < 60000, 'GPS reçu', 'autorise la position et sors dehors');
  ok(watchOn(), 'Alertes sur la montre activées', 'coche ⌚ Alertes sur la montre');
  ok(heading != null, 'Boussole active (flèche de cap)', 'bouge le téléphone en forme de 8');
  try {
    if (navigator.getBattery) { const b = await navigator.getBattery(); ok(b.level >= 0.9 || b.charging, `Batterie ${Math.round(b.level * 100)} %`, 'pars à 100 % avec une batterie externe'); }
  } catch { /* rien */ }
  $('#readyInfo').innerHTML = rows.join('');$('#terrainStatus').textContent=gridInfo?'IGN Plan · '+nt+' / '+wanted.length+' tuiles en mémoire':'Zone à télécharger avant le départ';
}
$('#btnReady').onclick=()=>{$('#readyInfo').hidden=!$('#readyInfo').hidden;$('#btnReady').textContent=$('#readyInfo').hidden?'Vérifier les téléchargements':'Masquer les contrôles';checkReady2()};

// ---------------------------------------------------------------- CARTE DE RÉFÉRENCE (même terrain qu'une année passée)
// La carte d'une course passée, déjà calée, s'affiche sous la nouvelle photo à la place du fond IGN :
// mêmes chemins, mêmes symboles, la superposition se fait en quelques secondes.
let refMap = null, refOverlay = null, refH = null;
const sameTerrain = () => !!refMap && localStorage.getItem('orientapilot26_same') !== '0';
function buildRef() {
  refH = null;
  if (!refMap || !proj) return;
  try { refH = computeTransform(refMap.cal.map((c) => c.img), refMap.cal.map((c) => proj.toXY(c.geo[0], c.geo[1]))).H; } catch { refH = null; }
}
function makeRefOverlay() {
  if (refOverlay && geo.hasLayer(refOverlay)) geo.removeLayer(refOverlay);
  refOverlay = null;
  if (!refMap) return;
  ensureProj(); buildRef();
  refOverlay = new ProjectiveImage();
  if (!geo.getPane('refPane')) geo.createPane('refPane').style.zIndex = 350;
  Object.assign(refOverlay, {
    pane: 'refPane', url: URL.createObjectURL(refMap.blob), w: refMap.w, h: refMap.h, opacity: 1,
    ready: () => !!refH,
    toGeo: (p) => { const xy = applyH(refH, p); const [a, b] = proj.toLatLon(xy[0], xy[1]); return L.latLng(a, b); },
  });
}
function showRef() {
  if (refMap && proj) buildRef();
  const want = sameTerrain() && currentTab === 'calage' && refOverlay;
  if (want && !geo.hasLayer(refOverlay)) { refOverlay.addTo(geo); }
  if (!want && refOverlay && geo.hasLayer(refOverlay)) geo.removeLayer(refOverlay);
  $('#chkSame').checked = sameTerrain();
  $('#sameRow').classList.toggle('hidden', !refMap);
}
async function keepRef() {
  if (!S.photo || !H) return toast('Cale d’abord la photo : c’est la carte calée qui sert de référence');
  const blob = await idbGet('photo');
  refMap = { blob, w: S.photo.w, h: S.photo.h, cal: S.cal.map((c) => ({ img: c.img, geo: c.geo })), date: Date.now() };
  await idbSet('refMap', refMap);
  if (S.start && cLL(S.start)) keepFixed(true);
  localStorage.setItem('orientapilot26_same', '1');
  makeRefOverlay(); showRef();
  toast('Carte gardée comme référence : samedi, elle s’affichera sous la nouvelle photo pour la caler vite', 5000);
}
$('#btnKeepRef').addEventListener('click', keepRef);
$('#chkSame').addEventListener('change', (e) => {
  localStorage.setItem('orientapilot26_same', e.target.checked ? '1' : '0');
  showRef(); showKnown();
  toast(e.target.checked ? 'Même terrain : la carte de référence sert de fond pour caler' : 'Nouveau terrain : on repart du fond IGN, sans départ ni arrivée connus', 4000);
});

// ---------------------------------------------------------------- DÉPART / ARRIVÉE CONNUS (mêmes lieux chaque année)
let knownCal = null;
function getFixed() { if (localStorage.getItem('orientapilot26_same') === '0') return {}; try { return JSON.parse(localStorage.getItem('orientapilot26_fixed') || '{}'); } catch { return {}; } }
function keepFixed(quiet) {
  const st = cLL(S.start), fi = cLL(S.finish);
  if (!st) { if (!quiet) toast('Pose d’abord le départ (et l’arrivée) sur la carte calée'); return; }
  const f = { start: [st.lat, st.lng], finish: fi ? [fi.lat, fi.lng] : [st.lat, st.lng] };
  localStorage.setItem('orientapilot26_fixed', JSON.stringify(f));
  showKnown();
  if (!quiet) toast('Départ et arrivée retenus : samedi, ils serviront de repères de calage', 4000);
}
function showKnown() {
  const f = getFixed();
  const far = f.start && f.finish && Math.hypot((f.start[0] - f.finish[0]) * 111000, (f.start[1] - f.finish[1]) * 76000) > 40;
  $('#btnKnownStart').classList.toggle('hidden', !f.start);
  $('#btnKnownFinish').classList.toggle('hidden', !far);
  $('#btnKnownStart').classList.toggle('sel', knownCal === 'start');
  $('#btnKnownFinish').classList.toggle('sel', knownCal === 'finish');
}
$('#btnKeepFixed').addEventListener('click', () => keepFixed(false));
$('#btnKnownStart').addEventListener('click', () => { knownCal = knownCal === 'start' ? null : 'start'; showKnown(); if (knownCal) toast('Touche le triangle de départ sur la photo (en haut)', 4000); });
$('#btnKnownFinish').addEventListener('click', () => { knownCal = knownCal === 'finish' ? null : 'finish'; showKnown(); if (knownCal) toast('Touche le double cercle d’arrivée sur la photo (en haut)', 4000); });
showKnown();
// départ/arrivée posés automatiquement dès que la photo est calée
function autoPlaceFixed() {
  const f = getFixed();
  if (!H || !proj || !f.start) return false;
  let did = false;
  for (const k of ['start', 'finish']) {
    if (S[k] || !f[k]) continue;
    const img = applyH(Hinv, proj.toXY(f[k][0], f[k][1]));
    if (!S.photo || img[0] < 0 || img[1] < 0 || img[0] > S.photo.w || img[1] > S.photo.h) continue;
    S[k] = { img, sheet: SH() };
    did = true;
  }
  if (did) { save(); refreshLayers(); toast('Départ et arrivée placés automatiquement', 3000); }
  return did;
}

// ---------------------------------------------------------------- DÉPART EXPRESS
// Une seule consigne à la fois en bas de l'écran, avec un gros bouton pour l'étape suivante.
function expressStep() {
  if (!gridInfo) return { n: 0, txt: 'Avant la course : télécharge la zone (avec du réseau)', btn: 'Zone Mégal’O Night', go: () => { showTab('zone'); $('#btnZonePreset').click(); } };
  if (!S.photo) return { n: 1, txt: 'Étape 1/5 : photographie la carte, bien à plat, sans flash', btn: '📷 Prendre la photo', go: () => { showTab('calage'); $('#filePhoto').click(); } };
  if (!getFixed().start && S.start && cLL(S.start)) keepFixed(true);
  if (H && !S.start) autoPlaceFixed();
  if (!H) return { n: 2, txt: sameTerrain() ? 'Étape 2/5 : 🖐 Superposer, et pose la photo sur la carte de référence (en bas)' : getFixed().start ? 'Étape 2/5 : touche ▲ Départ connu puis le triangle sur la photo, puis 🖐 ou 🎯 pour finir' : 'Étape 2/5 : cale la photo (🖐 Superposer, ou 2 repères avec 🎯)', btn: '🖐 Superposer', go: () => { showTab('calage'); $('#btnAlign').click(); } };
  if (!S.start) return { n: 3, txt: 'Étape 3/5 : touche le triangle de départ sur la photo', btn: '▲ Poser le départ', go: () => { showTab('balises'); $('#ctlTools [data-tool=start]').click(); } };
  const n = PC().length;
  if (!S.plan || !S.plan.order || (S.plan.order.length === 0 && n)) {
    if (n < 3) return { n: 4, txt: `Étape 4/5 : touche chaque balise et tape son numéro (${n} posée${n > 1 ? 's' : ''})`, btn: '○ Poser les balises', go: () => { showTab('balises'); $('#ctlTools [data-tool=c1]').click(); } };
    return { n: 5, txt: `Étape 5/5 : ${n} balises posées. Toutes saisies ?`, btn: '⚡ Calculer le circuit', go: () => { showTab('plan'); $('#btnPlan').click(); } };
  }
  return { n: 6, txt: `Circuit prêt : ${S.plan.order.length} balises, ${S.plan.score} pts`, btn: '▶ Partir en course', go: () => showTab('course') };
}
function updateExpress() {
  const bar = $('#express');
  if (!bar) return;
  if (currentTab === 'course' || currentTab === 'troncon' || sim) { bar.classList.add('hidden'); return; }
  const st = expressStep();
  bar.classList.remove('hidden');
  $('#exStep').textContent = st.txt;
  $('#exGo').textContent = st.btn;
  $('#exGo').onclick = st.go;
}
setInterval(updateExpress, 1500);

// ---------------------------------------------------------------- VERROU, NUIT, BOUSSOLE
let mapLocked = localStorage.getItem('orientapilot26_lock') !== '0';
function showLock() {
  $('#btnLock').textContent = mapLocked ? '🔒' : '🔓';
  $('#btnLock').classList.toggle('locked', mapLocked);
}
showLock();
$('#btnLock').addEventListener('click', () => {
  mapLocked = !mapLocked;
  localStorage.setItem('orientapilot26_lock', mapLocked ? '1' : '0');
  showLock();
  toast(mapLocked ? 'Carte verrouillée : les touches sur la carte ne changent plus la balise' : 'Carte déverrouillée : toucher une balise la choisit', 3000);
});
function setNight(on) {
  document.documentElement.classList.toggle('night', on);
  localStorage.setItem('orientapilot26_night', on ? '1' : '0');
  document.querySelector('meta[name=theme-color]').setAttribute('content', on ? '#000000' : '#0d1117');
}
setNight(localStorage.getItem('orientapilot26_night') === '1');
$('#btnNight').addEventListener('click', () => { const on = !document.documentElement.classList.contains('night'); setNight(on); toast(on ? 'Mode nuit rouge' : 'Mode normal'); });

let heading = null, targetBearing = null;
function drawArrow() {
  const a = $('#hudArrow');
  if (heading == null || targetBearing == null || currentTab !== 'course') { a.classList.add('hidden'); return; }
  a.classList.remove('hidden');
  a.querySelector('svg').style.transform = `rotate(${targetBearing - heading}deg)`;
}
function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
  else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;
  if (h == null) return;
  const so = (screen.orientation && screen.orientation.angle) || 0;
  heading = (h + so + 360) % 360;
  drawArrow();
}
window.addEventListener('deviceorientationabsolute', onOrient);
window.addEventListener('deviceorientation', (e) => { if (typeof e.webkitCompassHeading === 'number') onOrient(e); });

// ---------------------------------------------------------------- ALERTES : GPS perdu, balise proche, retour
let lastFix = Date.now(), gpsLostWarned = false;
setInterval(() => {
  if (currentTab !== 'course' || simOn) return;
  const lost = Date.now() - lastFix > 30000;
  $('#gpsInfo').classList.toggle('lost', lost);
  if (lost && !gpsLostWarned) {
    gpsLostWarned = true;
    $('#gpsInfo').textContent = 'GPS perdu';
    alertAll('GPS perdu', 'Garde l’écran allumé et l’appli ouverte', [400, 200, 400], 'gps');
    toast('GPS perdu depuis 30 s : garde l’écran allumé et l’appli ouverte', 5000);
  }
}, 5000);

// Alerte = vibration du téléphone + notification système, qu'Android recopie sur la montre (Pixel Watch).
const watchOn = () => localStorage.getItem('orientapilot26_watch') === '1' && 'Notification' in window && Notification.permission === 'granted';
async function alertAll(title, body, pattern, tag) {
  navigator.vibrate && navigator.vibrate(pattern);
  if (!watchOn()||!('serviceWorker' in navigator)) return false;
  try {
    const reg = await Promise.race([navigator.serviceWorker.ready,new Promise((_,no)=>setTimeout(()=>no(Error('Délai dépassé')),5000))]);
    await reg.showNotification(title, { body, tag: 'op26-'+(tag || 'alert'), renotify: true, vibrate: pattern, icon: 'icon.svg', badge: 'icon.svg', silent: false });return true;
  } catch (e) { console.warn(e);return false; }
}
async function setWatch(on) {
  if (on) {
    if (!('Notification' in window)) { toast('Notifications non disponibles ici'); return showWatch(); }
    const p = await Notification.requestPermission();
    if (p !== 'granted') { toast('Notifications refusées : autorise-les dans les réglages de l’appli', 5000); localStorage.setItem('orientapilot26_watch', '0'); return showWatch(); }
    localStorage.setItem('orientapilot26_watch', '1');
    showWatch();
    return alertAll('OrientaPilot · Test', 'Vérifie la réception sur ta Pixel Watch 4', [300, 150, 300], 'test');
  } else { localStorage.setItem('orientapilot26_watch', '0'); showWatch(); }
}
function showWatch() { $$('.chkWatch').forEach((c) => { c.checked = watchOn(); }); }
$$('.chkWatch').forEach((c) => c.addEventListener('change', (e) => setWatch(e.target.checked)));
$$('.btnWatchTest').forEach((b) => b.addEventListener('click', () => { if (!watchOn()) return setWatch(true); alertAll('OrientaPilot ⌚', 'Test de vibration sur la montre', [300, 150, 300], 'test'); }));
showWatch();

let nearNotified = null;
function checkNear(dist, t) {
  const near = dist < 25 && !S.race.visited.includes(t.id);
  $('#btnPunch').classList.toggle('pulse', near && !(lastPunch && Date.now() - lastPunch.t < UNDO_MS));
  if (!simOn && gps?.acc<=30 && near && nearNotified !== t.id) {
    nearNotified = t.id;
    alertAll(`Balise ${t.num} à ${Math.round(dist)} m`, 'Pense à pointer', [200, 100, 200, 100, 200], 'near');
    toast(`Balise ${t.num} à ${Math.round(dist)} m : maintiens Pointer`, 4000);
  }
}

let homeBusy = false, homeAt = 0, homeLevel = 0, homeMin = null;
async function checkHome(force = false) {
  if (!gps || !proj || !gridInfo || homeBusy || !finishNode() || !cXY(finishNode())) return;
  if (!force && Date.now() - homeAt < 20000) { showHome(); return; }
  homeBusy = true; homeAt = Date.now();
  try {
    const r = await call('route', { mode: 'mixte', from: currentXY(), to: cXY(finishNode()), settings: S.settings });
    homeMin = r.minutes;
  } catch { homeMin=null; } finally { homeBusy = false; }
  showHome();
}
function showHome() {
  const el = $('#hudHome');
  if (homeMin == null || (!simOn && (Date.now()-lastFix>30000||gps?.acc>60))) { el.textContent = 'Retour non estimé'; return; }
  const slack = remainingMin() - margin() - homeMin;
  const lvl = slack <= 5 ? 2 : slack <= 15 ? 1 : 0;
  el.textContent = lvl === 2 ? `🏁 RENTRE MAINTENANT · arrivée à ${fmtMin(homeMin)}` : `🏁 Arrivée à ${fmtMin(homeMin)} · marge ${fmtMin(Math.max(0, slack))}`;
  el.className = 'home' + (lvl === 2 ? ' alert' : lvl === 1 ? ' warn' : '');
  if (!simOn && lvl > homeLevel) {
    alertAll(lvl === 2 ? '🏁 RENTRE MAINTENANT' : '🏁 Plus que 15 min de marge', `Arrivée à ${fmtMin(homeMin)} de trajet`, lvl === 2 ? [800, 200, 800, 200, 800] : [400, 200, 400], 'home');
    toast(lvl === 2 ? 'Il est temps de rentrer à l’arrivée !' : 'Plus que 15 min de marge pour rentrer', 6000);
  }
  homeLevel = lvl;
}

// ---------------------------------------------------------------- SIMULATION
let simOn = false;
function showGps() {
  gpsMarker.setLatLng([gps.lat, gps.lon]);
  gpsCircle.setLatLng([gps.lat, gps.lon]).setRadius(gps.acc);
  if (!geo.hasLayer(gpsMarker)) { gpsMarker.addTo(geo); gpsCircle.addTo(geo); }
}
function setSimPos(lat, lon, reroute = true) {
  gps = { lat, lon, acc: 5, sim: true };
  showGps();
  $('#gpsInfo').textContent = 'SIMULATION';
  updateHud();
  if (reroute && targetCtl()) $('#btnGo').click();
}
$('#chkSim').addEventListener('change', () => {
  simOn = $('#chkSim').checked;
  $('#btnSimStep').classList.toggle('hidden', !simOn);
  document.body.classList.toggle('simulating', simOn);
  if (simOn) {
    gps = null;
    $('#gpsInfo').textContent = 'SIMULATION';
    $('#simInfo').textContent = 'Touche la carte pour te placer.';
    toast('Simulation : touche la carte pour dire où tu es. Le vrai GPS est ignoré.', 5000);
  } else {
    gps = null;
    if (geo.hasLayer(gpsMarker)) { geo.removeLayer(gpsMarker); geo.removeLayer(gpsCircle); }
    $('#gpsInfo').textContent = 'GPS…';
    $('#simInfo').textContent = '';
    updateHud();
    toast('Simulation arrêtée, retour au vrai GPS');
  }
});
$('#btnSimStep').addEventListener('click', () => {
  if (!gps) return toast('Touche d’abord la carte pour te placer');
  const t = targetCtl();
  if (!currentLeg || !t || currentLeg.target !== t.id) return toast('Choisis une balise : l’itinéraire se calcule, puis avance');
  // avance de 100 m le long de l'itinéraire, en partant du point le plus proche
  const pts = currentLeg.pts.map((ll) => proj.toXY(ll[0] ?? ll.lat, ll[1] ?? ll.lng));
  const me = proj.toXY(gps.lat, gps.lon);
  let k = 0, best = Infinity;
  pts.forEach((p, i) => { const d = distXY(p, me); if (d < best) { best = d; k = i; } });
  let left = 100, cur = pts[k], i = k;
  while (i < pts.length - 1 && left > 0) {
    const nx = pts[i + 1], d = distXY(cur, nx);
    if (d >= left) { cur = [cur[0] + (nx[0] - cur[0]) * left / d, cur[1] + (nx[1] - cur[1]) * left / d]; left = 0; }
    else { left -= d; cur = nx; i++; }
  }
  const ll = xyToLL(cur);
  setSimPos(ll[0] ?? ll.lat, ll[1] ?? ll.lng, false);
  if ($('#chkFollow').checked) geo.panTo([gps.lat, gps.lon], { animate: false });
  if (distXY(cur, cXY(t)) < 15) toast('Arrivé à la balise ' + t.num + ' : maintiens Pointer');
});

// ---------------------------------------------------------------- GPS
let positionWatch=null;
function startPosition(){
  if(!('geolocation' in navigator)||positionWatch!==null)return;
  positionWatch=navigator.geolocation.watchPosition(
    (p) => {
      if (simOn) return;
      lastFix = Date.now(); gpsLostWarned = false; $('#gpsInfo').classList.remove('lost');
      gps = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
      gpsMarker.setLatLng([gps.lat, gps.lon]);
      gpsCircle.setLatLng([gps.lat, gps.lon]).setRadius(gps.acc);
      if (!geo.hasLayer(gpsMarker)) { gpsMarker.addTo(geo); gpsCircle.addTo(geo); }
      $('#gpsInfo').textContent = `GPS ±${Math.round(gps.acc)} m`;
      if (currentTab === 'course' && !returnLine && $('#chkFollow').checked) geo.panTo([gps.lat, gps.lon], { animate: false });
      updateHud();
    },
    (err) => { if(err.code===1)positionWatch=null; $('#gpsInfo').textContent = 'GPS ✕'; console.warn(err); },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }
  );
}

// ---------------------------------------------------------------- infos / HUD / chrono
function updateHud() {
 if(returnLine&&currentTab==='course'){
  $('#hudTarget').textContent='Retour vers l’arrivée';
  $('#hudLeg').textContent=!gps||(!simOn&&(Date.now()-lastFix>30000||gps.acc>60))?'Position incertaine · vérifier la carte':'Tracé fixe · maintenir Reprendre pour quitter';
  $('#hudArrow').classList.add('hidden');legLayer.clearLayers();planLayer.clearLayers();showHome();checkHome();return
 }
  updatePunchBtn();
  const t = targetCtl();
  if (!t || !H) {
    $('#hudTarget').textContent = S.plan ? 'Plus de balise prévue : direction arrivée' : 'Choisis une balise (◀ ▶ ou appui long sur la carte)';
    $('#hudLeg').textContent = '';
    const f = H && finishNode() && cXY(finishNode()), from = currentXY();
    targetBearing = f && from && S.plan ? bearingXY(from, f) : null;
    drawArrow();
    if (gps && f && currentTab==="course") checkHome();
    return;
  }
  const from = currentXY();
  const to = cXY(t);
  let txt = `→ ${t.num} (${t.score} pt${t.score > 1 ? 's' : ''})`;
  if (from) txt += ` · ${fmtM(distXY(from, to))} · Az ${Math.round(bearingXY(from, to))}°`;
  targetBearing = from ? bearingXY(from, to) : null;
  drawArrow();
  if (gps && from && currentTab==="course" && (simOn || Date.now()-lastFix<30000)) { checkNear(distXY(from, to), t); checkHome(); }
  $('#hudTarget').textContent = txt;
  $('#hudLeg').textContent = currentLeg && currentLeg.target === t.id ? `${currentLeg.mode} : ${fmtM(currentLeg.len)} · ~${fmtMin(currentLeg.min)}${currentLeg.blocked ? ' · ⚠ obstacle sur la ligne droite' : ''}` : '';
}

function updateInfos() {
  // zone
  $('#zoneInfo').innerHTML = gridInfo
    ? `Zone prête : grille ${gridInfo.W}×${gridInfo.H} (5 m), ${gridInfo.features} objets OSM. ` +
      (gridInfo.elev && gridInfo.elev.ok ? `Relief : ${Math.round(gridInfo.elev.min)} à ${Math.round(gridInfo.elev.max)} m.` : 'Relief indisponible (terrain supposé plat).')
    : S.bbox ? 'Zone définie, données en cours de chargement…' : 'Aucune zone téléchargée.';
  // calage
  if (currentTab === 'calage') {
    const nv = S.cal.filter((c) => c.v).length, nr = S.cal.length - nv;
    let txt = !S.photo ? 'Commence par prendre la photo du plan.' : nv ? `Calage par superposition + ${nr} point(s) précis. ` : `${S.cal.length} point(s) de calage. `;
    if (S.photo && S._res && H) {
      if (!nv || nr >= 4) txt += `Écart moyen <b>${S._rms.toFixed(1)} m</b> (${S._kind}) : ` + S._res.map((r, i) => `${i + 1}:${r.toFixed(0)} m`).join(' · ');
      if (nv) txt += nr < 4 ? 'Ajoute des points (🎯 Viser) là où la superposition décale ; à partir de 4 points précis, la superposition manuelle est oubliée.' : '';
      else if (S.cal.length === 2) txt = `2 points : calage rapide (échelle + rotation). La photo est superposée à la carte : règle la transparence et ajoute 2 à 4 points loin des premiers.`;
      else if (S.cal.length < 4) txt += ' — ajoute un 4e point pour corriger la perspective.';
      else if (S._rms > 25) txt += ' — écart élevé : vérifie le point le plus faux.';
    } else if (S.photo) txt += 'Mets un repère net (carrefour, pont…) sous le viseur de la photo puis 🎯 Viser, et pareil sur la carte. Ou touche directement. Au départ, 📡 Je suis ici sur le triangle donne un point.';
    $('#calInfo').innerHTML = txt;
  }
  // balises
  const pts = PC().reduce((a, c) => a + c.score, 0);
  const n5 = PC().filter((c) => c.score === 5).length;
  $('#ctlInfo').innerHTML = `${PC().length} balises (${n5} à 5 pts) = <b>${pts} pts</b> · départ ${S.start ? '✓' : '✕'} · arrivée ${S.finish ? '✓' : '= départ'}`;
  const nz = S.forbidComps.filter((c) => c.type === F_ZONE).length + S.forbidManual.filter((m) => m.type === F_ZONE).length;
  const nr = S.forbidComps.filter((c) => c.type === F_ROUTE).length + S.forbidManual.filter((m) => m.type === F_ROUTE).length;
  $('#forbidInfo').innerHTML = nz + nr
    ? `Interdits : <b>${nz}</b> zone(s)/trait(s) infranchissable(s), <b>${nr}</b> route(s) à ne pas suivre` + (gridInfo && gridInfo.forbid ? ` · ${Math.round(gridInfo.forbid.zoneM2 / 10000)} ha bloqués` : '')
    : 'Aucun interdit saisi : détecte le violet ou dessine les zones/routes interdites.';
  renderPlanList();
  if ($('#planInfo').dataset.stale) $('#planInfo').innerHTML += '<br><b style="color:#f85149">Interdits modifiés : recalcule le circuit.</b>';
  updateHud();
}

setInterval(() => {
  const rem = remainingMin();
  const el = $('#chrono');
  el.textContent = (rem < 0 ? '-' : '') + fmtMin(Math.abs(rem)).padStart(4, '0');
  el.classList.toggle('late', rem < 0);
}, 1000);

// Les cartes suivent toute variation de taille (onglets, rotation, clavier, barre du navigateur) : plus de zones grises
if (window.ResizeObserver) {
  let rq = 0;
  const ro = new ResizeObserver(() => {
    cancelAnimationFrame(rq);
    rq = requestAnimationFrame(() => {
      geo.invalidateSize({ animate: false });
      photo.invalidateSize({ animate: false });
      if (overlay && overlay._map) overlay._update();
    });
  });
  ro.observe($('#geomap'));
  ro.observe($('#photomap'));
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') setTimeout(() => { geo.invalidateSize(); photo.invalidateSize(); overlay && overlay._map && overlay._update(); }, 100);
});



// Interaction terrain. Les essais n'écrivent jamais dans S.race.
const hub=$('#launch'), screenLock=$('#wet'), toolsPanel=$('#tools');
for(let j=0;j<39;j++){
 const line=document.createElementNS('http://www.w3.org/2000/svg','ellipse');
 for(let [k,v] of Object.entries({cx:210,cy:60,rx:23+j*7,ry:9+j*5,transform:'rotate('+(18-Math.sin(j/9)*34)+' 200 70)',stroke:j%5?'#304d44':'#49635b',fill:'none'}))line.setAttribute(k,v)
 $('#relief').append(line)
}
function hubInfo(){
 $('#brief').textContent=dur()+' min · '+margin()+' min de marge · '+S.controls.length+' balises';
 const hints=[gridInfo?'Terrain chargé · contrôler les fonds':'Préparer le hors-ligne',H?'Calage enregistré · vérifier':S.photo?'Photo à aligner':'Photographier et aligner',S.controls.length?S.controls.length+' postes · vérifier les interdits':'Vérifier les postes et interdits',S.plan?S.plan.score+' pts prévus · vérifier le circuit':'Régler l’allure et la marge'];
 $$('.steps sub').forEach((el,i)=>el.textContent=hints[i]);
 $('#field').firstChild.textContent=S.race.startTime?'Reprendre la course ':'Ouvrir la course ';
}
function lighting(){
 const on=document.documentElement.classList.contains('night');
 $('.lamp').textContent=on?'Contraste':'Nuit rouge';$('#btnNight').textContent=on?'Normal':'Nuit';
}
$('.lamp').onclick=()=>$('#btnNight').click();$('#btnNight').addEventListener('click',lighting);lighting();
$('#menu').onclick=()=>{toolsPanel.hidden=true;hubInfo();hub.hidden=false};
function openPage(page){
 hub.hidden=true;toolsPanel.hidden=true;showTab(page);
 if(page==='course'||page==='troncon')startPosition();
 requestAnimationFrame(()=>{geo.invalidateSize();photo.invalidateSize()})
}
$$('[data-go]').forEach(b=>b.onclick=()=>openPage(b.dataset.go));
$('#field').onclick=()=>{
 $('#advice').textContent=(S.plan?'Vérifie le circuit et les passages interdits. ':'Circuit non préparé. Pour naviguer, commence par Terrain et Carte papier. ')+(S.finishAt?'Heure limite '+S.finishAt+'. ':S.race.startTime?'Chrono en cours. ':'Lance le chrono avec Départ. ')+'Le GPS sera demandé. Utilise-le seulement si autorisé.';
 $('#ask').showModal()
}
$('#enter').onclick=()=>{$('#ask').close();openPage('course')};$('#cancel').onclick=()=>$('#ask').close();
$('#btnHere').addEventListener('click',startPosition,true);
function hold(id,ms,run){
 const b=$(id);let active=null,timer;
 const stop=()=>{clearTimeout(timer);active=null;b.classList.remove('pressed')};
 b.style.setProperty('--time',ms+'ms');
 b.oncontextmenu=e=>e.preventDefault();
 b.onpointerdown=e=>{
 if(!e.isPrimary||e.button!==0||active!==null)return stop();
 b.setPointerCapture(e.pointerId);active=e.pointerId;b.classList.add('pressed');
 const target=S.race.target;
 timer=setTimeout(()=>{stop();if(document.hidden||b.disabled||!b.getClientRects().length||id==='#glove'&&target!==S.race.target)return;
 navigator.vibrate?.([60,60,90]);run()},ms)
 };
 b.onpointermove=e=>{if(active!==e.pointerId)return;let r=b.getBoundingClientRect();if(e.clientX<r.left-10||e.clientX>r.right+10||e.clientY<r.top-10||e.clientY>r.bottom+10)stop()};
 b.onlostpointercapture=b.onpointerup=b.onpointercancel=stop;
 b.onclick=e=>{if(e.detail===0&&e.isTrusted)run()};
 window.addEventListener('blur',stop);document.addEventListener('visibilitychange',stop)
}
function shield(){
 screenLock.hidden=false;document.querySelectorAll('body > :not(#wet):not(script)').forEach(e=>{if(!e.inert){e.inert=true;e.dataset.rain='1'}});$('#dry').focus()
}
$('#rain').onclick=$('#tryRain').onclick=shield;
hold('#dry',1200,()=>{screenLock.hidden=true;$$('[data-rain]').forEach(e=>{e.inert=false;delete e.dataset.rain});if(!$('#drill').hidden&&stage===1){stage++;practice()}});
let stage=0;
function practice(){
 const [post,msg,action]=[['Balise 31','Maintiens le grand bouton pour pointer. Relâche avant la fin pour annuler.','Pointer 31 · 0,7 s'],['Pluie','Touche Pluie, puis maintiens le bouton de déverrouillage pendant 1,2 seconde.','31 validée'],['Retour','Maintiens Retour pour afficher le trajet vers l’arrivée.','31 validée'],['Arrivée','Gestes terminés. Le test n’a modifié ni ton circuit ni tes pointages.','Rejouer · 0,7 s']][stage];
 $('#stage').textContent='GESTES TERRAIN   /   '+(stage+1)+' SUR 4';
 $('#post').textContent=post;$('#prompt').textContent=msg;$('#tryPunch').textContent=action;
 $('#courseLine').textContent=stage===3?'31 ━━━━━ ◎':'△ ━━━ '+(stage?'✓':'31')+' ┄┄ 32';
 $('#tryPunch').disabled=stage===1||stage===2;$('#tryHome').disabled=stage!==2
}
$('#try').onclick=()=>{stage=0;practice();$('#drill').hidden=false};
$('#quit').onclick=()=>$('#drill').hidden=true;
hold('#tryPunch',700,()=>{stage=stage===3?0:1;practice()});
hold('#tryHome',1000,()=>{stage=3;practice()});
$('#moreRace').onclick=()=>{toolsPanel.hidden=false;toolsPanel.scrollTop=0};
$('#fold').onclick=()=>toolsPanel.hidden=true;
$('#clock').onclick=()=>{if(S.finishAt||S.race.startTime)return;
 if(confirm('Lancer maintenant les '+dur()+' minutes de course ?')){S.race.startTime=Date.now();save();syncDock()}};
hold('#endClock',1000,()=>{if(confirm('Remettre le chrono à zéro en conservant les pointages ?')){S.race.startTime=null;save();syncDock()}});
var returnLine=null;
function syncDock(){
 const t=targetCtl(),undo=lastPunch&&Date.now()-lastPunch.t<UNDO_MS;
 $('#glove').disabled=!!returnLine||(!t&&!undo);
 $('#glove').textContent=returnLine?'Trajet retour':undo||t&&S.race.visited.includes(t.id)?$('#btnPunch').textContent+' · 0,7 s':t?'Pointer '+t.num+' · 0,7 s':'Aucune cible';
 $('#clock').disabled=!!(S.finishAt||S.race.startTime);$('#clock').textContent=S.finishAt?'Heure fixe':S.race.startTime?'En cours':'Départ';
 $('#homePath').textContent=returnLine?'Reprendre · 1 s':'Retour · 1 s'
}
hold('#glove',700,()=>{$('#btnPunch').click();syncDock()});
function exitReturn(){if(returnLine){returnLine.remove();returnLine=null;refreshLayers();syncDock()}}
hold('#homePath',1000,async()=>{
 if(returnLine)return exitReturn();
 if(!gridInfo||!H||!finishNode()||!cXY(finishNode()))return toast('Prépare le terrain et place une arrivée sur la carte calée.',4500);
 if(!gps||(!simOn&&(Date.now()-lastFix>30000||gps.acc>60)))return toast('Position absente ou imprécise. Vérifie la carte papier.',4500);
 try{
 busy('Recherche du retour…');
 const r=await call('route',{mode:'mixte',from:currentXY(),to:cXY(finishNode()),settings:S.settings});
 if(r.blocked||!isFinite(r.minutes)||!r.pts.length)throw Error('Trajet indisponible');
 returnLine=L.polyline(r.pts.map(xyToLL),{color:'#ffd04f',weight:8,interactive:false}).addTo(geo);
 legLayer.clearLayers();planLayer.clearLayers();geo.fitBounds(returnLine.getBounds(),{padding:[35,40],maxZoom:17});
 homeMin=r.minutes;homeAt=Date.now();updateHud();syncDock()
 }catch(e){exitReturn();toast('Retour non calculé · '+e.message,5000)}finally{busy(null)}
});
setInterval(()=>{if(currentTab==='course'){syncDock();if(returnLine)updateHud()}},500);
hubInfo();

// démarrage
(async function init() {
  bindSettings();
  if (S.origin) proj = makeProjection(S.origin.lat0, S.origin.lon0);
  renderSheets();
  for (const e of S.sheets) {
    if (e.id === SH()) continue;
    try { baked[e.id] = (await idbGet('forbidBaked:' + e.id)) || null; } catch { /* rien */ }
  }
  try {
    const blob = await idbGet('photo');
    if (blob && S.photo) await setPhotoBlob(blob, S.photo.w, S.photo.h);
  } catch (e) { console.warn(e); }
  recomputeH();
  try { refMap = (await idbGet('refMap')) || null; makeRefOverlay(); showRef(); } catch { refMap = null; }
  if (S.race.leg && S.race.leg.target === S.race.target) currentLeg = S.race.leg;
  try { forbidAuto = (await idbGet('forbidAuto')) || null; makeForbidOverlay(); } catch { forbidAuto = null; }
  showTab(localStorage.getItem('orientapilot26_tab') || 'zone');hubInfo();
  try {
    const osm = await idbGet('osm');
    if (osm && S.bbox) {
      busy('Préparation de la grille de terrain…');
      await buildGridFromOSM(osm);
      await applyForbiddenNow();
    }
  } catch (e) { toast('Erreur grille : ' + e.message); } finally { busy(null); hubInfo(); }
  if ('serviceWorker' in navigator) {
    // Mise à jour automatique : on vérifie à chaque ouverture et on recharge dès qu'une nouvelle version prend la main.
    const hadCtl = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadCtl || reloaded || currentTab === 'course') return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  }
})();

// Exposé pour les tests automatiques
window.__op = { S, geo, photo, get forbidAuto() { return forbidAuto; }, get H() { return H; }, get gridInfo() { return gridInfo; }, get gps() { return gps; }, imgToGeo, call, CLASS_LABELS };

const wrist=$('#wrist'), feedback=$('#feedback'), received=$('#received');
$('#testWrist').onclick=()=>{feedback.textContent=watchOn()?'Notifications activées sur le téléphone.':'Les alertes sont désactivées.';received.hidden=true;wrist.showModal()};
$('#closeWrist').onclick=()=>wrist.close();
$('#sendWrist').onclick=async()=>{
 const b=$('#sendWrist');b.disabled=true;feedback.textContent='Envoi en cours…';received.hidden=true;
 try{
 const sent=watchOn()?await alertAll('OrientaPilot · Test','Vérifie la réception sur ta Pixel Watch 4',[300,150,300],'test'):await setWatch(true);
 feedback.textContent=sent?'Notification envoyée au téléphone. Reçue au poignet ?':'Échec de l’envoi. Vérifie les autorisations de notifications du navigateur et recharge la page.';
 received.hidden=!sent
 }catch{feedback.textContent='Impossible d’activer les notifications ici.'}finally{b.disabled=false}
};
$('#yesWrist').onclick=()=>{feedback.textContent='Réception confirmée par toi à '+new Date().toLocaleTimeString('fr-FR')+'. Refais le test avant le départ.';received.hidden=true};
$('#noWrist').onclick=()=>{received.hidden=true;feedback.textContent='Vérifie le relais des notifications du navigateur vers la montre, le Bluetooth et le mode Ne pas déranger. Refais le test téléphone verrouillé.'};
$('#offWrist').onclick=()=>{setWatch(false);received.hidden=true;feedback.textContent='Relais des alertes désactivé.'};

