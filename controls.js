// Détection automatique des postes sur la photo de la carte de course :
// cercles violets (balises), triangle (départ), double cercle (arrivée).
import { rgbToHsv } from './forbid.js';

// masque violet un peu plus tolérant que celui des interdits (cercles fins, photo sombre)
export function purpleMask(rgba, w, h, sMin = 0.16) {
  const m = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = rgba[4 * i], g = rgba[4 * i + 1], b = rgba[4 * i + 2];
    const [hu, s, v] = rgbToHsv(r, g, b);
    if (hu >= 255 && hu <= 350 && s >= sMin && v >= 0.22 && g < r && g < b) m[i] = 1;
  }
  return m;
}

/**
 * Cercles de rayon rMin..rMax (en m) par transformée de Hough.
 * Renvoie [{x, y, r (px), score (part du cercle couverte), fill (part de l'intérieur violet)}].
 */
export function houghCircles(mask, w, h, mPerPx, opts = {}) {
  const r0 = Math.max(4, Math.floor((opts.rMinM ?? 25) / mPerPx)), r1 = Math.ceil((opts.rMaxM ?? 36) / mPerPx);
  const NA = 48;
  const found = [];
  const cosA = new Float64Array(NA), sinA = new Float64Array(NA);
  for (let a = 0; a < NA; a++) { cosA[a] = Math.cos((2 * Math.PI * a) / NA); sinA[a] = Math.sin((2 * Math.PI * a) / NA); }
  // couverture réelle d'un cercle : part des 48 directions où le masque est présent (±1 px)
  const cover = (cx, cy, r) => {
    let n = 0;
    for (let a = 0; a < NA; a++) {
      let hit = 0;
      for (let dr = -1; dr <= 1 && !hit; dr++) {
        const x = Math.round(cx + (r + dr) * cosA[a]), y = Math.round(cy + (r + dr) * sinA[a]);
        if (x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x]) hit = 1;
      }
      n += hit;
    }
    return n / NA;
  };
  const fillAt = (cx, cy, r) => {
    let n = 0, t = 0;
    const ri = r * 0.6;
    for (let y = Math.ceil(cy - ri); y <= cy + ri; y++) for (let x = Math.ceil(cx - ri); x <= cx + ri; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > ri * ri || x < 0 || y < 0 || x >= w || y >= h) continue;
      t++; n += mask[y * w + x];
    }
    return t ? n / t : 1;
  };
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) pts.push(x, y);
  if (pts.length / 2 > 900000) return [];
  const acc = new Uint16Array(w * h);
  for (let r = r0; r <= r1; r++) {
    acc.fill(0);
    const na = Math.max(16, Math.round(2 * Math.PI * r));
    const off = [];
    for (let a = 0; a < na; a++) off.push(Math.round(r * Math.cos((2 * Math.PI * a) / na)), Math.round(r * Math.sin((2 * Math.PI * a) / na)));
    for (let i = 0; i < pts.length; i += 2) {
      const px = pts[i], py = pts[i + 1];
      for (let k = 0; k < off.length; k += 2) {
        const x = px + off[k], y = py + off[k + 1];
        if (x >= 0 && y >= 0 && x < w && y < h) acc[y * w + x]++;
      }
    }
    const thr = 0.55 * na;
    for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
      const v = acc[y * w + x];
      if (v < thr) continue;
      // maximum local
      let ok = true;
      for (let dy = -2; dy <= 2 && ok; dy++) for (let dx = -2; dx <= 2; dx++) if ((dx || dy) && acc[(y + dy) * w + x + dx] > v) { ok = false; break; }
      if (!ok) continue;
      found.push({ x, y, r, votes: v / na });
    }
  }
  // vérification et suppression des doublons
  found.sort((a, b) => b.votes - a.votes);
  const out = [];
  for (const c of found) {
    if (out.some((o) => Math.hypot(o.x - c.x, o.y - c.y) < Math.max(o.r, c.r))) continue;
    c.score = cover(c.x, c.y, c.r);
    c.fill = fillAt(c.x, c.y, c.r);
    // trait fin et isolé : peu d'encre juste à l'extérieur (r+3) et juste à l'intérieur (r-3)
    c.outer = cover(c.x, c.y, c.r + 3);
    c.inner = cover(c.x, c.y, Math.max(2, c.r - 3));
    c.sharp = c.score - Math.max(c.outer, c.inner);
    if (c.score >= (opts.minCover ?? 0.6) && c.fill <= (opts.maxFill ?? 0.25) && c.outer <= (opts.maxRing ?? 1) && c.inner <= (opts.maxRing ?? 1) && c.sharp >= (opts.minSharp ?? -1)) out.push(c);
  }
  return out;
}

// encre sombre par rapport au fond local (cercles violets imprimés sur jaune ou vert = bruns)
export function inkMask(rgba, w, h, ratio = 0.72, r = 4) {
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = (rgba[4 * i] + rgba[4 * i + 1] + rgba[4 * i + 2]) / 3;
  // maximum local séparable
  const tmp = new Float32Array(w * h), mx = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < w && lum[y * w + xx] > m) m = lum[y * w + xx]; }
    tmp[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < h && tmp[yy * w + x] > m) m = tmp[yy * w + x]; }
    mx[y * w + x] = m;
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (lum[i] < ratio * mx[i]) out[i] = 1;
  return out;
}

/**
 * Balises sur la photo : cercles violets, puis cercles foncés bien nets sur fond coloré.
 * mPerPx : mètres par pixel de l'image d'analyse.
 */
export function detectControls(rgba, w, h, mPerPx) {
  const pm = purpleMask(rgba, w, h);
  const a = houghCircles(pm, w, h, mPerPx, { minSharp: 0.3 });
  const im = inkMask(rgba, w, h, 0.8);
  const b = houghCircles(im, w, h, mPerPx, { minCover: 0.85, minSharp: 0.4, maxFill: 0.3 });
  const out = a.map((c) => ({ ...c, src: 'violet' }));
  for (const c of b) if (!out.some((o) => Math.hypot(o.x - c.x, o.y - c.y) < 1.5 * Math.max(o.r, c.r))) out.push({ ...c, src: 'encre' });
  // tous les cercles de balise ont la même taille : on écarte les trop petits (chiffres 0, 6, 8, 9…)
  if (out.length >= 3) {
    const rs = out.map((c) => c.r).sort((x, y) => x - y);
    const med = rs[rs.length >> 1];
    return out.filter((c) => c.r >= 0.85 * med && c.r <= 1.2 * med);
  }
  return out;
}

