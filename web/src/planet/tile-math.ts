import { clamp, DEG, unproject, wrapLon, type View } from './geo';

export const TILE_SIZE = 256;
export const MIN_DETAIL_ZOOM = 6;
export const MAX_DETAIL_ZOOM = 15;
export const DETAIL_MIN_RADIUS = 1100;
export const MAX_DETAIL_RADIUS = 1_300_000;
export const EARTH_RADIUS_M = 6_371_000;
const MAX_MERCATOR_LAT = 85.05112878;

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export interface LonLatBounds {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

export function metersPerArtPx(r: number): number {
  return EARTH_RADIUS_M / Math.max(1, r);
}

/** Convert (lon, lat) in degrees to normalized Web Mercator [0, 1) x [0, 1). */
export function lonLatToMercator(lon: number, lat: number): [number, number] {
  const mx = ((((lon + 180) / 360) % 1) + 1) % 1;
  const latRad = clamp(lat, -MAX_MERCATOR_LAT, MAX_MERCATOR_LAT) * DEG;
  const my = clamp(0.5 - Math.asinh(Math.tan(latRad)) / (2 * Math.PI), 0, 1 - 1e-12);
  return [mx, my];
}

/** Convert normalized Web Mercator [0, 1) x [0, 1) back to [lon, lat] degrees. */
export function mercatorToLonLat(mx: number, my: number): [number, number] {
  const lon = wrapLon(mx * 360 - 180);
  const lat = Math.atan(Math.sinh((0.5 - my) * 2 * Math.PI)) / DEG;
  return [lon, lat];
}

/** Convert normalized Mercator (mx, my) to tile (x, y) and in-tile fractional coords (tx, ty). */
export function mercatorToTile(mx: number, my: number, z: number): { x: number; y: number; tx: number; ty: number } {
  const n = 1 << z;
  const fx = clamp(mx, 0, 1 - 1e-12) * n;
  const fy = clamp(my, 0, 1 - 1e-12) * n;
  const x = Math.min(n - 1, Math.floor(fx));
  const y = Math.min(n - 1, Math.floor(fy));
  return { x, y, tx: fx - x, ty: fy - y };
}

export function tileToBbox(z: number, x: number, y: number): LonLatBounds {
  const n = 1 << z;
  const [minLon, maxLat] = mercatorToLonLat(x / n, y / n);
  const [maxLon, minLat] = mercatorToLonLat((x + 1) / n, (y + 1) / n);
  return { minLon, minLat, maxLon, maxLat };
}

export function boundsOverlap(a: LonLatBounds, b: LonLatBounds): boolean {
  return !(a.maxLon <= b.minLon || a.minLon >= b.maxLon || a.maxLat <= b.minLat || a.minLat >= b.maxLat);
}

/**
 * Pick the vector tile zoom matching ~1.25 tile texels per art pixel at the
 * view centre, or 0 below DETAIL_MIN_RADIUS (earth-biomes.bin only).
 */
export function desiredZoom(r: number, lat: number): number {
  if (r < DETAIL_MIN_RADIUS) return 0;
  const cos = Math.max(0.1, Math.cos(lat * DEG));
  const ideal = Math.log2((r * 2 * Math.PI * cos * 1.25) / TILE_SIZE);
  return clamp(Math.round(ideal), MIN_DETAIL_ZOOM, MAX_DETAIL_ZOOM);
}

/** Planet radius (art px) matching a fractional tile zoom level `z` at `lat`. */
export function radiusForZoom(z: number, lat: number): number {
  const cos = Math.max(0.1, Math.cos(lat * DEG));
  return (TILE_SIZE * 2 ** z) / (2 * Math.PI * cos * 1.25);
}

/**
 * Find all Web Mercator tiles at zoom `z` currently intersecting the viewport,
 * ordered from the viewport centre outward.
 */
export function visibleTiles(view: View, w: number, h: number, z: number): TileCoord[] {
  if (z <= 0 || w <= 0 || h <= 0) return [];
  const n = 1 << z;
  const x0 = Math.max(0, Math.floor(view.cx - view.r));
  const x1 = Math.min(w - 1, Math.ceil(view.cx + view.r));
  const y0 = Math.max(0, Math.floor(view.cy - view.r));
  const y1 = Math.min(h - 1, Math.ceil(view.cy + view.r));
  if (x1 < x0 || y1 < y0) return [];

  const steps = 11;
  const xs: number[] = [];
  let minY = n - 1;
  let maxY = 0;

  const sample = (sx: number, sy: number) => {
    const p = unproject(view, sx, sy);
    if (!p) return;
    const [mx, my] = lonLatToMercator(p.lon, p.lat);
    const t = mercatorToTile(mx, my, z);
    xs.push(t.x);
    if (t.y < minY) minY = t.y;
    if (t.y > maxY) maxY = t.y;
  };

  sample(clamp(view.cx, x0, x1), clamp(view.cy, y0, y1));
  for (let iy = 0; iy <= steps; iy++) {
    const sy = y0 + ((y1 - y0) * iy) / steps;
    for (let ix = 0; ix <= steps; ix++) {
      const sx = x0 + ((x1 - x0) * ix) / steps;
      sample(sx, sy);
    }
  }
  if (!xs.length) return [];

  const [cmx, cmy] = lonLatToMercator(view.lon, view.lat);
  const center = mercatorToTile(cmx, cmy, z);

  // Unwrap tile X relative to the centre tile so antimeridian views don't span the whole globe.
  let minDx = 0;
  let maxDx = 0;
  for (const tx of xs) {
    let dx = tx - center.x;
    if (dx > n / 2) dx -= n;
    else if (dx < -n / 2) dx += n;
    if (dx < minDx) minDx = dx;
    if (dx > maxDx) maxDx = dx;
  }

  const out: TileCoord[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let dx = minDx; dx <= maxDx; dx++) {
      const x = (((center.x + dx) % n) + n) % n;
      out.push({ z, x, y });
    }
  }
  out.sort((a, b) => {
    let dax = a.x - center.x;
    if (dax > n / 2) dax -= n;
    else if (dax < -n / 2) dax += n;
    let dbx = b.x - center.x;
    if (dbx > n / 2) dbx -= n;
    else if (dbx < -n / 2) dbx += n;
    return dax * dax + (a.y - center.y) ** 2 - (dbx * dbx + (b.y - center.y) ** 2);
  });
  return out;
}
