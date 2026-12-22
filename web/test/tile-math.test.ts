import { describe, expect, it } from 'vitest';
import { clusterItems, type View } from '../src/planet/geo';
import {
  boundsOverlap,
  desiredZoom,
  DETAIL_MIN_RADIUS,
  lonLatToMercator,
  MAX_DETAIL_ZOOM,
  MAX_DETAIL_RADIUS,
  mercatorToLonLat,
  mercatorToTile,
  metersPerArtPx,
  MIN_DETAIL_ZOOM,
  radiusForZoom,
  tileToBbox,
  visibleTiles,
} from '../src/planet/tile-math';

describe('tile-math', () => {
  it('round-trips lon/lat through Web Mercator', () => {
    for (const [lon, lat] of [
      [4.8055, 43.9493], // Avignon
      [2.3522, 48.8566], // Paris
      [-122.4194, 37.7749],
      [139.6917, 35.6895],
      [0, 0],
    ] as const) {
      const [mx, my] = lonLatToMercator(lon, lat);
      const [rLon, rLat] = mercatorToLonLat(mx, my);
      expect(rLon).toBeCloseTo(lon, 6);
      expect(rLat).toBeCloseTo(lat, 6);
    }
  });

  it('maps Avignon to the expected z11 and z15 tiles', () => {
    const [mx, my] = lonLatToMercator(4.8055, 43.9493);
    expect(mercatorToTile(mx, my, 11)).toMatchObject({ x: 1051, y: 745 });
    expect(mercatorToTile(mx, my, 15)).toMatchObject({ x: 16821, y: 11921 });

    const box = tileToBbox(15, 16821, 11921);
    expect(4.8055).toBeGreaterThanOrEqual(box.minLon);
    expect(4.8055).toBeLessThanOrEqual(box.maxLon);
    expect(43.9493).toBeGreaterThanOrEqual(box.minLat);
    expect(43.9493).toBeLessThanOrEqual(box.maxLat);
  });

  it('selects zoom levels monotonically and reaches ~5 m/art px at closest zoom', () => {
    expect(desiredZoom(DETAIL_MIN_RADIUS - 1, 43.95)).toBe(0);
    expect(desiredZoom(DETAIL_MIN_RADIUS + 50, 43.95)).toBeGreaterThanOrEqual(MIN_DETAIL_ZOOM);
    expect(desiredZoom(420_000, 43.95)).toBeGreaterThanOrEqual(13);
    expect(desiredZoom(MAX_DETAIL_RADIUS, 43.95)).toBe(MAX_DETAIL_ZOOM);
    expect(metersPerArtPx(MAX_DETAIL_RADIUS)).toBeCloseTo(4.9, 1);
    expect(desiredZoom(radiusForZoom(8.5, 45), 45)).toBe(9);
    expect(radiusForZoom(7, 45)).toBeLessThan(radiusForZoom(8.5, 45));
  });

  it('finds visible tiles centre-first and wraps cleanly at the antimeridian', () => {
    const view: View = { lat: 43.9493, lon: 4.8055, cx: 200, cy: 150, r: 420_000 };
    const z = desiredZoom(view.r, view.lat);
    const tiles = visibleTiles(view, 400, 300, z);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.length).toBeLessThan(30);
    const [mx, my] = lonLatToMercator(view.lon, view.lat);
    const center = mercatorToTile(mx, my, z);
    expect(tiles[0]).toEqual({ z, x: center.x, y: center.y });

    const wrapView: View = { lat: 0, lon: 179.99, cx: 200, cy: 150, r: 5000 };
    const wrapTiles = visibleTiles(wrapView, 400, 300, 8);
    expect(wrapTiles.length).toBeGreaterThan(0);
    expect(wrapTiles.length).toBeLessThan(25);
    expect(wrapTiles.some((t) => t.x === 255)).toBe(true);
    expect(wrapTiles.some((t) => t.x === 0)).toBe(true);
  });

  it('checks bounds overlap accurately', () => {
    const a = { minLon: 4, minLat: 43.8, maxLon: 5, maxLat: 44.5 };
    expect(boundsOverlap(a, tileToBbox(11, 1051, 745))).toBe(true);
    expect(boundsOverlap(a, { minLon: 6, minLat: 43.8, maxLon: 7, maxLat: 44.5 })).toBe(false);
  });

  it('clusters pins stably at 5 m/px street scale without overflowing buckets', () => {
    const radiusDeg = (9 / 1_300_000) * (180 / Math.PI);
    const pts = [
      { lat: 43.9493, lon: 4.8055, id: 'a' },
      { lat: 43.9495, lon: 4.8057, id: 'b' }, // ~27 m away
      { lat: 48.8566, lon: 2.3522, id: 'c' },
    ];
    const clusters = clusterItems(pts, radiusDeg);
    expect(clusters).toHaveLength(2);
    expect(clusters.find((c) => c.items.length === 2)).toBeDefined();
  });
});
