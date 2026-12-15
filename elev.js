// Altitudes (tuiles "terrarium" AWS, libres) échantillonnées sur la grille.
export const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

function lonLatToPixel(lon, lat, z) {
  const n = 256 * 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  return [x, y];
}

export function decodeTerrarium(rgba) {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = rgba[4 * i] * 256 + rgba[4 * i + 1] + rgba[4 * i + 2] / 256 - 32768;
  return out;
}

/**
 * Remplit g.elev (Float32Array W*H).
 * @param fetchTile async (z,x,y) => Float32Array(65536) | null
 */
export async function buildElevation(g, proj, fetchTile, z = 13) {
  const [latA, lonA] = proj.toLatLon(g.x0, g.y0);
  const [latB, lonB] = proj.toLatLon(g.x0 + g.W * g.cell, g.y0 + g.H * g.cell);
  const [px0, py1] = lonLatToPixel(lonA, latA, z);
  const [px1, py0] = lonLatToPixel(lonB, latB, z);
  const tx0 = Math.floor(px0 / 256) , tx1 = Math.floor(px1 / 256);
  const ty0 = Math.floor(py0 / 256), ty1 = Math.floor(py1 / 256);
  const tiles = new Map();
  const jobs = [];
  for (let tx = tx0; tx <= tx1; tx++)
    for (let ty = ty0; ty <= ty1; ty++)
      jobs.push(fetchTile(z, tx, ty).then((d) => tiles.set(tx + ',' + ty, d)).catch(() => tiles.set(tx + ',' + ty, null)));
  await Promise.all(jobs);
  let missing = 0;
  const px = (X, Y) => {
    const tx = Math.floor(X / 256), ty = Math.floor(Y / 256);
    const t = tiles.get(tx + ',' + ty);
    if (!t) { missing++; return NaN; }
    return t[(Y - ty * 256) * 256 + (X - tx * 256)];
  };
  const elev = new Float32Array(g.W * g.H);
  for (let r = 0; r < g.H; r++) {
    for (let c = 0; c < g.W; c++) {
      const [lat, lon] = proj.toLatLon(g.x0 + (c + 0.5) * g.cell, g.y0 + (r + 0.5) * g.cell);
      const [X, Y] = lonLatToPixel(lon, lat, z);
      const x = X - 0.5, y = Y - 0.5;
      const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
      const v = px(xi, yi) * (1 - fx) * (1 - fy) + px(xi + 1, yi) * fx * (1 - fy) + px(xi, yi + 1) * (1 - fx) * fy + px(xi + 1, yi + 1) * fx * fy;
      elev[r * g.W + c] = v;
    }
  }
  if (missing > 0) return { ok: false, tiles: tiles.size };
  g.elev = elev;
  let mn = Infinity, mx = -Infinity;
  for (const v of elev) { if (v < mn) mn = v; if (v > mx) mx = v; }
  return { ok: true, tiles: tiles.size, min: mn, max: mx };
}

