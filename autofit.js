// Calage automatique fin : on fait coïncider les traits noirs de la photo (chemins, routes)
// avec les routes et chemins OpenStreetMap, en partant d'un calage grossier (2 points ou superposition).
import { computeTransform, applyH } from './homography.js';
import { rgbToHsv } from './forbid.js';

/** Distance (m) de chaque cellule à la route/au chemin le plus proche (chanfrein 3-4), tronquée à maxM. */
export function roadDistance(g, classes, maxM = 60) {
  const { W, H, cell } = g;
  const BIG = 1e9;
  const d = new Float32Array(W * H).fill(BIG);
  for (let i = 0; i < W * H; i++) if (classes.has(g.cls[i])) d[i] = 0;
  const a = cell, b = cell * Math.SQRT2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + a);
    if (y > 0) {
      v = Math.min(v, d[i - W] + a);
      if (x > 0) v = Math.min(v, d[i - W - 1] + b);
      if (x < W - 1) v = Math.min(v, d[i - W + 1] + b);
    }
    d[i] = v;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x;
    let v = d[i];
    if (x < W - 1) v = Math.min(v, d[i + 1] + a);
    if (y < H - 1) {
      v = Math.min(v, d[i + W] + a);
      if (x < W - 1) v = Math.min(v, d[i + W + 1] + b);
      if (x > 0) v = Math.min(v, d[i + W - 1] + b);
    }
    d[i] = Math.min(v, maxM);
  }
  return d;
}

/** Points des traits noirs/foncés et peu colorés de la photo (chemins, routes), en px d'analyse. */
export function darkLinePoints(rgba, w, h, max = 5000, seed = 7) {
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = (rgba[4 * i] + rgba[4 * i + 1] + rgba[4 * i + 2]) / 3;
  // fond local = maximum sur 9 px
  const r = 4, tmp = new Float32Array(w * h), mx = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) if (lum[y * w + k] > m) m = lum[y * w + k];
    tmp[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) if (tmp[k * w + x] > m) m = tmp[k * w + x];
    mx[y * w + x] = m;
  }
  const cand = [];
  const bx = w * 0.03, by = h * 0.03;
  for (let y = by | 0; y < h - by; y++) for (let x = bx | 0; x < w - bx; x++) {
    const i = y * w + x;
    if (lum[i] > 0.5 * mx[i] || mx[i] < 60) continue;
    const [, s] = rgbToHsv(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]);
    if (s > 0.45) continue;
    cand.push(x, y);
  }
  // tirage régulier pseudo-aléatoire
  let st = seed >>> 0;
  const rnd = () => ((st = (st * 1664525 + 1013904223) >>> 0) / 4294967296);
  const n = cand.length / 2;
  const out = [];
  if (n <= max) { for (let k = 0; k < n; k++) out.push([cand[2 * k], cand[2 * k + 1]]); return out; }
  for (let k = 0; k < max; k++) { const j = Math.floor(rnd() * n); out.push([cand[2 * j], cand[2 * j + 1]]); }
  return out;
}

/**
 * Affinage.
 * pts : points photo (px photo) ; H0 : photo -> XY local ; g + dist : grille et distance aux routes ;
 * anchors : [{img, xy}] points de calage posés à la main (on reste près d'eux).
 * Renvoie {H, before, after} (distance moyenne tronquée en m).
 */
export function autoFit(pts, H0, g, dist, anchors = [], opts = {}) {
  let T = opts.maxM ?? 60; // distance tronquée (m), réduite au fil des passes
  const sigA = opts.anchorM ?? 25; // tolérance sur les points posés à la main
  const look = (x, y) => {
    const c = Math.floor((x - g.x0) / g.cell), r = Math.floor((y - g.y0) / g.cell);
    if (c < 0 || r < 0 || c >= g.W || r >= g.H) return T;
    const v = dist[r * g.W + c];
    return v < T ? v : T;
  };
  const loss = (Hm) => {
    let s = 0;
    for (const p of pts) { const q = applyH(Hm, p); s += look(q[0], q[1]); }
    s /= pts.length;
    for (const a of anchors) { const q = applyH(Hm, a.img); const e = Math.hypot(q[0] - a.xy[0], q[1] - a.xy[1]) / sigA; s += 2 * e * e / Math.max(1, anchors.length); }
    return s;
  };
  // paramètres : position terrain des 4 coins de la photo
  const { w, h } = opts.size;
  const corners = [[0, 0], [w, 0], [w, h], [0, h]];
  let P = corners.map((c) => applyH(H0, c));
  const toH = (Q) => computeTransform(corners, Q).H;
  const centre = () => [P.reduce((a, p) => a + p[0], 0) / 4, P.reduce((a, p) => a + p[1], 0) / 4];
  let best = loss(H0);
  const before = best;
  const levels = opts.levels ?? [T, Math.min(T, 30), Math.min(T, 15)];
  const tryQ = (Q) => { let Hm; try { Hm = toH(Q); } catch { return false; } const v = loss(Hm); if (v < best - 1e-6) { best = v; P = Q; return true; } return false; };
  // étape 1 : déplacement / rotation / échelle d'ensemble (recherche grossière puis fine)
  const sim = (dx, dy, th, k) => {
    const [cx, cy] = centre(), c = Math.cos(th) * k, s = Math.sin(th) * k;
    return P.map(([x, y]) => [cx + c * (x - cx) - s * (y - cy) + dx, cy + s * (x - cx) + c * (y - cy) + dy]);
  };
  const span = Math.hypot(P[2][0] - P[0][0], P[2][1] - P[0][1]);
  for (let L = 0; L < levels.length; L++) {
  T = levels[L];
  best = loss(toH(P));
  let steps = L === 0 ? [opts.searchM ?? 80, 0.05, 0.05] : [10, 0.01, 0.01]; // m, rad, échelle
  for (let it = 0; it < 7; it++) {
    let moved = true, guard = 0;
    while (moved && guard++ < 40) {
      moved = false;
      const [st, sr, sk] = steps;
      for (const q of [sim(st, 0, 0, 1), sim(-st, 0, 0, 1), sim(0, st, 0, 1), sim(0, -st, 0, 1), sim(0, 0, sr, 1), sim(0, 0, -sr, 1), sim(0, 0, 0, 1 + sk), sim(0, 0, 0, 1 - sk)]) if (tryQ(q)) { moved = true; break; }
    }
    steps = steps.map((v) => v / 2);
  }
  // étape 2 : chaque coin (perspective de la photo)
  let stepC = Math.max(5, span * (L === 0 ? 0.01 : 0.004));
  for (let it = 0; it < 6; it++) {
    let moved = true, guard = 0;
    while (moved && guard++ < 60) {
      moved = false;
      for (let k = 0; k < 4; k++) for (const [dx, dy] of [[stepC, 0], [-stepC, 0], [0, stepC], [0, -stepC]]) {
        const Q = P.map((p, j) => (j === k ? [p[0] + dx, p[1] + dy] : p));
        if (tryQ(Q)) moved = true;
      }
    }
    stepC /= 2;
  }
  }
  T = levels[0];
  return { H: toH(P), corners: P, before, after: loss(toH(P)) };
}

