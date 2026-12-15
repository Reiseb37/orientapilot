// Projection locale équirectangulaire (précise à < 0,1 % sur quelques km).
// x = est (m), y = nord (m) autour d'une origine lat0/lon0.

const M_PER_DEG_LAT = 110574;
const M_PER_DEG_LON_EQ = 111320;

export function makeProjection(lat0, lon0) {
  const kx = M_PER_DEG_LON_EQ * Math.cos((lat0 * Math.PI) / 180);
  const ky = M_PER_DEG_LAT;
  return {
    lat0,
    lon0,
    toXY(lat, lon) {
      return [(lon - lon0) * kx, (lat - lat0) * ky];
    },
    toLatLon(x, y) {
      return [lat0 + y / ky, lon0 + x / kx];
    },
  };
}

// Azimut (degrés, 0 = nord, sens horaire) de a vers b en coordonnées locales.
export function bearingXY(a, b) {
  const deg = (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
  return (deg + 360) % 360;
}

export function distXY(a, b) {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

export function polylineLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += distXY(pts[i - 1], pts[i]);
  return d;
}

