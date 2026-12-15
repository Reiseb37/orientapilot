// Plus court chemin (en temps) sur grille de coûts : A*, Dijkstra, lissage.
import { xyToCell, cellToXY } from './raster.js';

class MinHeap {
  constructor(cap = 1 << 16) {
    this.ids = new Int32Array(cap);
    this.pr = new Float64Array(cap);
    this.n = 0;
  }
  push(id, p) {
    if (this.n === this.ids.length) {
      const ids = new Int32Array(this.n * 2); ids.set(this.ids); this.ids = ids;
      const pr = new Float64Array(this.n * 2); pr.set(this.pr); this.pr = pr;
    }
    let i = this.n++;
    const ids = this.ids, pr = this.pr;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (pr[par] <= p) break;
      ids[i] = ids[par]; pr[i] = pr[par]; i = par;
    }
    ids[i] = id; pr[i] = p;
  }
  pop() {
    const ids = this.ids, pr = this.pr;
    const top = ids[0];
    this.topPr = pr[0];
    const n = --this.n;
    if (n > 0) {
      const id = ids[n], p = pr[n];
      let i = 0;
      for (;;) {
        let l = 2 * i + 1;
        if (l >= n) break;
        if (l + 1 < n && pr[l + 1] < pr[l]) l++;
        if (pr[l] >= p) break;
        ids[i] = ids[l]; pr[i] = pr[l]; i = l;
      }
      ids[i] = id; pr[i] = p;
    }
    return top;
  }
}

// Facteur de pente d'après la fonction de Tobler, normalisé à 1 au mieux (légère descente).
export function slopeFactor(s) {
  const f = Math.exp(3.5 * (Math.abs(s + 0.05) - 0.05));
  return f < 1 ? 1 : f > 6 ? 6 : f;
}

export function costGrid(g, table) {
  const cost = new Float32Array(g.W * g.H);
  for (let i = 0; i < cost.length; i++) cost[i] = table[g.cls[i]];
  return cost;
}

const DC = [1, -1, 0, 0, 1, 1, -1, -1];
const DR = [0, 0, 1, -1, 1, -1, 1, -1];

function cellIndex(g, xy) {
  const [c, r] = xyToCell(g, xy[0], xy[1]);
  if (c < 0 || r < 0 || c >= g.W || r >= g.H) throw new Error('Point hors de la zone téléchargée');
  return r * g.W + c;
}

// Exploration générique. target = -1 pour Dijkstra complet.
function search(g, cost, startIdx, target, minCost) {
  const N = g.W * g.H;
  const dist = new Float32Array(N).fill(Infinity);
  const prev = target >= 0 ? new Int32Array(N).fill(-1) : null;
  const closed = new Uint8Array(N);
  const heap = new MinHeap();
  const W = g.W, cell = g.cell, SQ2 = Math.SQRT2 * cell, elev = g.elev || null;
  const tc = target >= 0 ? target % W : 0, tr = target >= 0 ? (target / W) | 0 : 0;
  const h = (i) => (target < 0 ? 0 : Math.hypot((i % W) - tc, ((i / W) | 0) - tr) * cell * minCost);
  dist[startIdx] = 0;
  heap.push(startIdx, h(startIdx));
  // coût effectif : départ/arrivée jamais bloqués
  const cAt = (i) => {
    const v = cost[i];
    if (i === startIdx || i === target) return Math.min(v, 3);
    return v;
  };
  while (heap.n) {
    const i = heap.pop();
    if (closed[i]) continue;
    closed[i] = 1;
    if (i === target) break;
    const c = i % W, r = (i / W) | 0;
    const ci = cAt(i);
    for (let k = 0; k < 8; k++) {
      const nc = c + DC[k], nr = r + DR[k];
      if (nc < 0 || nr < 0 || nc >= W || nr >= g.H) continue;
      const j = nr * W + nc;
      if (closed[j]) continue;
      const cj = cAt(j);
      if (cj === Infinity) continue;
      let w;
      if (k < 4) w = cell * (ci + cj) * 0.5;
      else {
        // diagonale : on ne se faufile pas entre deux cellules barrières
        const s1 = cost[r * W + nc], s2 = cost[nr * W + c];
        const side = Math.min(s1, s2);
        if (side === Infinity) continue;
        w = SQ2 * Math.max((ci + cj) * 0.5, side);
      }
      if (elev) w *= slopeFactor((elev[j] - elev[i]) / (k < 4 ? cell : SQ2));
      const nd = dist[i] + w;
      if (nd < dist[j]) {
        dist[j] = nd;
        if (prev) prev[j] = i;
        heap.push(j, nd + h(j));
      }
    }
  }
  return { dist, prev };
}

export function minOf(table) {
  let m = Infinity;
  for (const v of table) if (v > 0 && v < m) m = v;
  return m;
}

// Altitude interpolée (bilinéaire entre centres de cellules).
export function elevAt(g, x, y) {
  const fx = Math.min(g.W - 1.001, Math.max(0, (x - g.x0) / g.cell - 0.5));
  const fy = Math.min(g.H - 1.001, Math.max(0, (y - g.y0) / g.cell - 0.5));
  const c = Math.floor(fx), r = Math.floor(fy), u = fx - c, v = fy - r, W = g.W, e = g.elev;
  return e[r * W + c] * (1 - u) * (1 - v) + e[r * W + c + 1] * u * (1 - v) + e[(r + 1) * W + c] * (1 - u) * v + e[(r + 1) * W + c + 1] * u * v;
}

// Coût d'un segment droit (somme coût×longueur), échantillonné tous les cell/2.
export function lineCost(g, cost, a, b) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(1, Math.ceil(len / (g.cell / 2)));
  const step = len / n;
  let s = 0;
  const elev = g.elev;
  let prevE = elev ? elevAt(g, a[0], a[1]) : NaN;
  for (let k = 0; k < n; k++) {
    const t = (k + 0.5) / n;
    const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
    const c = Math.floor((x - g.x0) / g.cell), r = Math.floor((y - g.y0) / g.cell);
    if (c < 0 || r < 0 || c >= g.W || r >= g.H) return Infinity;
    const i = r * g.W + c;
    const v = cost[i];
    if (v === Infinity) return Infinity;
    let f = 1;
    if (elev) {
      // pente estimée sur le pas (demi-pas au premier échantillon)
      const e = elevAt(g, x, y);
      f = slopeFactor((e - prevE) / (k === 0 ? step / 2 : step));
      prevE = e;
    }
    s += v * step * f;
  }
  return s;
}

// Lissage "corde tendue" : on remplace des portions par des segments droits
// tant que cela ne coûte pas plus cher.
export function smooth(g, cost, pts, tol = 1.0) {
  if (pts.length <= 2) return pts;
  const cum = [0];
  const at = (p) => {
    const c = Math.min(g.W - 1, Math.max(0, Math.floor((p[0] - g.x0) / g.cell)));
    const r = Math.min(g.H - 1, Math.max(0, Math.floor((p[1] - g.y0) / g.cell)));
    return Math.min(cost[r * g.W + c], 3);
  };
  for (let k = 1; k < pts.length; k++) {
    const d = Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
    cum.push(cum[k - 1] + d * Math.max((at(pts[k - 1]) + at(pts[k])) / 2, 1));
  }
  const out = [pts[0]];
  let a = 0;
  const LOOK = 300;
  while (a < pts.length - 1) {
    let best = a + 1;
    const lim = Math.min(pts.length - 1, a + LOOK);
    for (let j = a + 2; j <= lim; j++) {
      const lc = lineCost(g, cost, pts[a], pts[j]);
      if (lc < Infinity && lc <= (cum[j] - cum[a]) * tol + 0.5) best = j;
    }
    out.push(pts[best]);
    a = best;
  }
  return out;
}

// Itinéraire entre deux points (coordonnées locales). Renvoie {pts, costM, lengthM}.
export function routeAStar(g, cost, minCost, from, to) {
  const s = cellIndex(g, from), t = cellIndex(g, to);
  const { dist, prev } = search(g, cost, s, t, minCost);
  if (dist[t] === Infinity) throw new Error('Aucun passage trouvé');
  const cells = [];
  for (let i = t; i !== -1; i = prev[i]) cells.push(i);
  cells.reverse();
  let pts = cells.map((i) => cellToXY(g, i % g.W, (i / g.W) | 0));
  pts[0] = from; pts[pts.length - 1] = to;
  pts = smooth(g, cost, pts);
  let lengthM = 0;
  for (let k = 1; k < pts.length; k++) lengthM += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
  return { pts, costM: dist[t], lengthM };
}

// Dijkstra d'un point vers toute la grille ; renvoie les coûts aux cibles.
export function costsFrom(g, cost, from, targets) {
  const s = cellIndex(g, from);
  const { dist } = search(g, cost, s, -1, 1);
  return targets.map((t) => {
    let i;
    try { i = cellIndex(g, t); } catch { return Infinity; }
    if (dist[i] < Infinity) return dist[i];
    // cible dans une cellule infranchissable (erreur OSM) : on prend le voisinage
    const c = i % g.W, r = (i / g.W) | 0;
    let best = Infinity;
    for (let dr = -2; dr <= 2; dr++)
      for (let dc = -2; dc <= 2; dc++) {
        const cc = c + dc, rr = r + dr;
        if (cc < 0 || rr < 0 || cc >= g.W || rr >= g.H) continue;
        const d = dist[rr * g.W + cc] + Math.hypot(dc, dr) * g.cell * 3;
        if (d < best) best = d;
      }
    return best;
  });
}

