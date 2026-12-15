// Optimiseur de circuit au score (problème d'"orienteering").
// T[i][j] : minutes de i à j (temps de poste inclus à l'arrivée).
// Objectif : score - pénalité × minutes de retard entamées.

export function routeTime(T, route) {
  let t = 0;
  for (let k = 1; k < route.length; k++) t += T[route[k - 1]][route[k]];
  return t;
}

export function evaluate(T, scores, route, budget, penalty) {
  const time = routeTime(T, route);
  let score = 0;
  for (let k = 1; k < route.length - 1; k++) score += scores[route[k]];
  const late = Math.max(0, Math.ceil(time - budget - 1e-9));
  return { time, score, late, obj: score - penalty * late };
}

function better(a, b) {
  return a.obj > b.obj + 1e-9 || (Math.abs(a.obj - b.obj) < 1e-9 && a.time < b.time - 1e-9);
}

function twoOpt(T, route) {
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < route.length - 2; i++) {
      for (let j = i + 1; j < route.length - 1; j++) {
        const a = route[i - 1], b = route[i], c = route[j], d = route[j + 1];
        // asymétrie possible : on recalcule le segment inversé
        const before = T[a][b] + segTime(T, route, i, j) + T[c][d];
        const after = T[a][c] + segTimeRev(T, route, i, j) + T[b][d];
        if (after < before - 1e-6) {
          reverse(route, i, j);
          improved = true;
        }
      }
    }
  }
  return route;
}
function segTime(T, r, i, j) { let t = 0; for (let k = i; k < j; k++) t += T[r[k]][r[k + 1]]; return t; }
function segTimeRev(T, r, i, j) { let t = 0; for (let k = j; k > i; k--) t += T[r[k]][r[k - 1]]; return t; }
function reverse(r, i, j) { while (i < j) { [r[i], r[j]] = [r[j], r[i]]; i++; j--; } }

// Insertions gloutonnes tant que l'objectif s'améliore (critère : gain / temps ajouté).
function insertGreedy(T, scores, route, cand, budget, penalty) {
  for (;;) {
    const cur = evaluate(T, scores, route, budget, penalty);
    let best = null;
    for (const c of cand) {
      if (route.includes(c)) continue;
      for (let p = 1; p < route.length; p++) {
        const a = route[p - 1], b = route[p];
        const delta = T[a][c] + T[c][b] - T[a][b];
        if (!isFinite(delta)) continue;
        const time = cur.time + delta;
        const late = Math.max(0, Math.ceil(time - budget - 1e-9));
        const gain = scores[c] - penalty * (late - cur.late);
        if (late || gain <= 0) continue;
        const ratio = gain / Math.max(delta, 0.01);
        if (!best || ratio > best.ratio) best = { c, p, ratio };
      }
    }
    if (!best) return route;
    route.splice(best.p, 0, best.c);
  }
}

// Générateur pseudo-aléatoire déterministe (résultats reproductibles).
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/**
 * @param T matrice des temps (minutes)
 * @param scores points par nœud (0 pour départ/arrivée)
 * @param start, finish index des nœuds de départ et d'arrivée
 * @param budget minutes disponibles
 * @param opts {penalty=1, iterations=3000, visited=Set, forced=[]}
 */
export function optimize(T, scores, start, finish, budget, opts = {}) {
  const penalty = 1 + scores.reduce((s,x)=>s+Math.max(0,x),0);
  const iterations = opts.iterations ?? 3000;
  const visited = opts.visited || new Set();
  const rand = rng(opts.seed ?? 12345);
  const cand = [];
  for (let i = 0; i < T.length; i++) if (i !== start && i !== finish && !visited.has(i) && scores[i] > 0) cand.push(i);

  let route = [start, finish];
  insertGreedy(T, scores, route, cand, budget, penalty);
  twoOpt(T, route);
  insertGreedy(T, scores, route, cand, budget, penalty);
  let cur = route.slice(), curE = evaluate(T, scores, cur, budget, penalty);
  let best = cur.slice(), bestE = curE;

  for (let it = 0; it < iterations; it++) {
    const r = cur.slice();
    const inner = r.length - 2;
    if (inner > 0) {
      const mode = rand();
      if (mode < 0.5) {
        // retire 1 à 3 postes au hasard
        const k = 1 + Math.floor(rand() * Math.min(3, inner));
        for (let q = 0; q < k && r.length > 2; q++) r.splice(1 + Math.floor(rand() * (r.length - 2)), 1);
      } else if (mode < 0.8) {
        // retire un segment
        const i = 1 + Math.floor(rand() * inner);
        const len = 1 + Math.floor(rand() * Math.min(5, inner - i + 1));
        r.splice(i, len);
      } else {
        // déplace un poste
        const i = 1 + Math.floor(rand() * inner);
        const [x] = r.splice(i, 1);
        r.splice(1 + Math.floor(rand() * (r.length - 1)), 0, x);
      }
    }
    twoOpt(T, r);
    insertGreedy(T, scores, r, cand, budget, penalty);
    twoOpt(T, r);
    insertGreedy(T, scores, r, cand, budget, penalty);
    const e = evaluate(T, scores, r, budget, penalty);
    // acceptation : mieux, ou légèrement moins bien de temps en temps (diversification)
    if (better(e, curE) || rand() < 0.05) { cur = r; curE = e; }
    if (better(e, bestE)) { best = r.slice(); bestE = e; }
  }
  if (!Number.isFinite(bestE.time) || bestE.time > budget) throw new Error('Retour hors budget. Rejoins l’arrivée sans ajouter de balise et vérifie ta marge.');
  return { route: best, ...bestE };
}

