// Rastérisation des features OSM en grille de classes (Uint8).
// Grille : origine (x0, y0) = coin sud-ouest en mètres locaux, cellule `cell` m,
// index = r * W + c, r croît vers le nord.
import { C, PATH_CLASSES, LINE_BARRIERS } from './costs.js';

export function makeGrid(x0, y0, W, H, cell) {
  return { x0, y0, W, H, cell, cls: new Uint8Array(W * H).fill(C.UNKNOWN) };
}

export function xyToCell(g, x, y) {
  return [Math.floor((x - g.x0) / g.cell), Math.floor((y - g.y0) / g.cell)];
}
export function cellToXY(g, c, r) {
  return [g.x0 + (c + 0.5) * g.cell, g.y0 + (r + 0.5) * g.cell];
}

function ringArea(r) {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
  return Math.abs(a / 2);
}

// Remplissage pair-impair par balayage de lignes, au centre des cellules.
export function fillPolygon(g, rings, value) {
  let ymin = Infinity, ymax = -Infinity;
  const edges = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      if (a[1] === b[1]) continue;
      edges.push([a[0], a[1], b[0], b[1]]);
      ymin = Math.min(ymin, a[1], b[1]);
      ymax = Math.max(ymax, a[1], b[1]);
    }
  }
  if (!edges.length) return;
  const r0 = Math.max(0, Math.floor((ymin - g.y0) / g.cell));
  const r1 = Math.min(g.H - 1, Math.floor((ymax - g.y0) / g.cell));
  const xs = [];
  for (let r = r0; r <= r1; r++) {
    const yc = g.y0 + (r + 0.5) * g.cell;
    xs.length = 0;
    for (const [ax, ay, bx, by] of edges) {
      if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - g.x0) / g.cell - 0.5));
      const c1 = Math.min(g.W - 1, Math.floor((xs[k + 1] - g.x0) / g.cell - 0.5));
      const base = r * g.W;
      for (let c = c0; c <= c1; c++) g.cls[base + c] = value;
    }
  }
}

// Trait épais : tampon carré le long du segment, pas = cellule/2 → trait 4-connexe.
export function drawLine(g, pts, value, widthM) {
  const half = Math.max(0, Math.round(widthM / g.cell / 2 - 0.5));
  const step = g.cell / 2;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const len = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(len / step));
    let pc = null, pr = null;
    for (let k = 0; k <= n; k++) {
      const x = ax + ((bx - ax) * k) / n, y = ay + ((by - ay) * k) / n;
      const c = Math.floor((x - g.x0) / g.cell), r = Math.floor((y - g.y0) / g.cell);
      // garantit la 4-connexité : si on saute en diagonale, on remplit le coin
      if (pc !== null && pc !== c && pr !== r) stamp(g, pc, r, half, value);
      stamp(g, c, r, half, value);
      pc = c; pr = r;
    }
  }
}

function stamp(g, c, r, half, value) {
  for (let dr = -half; dr <= half; dr++) {
    const rr = r + dr;
    if (rr < 0 || rr >= g.H) continue;
    for (let dc = -half; dc <= half; dc++) {
      const cc = c + dc;
      if (cc < 0 || cc >= g.W) continue;
      g.cls[rr * g.W + cc] = value;
    }
  }
}

// Construit la grille complète à partir des features (voir osm.js).
export function buildGrid(features, bboxXY, cell = 5) {
  const W = Math.ceil((bboxXY.maxX - bboxXY.minX) / cell);
  const H = Math.ceil((bboxXY.maxY - bboxXY.minY) / cell);
  const g = makeGrid(bboxXY.minX, bboxXY.minY, W, H, cell);
  const areas = features.filter((f) => f.rings);
  const lines = features.filter((f) => f.line);
  // Grandes surfaces d'abord, puis petites ; à priorité égale, la plus petite gagne.
  areas.forEach((f) => (f._area = f.rings.reduce((a, r) => Math.max(a, ringArea(r)), 0)));
  areas.sort((a, b) => a.prio - b.prio || b._area - a._area);
  for (const f of areas) fillPolygon(g, f.rings, f.cls);
  lines.sort((a, b) => a.prio - b.prio);
  for (const f of lines) drawLine(g, f.line, f.cls, f.width);
  return g;
}

// Sous-échantillonnage (facteur k) pour la matrice de l'optimiseur.
// Priorité : chemins (connectivité), puis barrières linéaires, puis classe majoritaire.
export function downsample(g, k) {
  const W = Math.ceil(g.W / k), H = Math.ceil(g.H / k);
  const out = makeGrid(g.x0, g.y0, W, H, g.cell * k);
  const counts = new Uint16Array(32);
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      counts.fill(0);
      let path = -1, barrier = -1;
      for (let dr = 0; dr < k; dr++) {
        const rr = r * k + dr;
        if (rr >= g.H) break;
        for (let dc = 0; dc < k; dc++) {
          const cc = c * k + dc;
          if (cc >= g.W) break;
          const v = g.cls[rr * g.W + cc];
          counts[v]++;
          if (PATH_CLASSES.has(v) && (path < 0 || v < path)) path = v;
          if (LINE_BARRIERS.has(v)) barrier = v;
        }
      }
      let v;
      if (path >= 0) v = path;
      else if (barrier >= 0) v = barrier;
      else {
        let best = 0;
        for (let i = 1; i < 32; i++) if (counts[i] > counts[best]) best = i;
        v = best;
      }
      out.cls[r * W + c] = v;
    }
  }
  if (g.elev) {
    out.elev = new Float32Array(W * H);
    for (let r = 0; r < H; r++)
      for (let c = 0; c < W; c++) {
        const rr = Math.min(g.H - 1, r * k + (k >> 1)), cc = Math.min(g.W - 1, c * k + (k >> 1));
        out.elev[r * W + c] = g.elev[rr * g.W + cc];
      }
  }
  return out;
}

