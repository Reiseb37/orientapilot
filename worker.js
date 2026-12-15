// Web Worker : construction de la grille, itinéraires, matrice et optimisation.
import { makeProjection } from './geo.js';
import { osmToFeatures } from './osm.js';
import { buildGrid, downsample } from './raster.js';
import { costTable } from './costs.js';
import { costGrid, routeAStar, costsFrom, minOf, lineCost } from './route.js';
import { optimize } from './optimizer.js';
import { applyForbidden } from './forbid.js';
import { buildElevation, decodeTerrarium, TERRARIUM } from './elev.js';

async function fetchTerrarium(z, x, y) {
  const r = await fetch(TERRARIUM.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const bmp = await createImageBitmap(await r.blob());
  const cv = new OffscreenCanvas(256, 256);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  return decodeTerrarium(ctx.getImageData(0, 0, 256, 256).data);
}

let grid = null, coarse = null, baseCls = null;
const cache = new Map(); // clé mode+réglages -> {cost, ccost, table}

function costsFor(mode, settings) {
  const key = mode + JSON.stringify(settings);
  if (!cache.has(key)) {
    const table = costTable(mode, settings);
    cache.set(key, { table, cost: costGrid(grid, table), ccost: costGrid(coarse, table), min: minOf(table) });
    if (cache.size > 6) cache.delete(cache.keys().next().value);
  }
  return cache.get(key);
}

const handlers = {
  async build({ osm, origin, bboxXY, cell, relief }) {
    const proj = makeProjection(origin.lat0, origin.lon0);
    const feats = osmToFeatures(osm, proj);
    grid = buildGrid(feats, bboxXY, cell || 5);
    let elev = { ok: false };
    if (relief !== false) {
      try { elev = await buildElevation(grid, proj, fetchTerrarium); } catch (e) { elev = { ok: false, error: e.message }; }
    }
    baseCls = grid.cls.slice();
    coarse = downsample(grid, 2);
    cache.clear();
    return { W: grid.W, H: grid.H, cell: grid.cell, x0: grid.x0, y0: grid.y0, features: feats.length, cls: grid.cls.slice(), elev };
  },

  // Interdictions de la carte de course (auto + manuelles) appliquées sur la grille de base
  forbid({ auto, Hinv, manual, sheets }) {
    if (!grid) throw new Error('Zone non chargée');
    grid.cls.set(baseCls);
    // plusieurs feuilles (A3 + A5…) : on applique les interdits de chacune
    const list = sheets || [{ auto, Hinv, manual }];
    for (const sh of list) if (sh.auto || (sh.manual && sh.manual.length)) applyForbidden(grid, sh.auto, sh.Hinv, sh.manual || []);
    let nz = 0, nr = 0;
    for (const v of grid.cls) { if (v === 20) nz++; else if (v === 21) nr++; }
    // hors de toutes les cartes photographiées : infranchissable
    const quads = list.map((sh) => sh.quad).filter(Boolean);
    if (quads.length) {
      const { W, H, cell, x0, y0 } = grid;
      const xs = new Float64Array(16);
      for (let r = 0; r < H; r++) {
        const y = y0 + (r + 0.5) * cell;
        const inside = new Uint8Array(W);
        for (const q of quads) {
          let n = 0;
          for (let k = 0; k < q.length; k++) {
            const [ax, ay] = q[k], [bx, by] = q[(k + 1) % q.length];
            if ((ay <= y) !== (by <= y)) xs[n++] = ax + ((y - ay) * (bx - ax)) / (by - ay);
          }
          const arr = Array.from(xs.subarray(0, n)).sort((a, b) => a - b);
          for (let k = 0; k + 1 < arr.length; k += 2) {
            const c0 = Math.max(0, Math.ceil((arr[k] - x0) / cell - 0.5)), c1 = Math.min(W - 1, Math.floor((arr[k + 1] - x0) / cell - 0.5));
            for (let c = c0; c <= c1; c++) inside[c] = 1;
          }
        }
        for (let c = 0; c < W; c++) if (!inside[c]) grid.cls[r * W + c] = 20;
      }
    }
    coarse = downsample(grid, 2);
    cache.clear();
    return { zoneM2: nz * grid.cell * grid.cell, routeCells: nr, cls: grid.cls.slice() };
  },

  // Tronçon : {mode, from, to, settings} -> {pts, lengthM, minutes}
  // (un point hors carte ou dans un interdit, ex. position GPS, est ramené à la cellule libre la plus proche)
  route({ mode, from, to, settings }) {
    if (!grid) throw new Error('Zone non chargée');
    const c = costsFor(mode, settings);
    const mix = costsFor('mixte', settings);
    if (mode === 'direct') {
      const lc = lineCost(grid, mix.cost, from, to);
      const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
      const blocked = lc === Infinity;
      // ligne droite bloquée (eau, bâtiment…) : estimation grossière
      const est = blocked ? len * 2 : lc;
      return { pts: [from, to], lengthM: len, minutes: (est * settings.pace) / 1000, blocked };
    }
    const f2 = snapFree(grid, c.cost, from), t2 = snapFree(grid, c.cost, to);
    const r = routeAStar(grid, c.cost, c.min, f2, t2);
    if (f2 !== from) { r.pts.unshift(from); r.lengthM += Math.hypot(f2[0] - from[0], f2[1] - from[1]); }
    if (t2 !== to) { r.pts.push(to); r.lengthM += Math.hypot(t2[0] - to[0], t2[1] - to[1]); }
    // le temps est toujours estimé avec les coûts "réels" (mixte)
    let real = 0;
    for (let k = 1; k < r.pts.length; k++) {
      const v = lineCost(grid, mix.cost, r.pts[k - 1], r.pts[k]);
      real += isFinite(v) ? v : Math.hypot(r.pts[k][0] - r.pts[k - 1][0], r.pts[k][1] - r.pts[k - 1][1]) * 3;
    }
    return { pts: r.pts, lengthM: r.lengthM, minutes: (real * settings.pace) / 1000 };
  },

  // Matrice des temps (minutes, temps de poste inclus à l'arrivée sur une balise)
  matrix({ points, isControl, settings, mode }, progress) {
    if (!grid) throw new Error('Zone non chargée');
    const c = costsFor(mode || 'mixte', settings);
    const n = points.length;
    const T = [];
    for (let i = 0; i < n; i++) {
      const d = costsFrom(coarse, c.ccost, snapFree(coarse, c.ccost, points[i]), points.map((p) => snapFree(coarse, c.ccost, p)));
      T.push(d.map((v, j) => (i === j ? 0 : (v * settings.pace) / 1000 + (isControl[j] ? settings.controlTime : 0))));
      progress((i + 1) / n);
    }
    return T;
  },

  optimize({ T, scores, start, finish, budget, visited, iterations }) {
    return optimize(T, scores, start, finish, budget, { visited: new Set(visited || []), iterations: iterations || 3000 });
  },
};

// cellule franchissable la plus proche (jusqu'à ~500 m), sinon le point lui-même
function snapFree(g, cost, p) {
  const c0 = Math.floor((p[0] - g.x0) / g.cell), r0 = Math.floor((p[1] - g.y0) / g.cell);
  const ok = (c, r) => c >= 0 && r >= 0 && c < g.W && r < g.H && cost[r * g.W + c] < Infinity;
  if (ok(c0, r0)) return p;
  const R = Math.ceil(500 / g.cell);
  for (let d = 1; d <= R; d++) {
    let best = null, bd = Infinity;
    for (let dr = -d; dr <= d; dr++) for (let dc = -d; dc <= d; dc++) {
      if (Math.max(Math.abs(dr), Math.abs(dc)) !== d) continue;
      if (!ok(c0 + dc, r0 + dr)) continue;
      const dd = dr * dr + dc * dc;
      if (dd < bd) { bd = dd; best = [g.x0 + (c0 + dc + 0.5) * g.cell, g.y0 + (r0 + dr + 0.5) * g.cell]; }
    }
    if (best) return best;
  }
  return p;
}

self.onmessage = async (e) => {
  const { id, type, payload } = e.data;
  try {
    const result = await handlers[type](payload, (p) => self.postMessage({ id, progress: p }));
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};

