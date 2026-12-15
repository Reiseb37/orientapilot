// Téléchargement OSM (Overpass) et classification des objets en classes de terrain.
import { C } from './costs.js';

export const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

export function overpassQuery(s, w, n, e) {
  const bb = `${s},${w},${n},${e}`;
  return `[out:json][timeout:90];
(
  way(${bb})[highway];
  way(${bb})[landuse];
  way(${bb})[natural];
  way(${bb})[waterway];
  way(${bb})[building];
  way(${bb})[barrier];
  way(${bb})[railway];
  way(${bb})[leisure];
  way(${bb})[water];
  relation(${bb})[type=multipolygon][landuse];
  relation(${bb})[type=multipolygon][natural];
  relation(${bb})[type=multipolygon][water];
  relation(${bb})[type=multipolygon][leisure];
);
out geom;`;
}

export async function fetchOverpass(bbox, onStatus = () => {}) {
  const q = overpassQuery(bbox.s, bbox.w, bbox.n, bbox.e);
  let lastErr;
  for (const url of OVERPASS_URLS) {
    try {
      onStatus(`Téléchargement OSM depuis ${new URL(url).host}…`);
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!j.elements) throw new Error('Réponse vide');
      return j;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error('Overpass indisponible : ' + (lastErr && lastErr.message));
}

const LINE = 'line', AREA = 'area';

// Renvoie {kind, cls, width (m), prio} ou null.
export function classify(tags, closed) {
  if (!tags) return null;
  const hw = tags.highway;
  if (hw && tags.area !== 'yes') {
    if (/^(motorway|trunk)(_link)?$/.test(hw)) return { kind: LINE, cls: C.MOTORWAY, width: 14, prio: 70 };
    if (/^(primary|secondary|tertiary)(_link)?$/.test(hw)) return { kind: LINE, cls: C.ROAD_BIG, width: 8, prio: 90 };
    if (/^(residential|unclassified|service|living_street|pedestrian|road|track)$/.test(hw)) return { kind: LINE, cls: C.ROAD_SMALL, width: 5, prio: 91 };
    if (/^(path|footway|bridleway|cycleway|steps)$/.test(hw)) return { kind: LINE, cls: C.PATH, width: 3, prio: 92 };
    return null;
  }
  if (tags.building && tags.building !== 'no') return { kind: AREA, cls: C.BUILDING, prio: 40 };
  if (tags.railway) {
    if (/^(rail|light_rail|narrow_gauge)$/.test(tags.railway)) return { kind: LINE, cls: C.MOTORWAY, width: 6, prio: 70 };
    return null;
  }
  const ww = tags.waterway;
  if (ww) {
    if (ww === 'riverbank') return { kind: AREA, cls: C.WATER, prio: 35 };
    if (ww === 'river' || ww === 'canal') return { kind: LINE, cls: C.RIVER, width: 10, prio: 60 };
    if (/^(stream|ditch|drain)$/.test(ww)) return { kind: LINE, cls: C.STREAM, width: 3, prio: 55 };
    return null;
  }
  const b = tags.barrier;
  if (b) {
    if (b === 'hedge') return closed && tags.area === 'yes' ? { kind: AREA, cls: C.HEDGE, prio: 30 } : { kind: LINE, cls: C.HEDGE, width: 2, prio: 65 };
    if (/^(fence|wall|city_wall|retaining_wall)$/.test(b)) return { kind: LINE, cls: C.FENCE, width: 1, prio: 66 };
    return null;
  }
  const nat = tags.natural;
  if (nat) {
    if (nat === 'cliff') return { kind: LINE, cls: C.FENCE, width: 2, prio: 66 };
    if (!closed) return null;
    if (nat === 'wood') return { kind: AREA, cls: C.FOREST, prio: 10 };
    if (nat === 'scrub' || nat === 'heath') return { kind: AREA, cls: C.SCRUB, prio: 12 };
    if (nat === 'grassland') return { kind: AREA, cls: C.MEADOW, prio: 11 };
    if (nat === 'water') return { kind: AREA, cls: C.WATER, prio: 35 };
    if (nat === 'wetland') return { kind: AREA, cls: C.WETLAND, prio: 13 };
    return null;
  }
  if (tags.water && closed) return { kind: AREA, cls: C.WATER, prio: 35 };
  const lu = tags.landuse;
  if (lu && closed) {
    if (lu === 'forest') return { kind: AREA, cls: C.FOREST, prio: 10 };
    if (lu === 'farmland') return { kind: AREA, cls: C.FARMLAND, prio: 9 };
    if (/^(meadow|grass|village_green|recreation_ground)$/.test(lu)) return { kind: AREA, cls: C.MEADOW, prio: 11 };
    if (/^(vineyard|orchard|plant_nursery)$/.test(lu)) return { kind: AREA, cls: C.VINEYARD, prio: 12 };
    if (/^(residential|commercial|retail|farmyard|garages)$/.test(lu)) return { kind: AREA, cls: C.BUILT, prio: 8 };
    if (/^(industrial|quarry|construction|railway|military|landfill)$/.test(lu)) return { kind: AREA, cls: C.INDUSTRIAL, prio: 8 };
    if (lu === 'cemetery') return { kind: AREA, cls: C.PARK, prio: 12 };
    if (/^(reservoir|basin)$/.test(lu)) return { kind: AREA, cls: C.WATER, prio: 35 };
    return null;
  }
  const le = tags.leisure;
  if (le && closed) {
    if (le === 'swimming_pool') return { kind: AREA, cls: C.WATER, prio: 35 };
    if (/^(park|pitch|garden|playground|golf_course)$/.test(le)) return { kind: AREA, cls: C.PARK, prio: 12 };
  }
  return null;
}

// Assemble des morceaux de lignes en anneaux fermés (multipolygones).
export function stitchRings(segments) {
  const segs = segments.filter((s) => s.length >= 2).map((s) => s.slice());
  const rings = [];
  const key = (p) => p[0].toFixed(7) + ',' + p[1].toFixed(7);
  while (segs.length) {
    let ring = segs.shift();
    let guard = 0;
    while (key(ring[0]) !== key(ring[ring.length - 1]) && guard++ < 10000) {
      const endK = key(ring[ring.length - 1]);
      const idx = segs.findIndex((s) => key(s[0]) === endK || key(s[s.length - 1]) === endK);
      if (idx < 0) break; // anneau ouvert : on le ferme tel quel
      let s = segs.splice(idx, 1)[0];
      if (key(s[0]) !== endK) s = s.reverse();
      ring = ring.concat(s.slice(1));
    }
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

// Convertit la réponse Overpass en liste de features {kind, cls, width, prio, rings|line} en coordonnées locales.
export function osmToFeatures(json, proj) {
  const feats = [];
  const conv = (geom) => geom.map((g) => proj.toXY(g.lat, g.lon));
  for (const el of json.elements || []) {
    if (el.type === 'way' && el.geometry) {
      const g = el.geometry;
      const closed = g.length > 3 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
      const c = classify(el.tags, closed);
      if (!c) continue;
      const pts = conv(g);
      if (c.kind === AREA) feats.push({ ...c, rings: [pts] });
      else feats.push({ ...c, line: pts });
    } else if (el.type === 'relation' && el.members) {
      const c = classify(el.tags, true);
      if (!c || c.kind !== AREA) continue;
      const parts = el.members.filter((m) => m.type === 'way' && m.geometry).map((m) => conv(m.geometry));
      const rings = stitchRings(parts);
      if (rings.length) feats.push({ ...c, rings });
    }
  }
  return feats;
}

