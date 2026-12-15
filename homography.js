// Homographie 2D par moindres carrés (DLT normalisée, h33 = 1).
// src, dst : tableaux de [x, y]. 4 points minimum (3 points -> affine).

function normalization(pts) {
  const n = pts.length;
  let cx = 0, cy = 0;
  for (const [x, y] of pts) { cx += x; cy += y; }
  cx /= n; cy /= n;
  let d = 0;
  for (const [x, y] of pts) d += Math.hypot(x - cx, y - cy);
  d = d / n || 1;
  const s = Math.SQRT2 / d;
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
}

export function applyH(H, p) {
  const w = H[6] * p[0] + H[7] * p[1] + H[8];
  return [(H[0] * p[0] + H[1] * p[1] + H[2]) / w, (H[3] * p[0] + H[4] * p[1] + H[5]) / w];
}

export function mul3(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
  return C;
}

export function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) throw new Error('Matrice non inversible');
  const r = [
    A, -(b * i - c * h), b * f - c * e,
    B, a * i - c * g, -(a * f - c * d),
    C, -(a * h - b * g), a * e - b * d,
  ];
  return r.map((v) => v / det);
}

// Résolution d'un système linéaire (Gauss avec pivot partiel).
export function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) throw new Error('Points dégénérés (alignés ?)');
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

function leastSquares(rows, rhs) {
  const n = rows[0].length;
  const AtA = Array.from({ length: n }, () => new Array(n).fill(0));
  const Atb = new Array(n).fill(0);
  rows.forEach((r, k) => {
    for (let i = 0; i < n; i++) {
      Atb[i] += r[i] * rhs[k];
      for (let j = 0; j < n; j++) AtA[i][j] += r[i] * r[j];
    }
  });
  return solve(AtA, Atb);
}

export function computeTransform(src, dst) {
  if (src.length !== dst.length) throw new Error('Nombre de points différent');
  if (src.length < 2) throw new Error('Il faut au moins 2 points (4 conseillés)');
  if (src.length === 2) return similarity(src, dst);
  const Ts = normalization(src);
  const Td = normalization(dst);
  const s = src.map((p) => applyH(Ts, p));
  const d = dst.map((p) => applyH(Td, p));
  let Hn;
  if (src.length === 3) {
    const rows = [], rhs = [];
    for (let k = 0; k < 3; k++) {
      const [x, y] = s[k], [u, v] = d[k];
      rows.push([x, y, 1, 0, 0, 0]); rhs.push(u);
      rows.push([0, 0, 0, x, y, 1]); rhs.push(v);
    }
    const a = leastSquares(rows, rhs);
    Hn = [a[0], a[1], a[2], a[3], a[4], a[5], 0, 0, 1];
  } else {
    const rows = [], rhs = [];
    for (let k = 0; k < s.length; k++) {
      const [x, y] = s[k], [u, v] = d[k];
      rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); rhs.push(u);
      rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]); rhs.push(v);
    }
    const h = leastSquares(rows, rhs);
    Hn = [...h, 1];
  }
  let H = mul3(inv3(Td), mul3(Hn, Ts));
  H = H.map((v) => v / H[8]);
  const residuals = src.map((p, k) => {
    const q = applyH(H, p);
    return Math.hypot(q[0] - dst[k][0], q[1] - dst[k][1]);
  });
  const rms = Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / residuals.length);
  return { H, Hinv: inv3(H), residuals, rms, kind: src.length === 3 ? 'affine' : 'homographie' };
}

// Matrice CSS matrix3d qui envoie les 4 coins (pixels image) sur 4 points écran.
export function cssMatrix3d(fromPts, toPts) {
  const { H } = computeTransform(fromPts, toPts);
  const [a, b, c, d, e, f, g, h, i] = H;
  // CSS est en colonnes : [m11 m12 m13 m14 | m21 ... ]
  return `matrix3d(${a},${d},0,${g},${b},${e},0,${h},0,0,1,0,${c},${f},0,${i})`;
}

// 2 points : similitude (échelle + rotation + translation). `reflect` gère l'inversion
// d'axe entre pixels photo (y vers le bas) et mètres (y vers le haut).
export function similarity(src, dst, reflect = true) {
  const [p1, p2] = src, [q1, q2] = dst;
  const sgn = reflect ? -1 : 1;
  // q = [a -b; b a] * (x, sgn*y) + t
  const u1 = [p1[0], sgn * p1[1]], u2 = [p2[0], sgn * p2[1]];
  const dx = u2[0] - u1[0], dy = u2[1] - u1[1];
  const ex = q2[0] - q1[0], ey = q2[1] - q1[1];
  const n = dx * dx + dy * dy;
  if (n < 1e-9) throw new Error('Points confondus');
  const a = (dx * ex + dy * ey) / n, b = (dx * ey - dy * ex) / n;
  const tx = q1[0] - (a * u1[0] - b * u1[1]), ty = q1[1] - (b * u1[0] + a * u1[1]);
  const H = [a, -b * sgn, tx, b, a * sgn, ty, 0, 0, 1];
  return { H, Hinv: inv3(H), residuals: [0, 0], rms: 0, kind: 'similitude' };
}

