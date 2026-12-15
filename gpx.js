// Génération de fichiers GPX 1.1 (traces + waypoints).

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const f7 = (v) => v.toFixed(7);

/**
 * @param name nom du fichier/parcours
 * @param tracks [{name, pts:[[lat,lon],...]}]
 * @param waypoints [{name, lat, lon, desc?}]
 */
export function buildGPX(name, tracks, waypoints = [], desc = '') {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<gpx version="1.1" creator="Megalo-Nav" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">');
  out.push(`  <metadata><name>${esc(name)}</name>${desc ? `<desc>${esc(desc)}</desc>` : ''}<time>${new Date().toISOString()}</time></metadata>`);
  for (const w of waypoints) {
    out.push(`  <wpt lat="${f7(w.lat)}" lon="${f7(w.lon)}"><name>${esc(w.name)}</name>${w.desc ? `<desc>${esc(w.desc)}</desc>` : ''}<sym>Flag, Red</sym></wpt>`);
  }
  for (const t of tracks) {
    out.push(`  <trk><name>${esc(t.name)}</name>${desc ? `<desc>${esc(desc)}</desc>` : ''}<type>hiking</type><trkseg>`);
    for (const [lat, lon] of t.pts) out.push(`    <trkpt lat="${f7(lat)}" lon="${f7(lon)}"></trkpt>`);
    out.push('  </trkseg></trk>');
  }
  out.push('</gpx>');
  return out.join('\n');
}

// Densifie une polyligne (points tous les `step` m) : certaines montres lissent
// trop les traces à peu de points.
export function densify(ptsXY, step = 15) {
  const out = [ptsXY[0]];
  for (let i = 1; i < ptsXY.length; i++) {
    const [ax, ay] = ptsXY[i - 1], [bx, by] = ptsXY[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
  }
  return out;
}

