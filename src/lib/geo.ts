export interface Point {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const rad = (deg: number) => (deg * Math.PI) / 180;

export function distanceMeters(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Uniformly random point within radiusM of the centre. */
export function randomPointNear(center: Point, radiusM: number): Point {
  const r = radiusM * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  const lat = center.lat + (r * Math.cos(angle)) / 111_320;
  const lng = center.lng + (r * Math.sin(angle)) / (111_320 * Math.max(0.01, Math.cos(rad(center.lat))));
  // Redis GEO cannot index beyond these latitudes.
  return { lat: Math.max(-85, Math.min(85, lat)), lng: ((lng + 540) % 360) - 180 };
}
