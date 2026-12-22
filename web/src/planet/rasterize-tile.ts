import { classifyRings, VectorTile } from '@mapbox/vector-tile';
import type Point from '@mapbox/point-geometry';
import { PbfReader } from 'pbf';
import { hash3, valueNoise } from '../render/noise';
import { BIOME } from './earth-format';
import { clamp, DEG } from './geo';
import { EARTH_RADIUS_M, mercatorToLonLat, TILE_SIZE } from './tile-math';

/** Detail tile material indices (low 5 bits of each 1-byte texel). */
export const MAT = {
  deep: BIOME.deep,
  shallow: BIOME.shallow,
  beach: BIOME.beach,
  grass: BIOME.grass,
  forest: BIOME.forest,
  desert: BIOME.desert,
  rock: BIOME.rock,
  ice: BIOME.ice,
  lake: BIOME.lake,
  scrub: 9,
  farmlandA: 10,
  farmlandB: 11,
  urban: 12,
  roadMotorway: 13,
  roadPrimary: 14,
  roadSecondary: 15,
  roadMinor: 16,
  roadPath: 17,
  bridgeDeck: 18,
  bridgeEdge: 19,
  buildingRoofA: 20,
  buildingRoofB: 21,
  buildingRoofC: 22,
  buildingShadow: 23,
  border: 24,
} as const;

export const RELIEF_NEUTRAL = 4;

export function packTexel(mat: number, relief = RELIEF_NEUTRAL): number {
  return ((relief & 7) << 5) | (mat & 31);
}

export interface PlaceLabel {
  id: string;
  name: string;
  lat: number;
  lon: number;
  kindDetail: 'city' | 'town' | 'village';
  population: number;
  minZoom: number;
}

export interface TerrainPatch {
  elev: Int16Array;
  width: number;
  height: number;
  subX: number;
  subY: number;
  subScale: number;
}

export interface RasterizeResult {
  data: Uint8Array;
  places: PlaceLabel[];
  /** Highest road tier (0..5) kept after density budget, or 5 if none dropped. */
  maxRoadTier: number;
  roadTexels: number;
  landTexels: number;
}

// Same upper-left key light as PlanetRenderer.
const L = (() => {
  const v = [-0.55, 0.45, 0.7];
  const n = Math.hypot(v[0]!, v[1]!, v[2]!);
  return [v[0]! / n, v[1]! / n, v[2]! / n] as const;
})();

const TERRAIN_MATS = new Set<number>([
  MAT.beach,
  MAT.grass,
  MAT.forest,
  MAT.desert,
  MAT.rock,
  MAT.ice,
  MAT.scrub,
  MAT.farmlandA,
  MAT.farmlandB,
  MAT.urban,
]);

/**
 * Liang-Barsky line segment clipping to [minX, maxX] x [minY, maxY].
 * Returns clipped endpoints or null if the segment lies entirely outside.
 */
export function clipLineSegment(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): [number, number, number, number] | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const checks: [number, number][] = [
    [-dx, x0 - minX],
    [dx, maxX - x0],
    [-dy, y0 - minY],
    [dy, maxY - y0],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

/** Integer Bresenham line with square pixel brush (no antialiasing), clipped to [0, size). */
export function drawThickLine(
  buf: Uint8Array,
  size: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width: number,
  val: number,
): void {
  const pad = width;
  const clipped = clipLineSegment(x0, y0, x1, y1, -pad, -pad, size - 1 + pad, size - 1 + pad);
  if (!clipped) return;

  let ix = Math.round(clipped[0]);
  let iy = Math.round(clipped[1]);
  const ex = Math.round(clipped[2]);
  const ey = Math.round(clipped[3]);
  const dx = Math.abs(ex - ix);
  const dy = -Math.abs(ey - iy);
  const sx = ix < ex ? 1 : -1;
  const sy = iy < ey ? 1 : -1;
  let err = dx + dy;

  const rLo = -Math.floor((width - 1) / 2);
  const rHi = Math.floor(width / 2);

  while (true) {
    for (let oy = rLo; oy <= rHi; oy++) {
      const py = iy + oy;
      if (py < 0 || py >= size) continue;
      const row = py * size;
      for (let ox = rLo; ox <= rHi; ox++) {
        const px = ix + ox;
        if (px >= 0 && px < size) buf[row + px] = val;
      }
    }
    if (ix === ex && iy === ey) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      ix += sx;
    }
    if (e2 <= dx) {
      err += dx;
      iy += sy;
    }
  }
}

/**
 * Even-odd scanline polygon fill (outer ring + holes) at texel centres (x+0.5, y+0.5),
 * scaled from tile extent to `size` and clipped to [0, size).
 */
export function fillPolyRings(
  buf: Uint8Array,
  size: number,
  rings: readonly (readonly { x: number; y: number }[])[],
  scale: number,
  val: number,
): number {
  let minY = size;
  let maxY = -1;
  for (const ring of rings) {
    for (const pt of ring) {
      const py = pt.y * scale;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(size - 1, Math.ceil(maxY));
  if (yEnd < yStart) return 0;

  let painted = 0;
  const xs: number[] = [];
  for (let y = yStart; y <= yEnd; y++) {
    const sy = y + 0.5;
    xs.length = 0;
    for (const ring of rings) {
      const n = ring.length;
      if (n < 3) continue;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax = ring[j]!.x * scale;
        const ay = ring[j]!.y * scale;
        const bx = ring[i]!.x * scale;
        const by = ring[i]!.y * scale;
        if (ay > sy !== by > sy) {
          xs.push(ax + ((sy - ay) / (by - ay)) * (bx - ax));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const row = y * size;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k]! - 0.5));
      const b = Math.min(size - 1, Math.floor(xs[k + 1]! - 0.5));
      for (let x = a; x <= b; x++) {
        buf[row + x] = val;
        painted++;
      }
    }
  }
  return painted;
}

/** Integer polygon fill into an Int32 owner mask (used for z15 separated houses). */
function fillPolyOwner(
  owner: Int32Array,
  size: number,
  rings: readonly (readonly { x: number; y: number }[])[],
  scale: number,
  id: number,
): number {
  let minY = size;
  let maxY = -1;
  for (const ring of rings) {
    for (const pt of ring) {
      const py = pt.y * scale;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(size - 1, Math.ceil(maxY));
  if (yEnd < yStart) return 0;

  let painted = 0;
  const xs: number[] = [];
  for (let y = yStart; y <= yEnd; y++) {
    const sy = y + 0.5;
    xs.length = 0;
    for (const ring of rings) {
      const n = ring.length;
      if (n < 3) continue;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax = ring[j]!.x * scale;
        const ay = ring[j]!.y * scale;
        const bx = ring[i]!.x * scale;
        const by = ring[i]!.y * scale;
        if (ay > sy !== by > sy) {
          xs.push(ax + ((sy - ay) / (by - ay)) * (bx - ax));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const row = y * size;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k]! - 0.5));
      const b = Math.min(size - 1, Math.floor(xs[k + 1]! - 0.5));
      for (let x = a; x <= b; x++) {
        owner[row + x] = id;
        painted++;
      }
    }
  }
  return painted;
}

function drawPolyline(buf: Uint8Array, size: number, pts: readonly Point[], scale: number, width: number, val: number): void {
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    drawThickLine(buf, size, a.x * scale, a.y * scale, b.x * scale, b.y * scale, width, val);
  }
}

/**
 * Draw a road line into `roadMat`, collapsing dual carriageways (skipping pixels
 * running directly beside a parallel road of the same class from another feature).
 */
export function drawRoadSegment(
  roadMat: Uint8Array,
  roadClass: Uint8Array,
  roadFeat: Int32Array,
  size: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width: number,
  mat: number,
  cls: number,
  featId: number,
  waterMask?: Uint8Array,
  isBridge = false,
): number {
  const pad = width;
  const clipped = clipLineSegment(x0, y0, x1, y1, -pad, -pad, size - 1 + pad, size - 1 + pad);
  if (!clipped) return 0;

  let ix = Math.round(clipped[0]);
  let iy = Math.round(clipped[1]);
  const ex = Math.round(clipped[2]);
  const ey = Math.round(clipped[3]);
  const dx = Math.abs(ex - ix);
  const dy = -Math.abs(ey - iy);
  const sx = ix < ex ? 1 : -1;
  const sy = iy < ey ? 1 : -1;
  let err = dx + dy;

  // Perpendicular axis for detecting parallel carriageways.
  const horiz = dx >= -dy;
  const pxOff = horiz ? 0 : 1;
  const pyOff = horiz ? 1 : 0;
  const axOff = horiz ? sx : 0;
  const ayOff = horiz ? 0 : sy;

  const isParallelOther = (px: number, py: number): boolean => {
    for (const d of [-1, 1]) {
      const nx = px + pxOff * d;
      const ny = py + pyOff * d;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      const ni = ny * size + nx;
      if (roadFeat[ni] !== 0 && roadFeat[ni] !== featId && roadClass[ni] === cls) {
        // Confirm at least one step along the road direction also runs beside the other carriageway
        // so perpendicular intersections still connect cleanly.
        for (const step of [-1, 1]) {
          const sx2 = nx + axOff * step;
          const sy2 = ny + ayOff * step;
          if (sx2 >= 0 && sy2 >= 0 && sx2 < size && sy2 < size) {
            const si = sy2 * size + sx2;
            if (roadFeat[si] === roadFeat[ni]) return true;
          }
        }
      }
    }
    return false;
  };

  const rLo = -Math.floor((width - 1) / 2);
  const rHi = Math.floor(width / 2);
  let added = 0;

  while (true) {
    if (!isParallelOther(ix, iy)) {
      for (let oy = rLo; oy <= rHi; oy++) {
        const py = iy + oy;
        if (py < 0 || py >= size) continue;
        const row = py * size;
        for (let ox = rLo; ox <= rHi; ox++) {
          const px = ix + ox;
          if (px < 0 || px >= size) continue;
          const idx = row + px;
          // Higher-priority roads (smaller cls number) take precedence; bridges override water.
          if (roadMat[idx] === 0 || cls <= roadClass[idx]!) {
            if (roadMat[idx] === 0 && (!waterMask || !waterMask[idx] || isBridge)) added++;
            roadMat[idx] = mat;
            roadClass[idx] = cls;
            roadFeat[idx] = featId;
          }
        }
      }
    }
    if (ix === ex && iy === ey) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      ix += sx;
    }
    if (e2 <= dx) {
      err += dx;
      iy += sy;
    }
  }
  return added;
}

function fillFeaturePolygons(
  buf: Uint8Array,
  size: number,
  rings: Point[][],
  scale: number,
  val: number,
): void {
  for (const poly of classifyRings(rings)) {
    fillPolyRings(buf, size, poly, scale, val);
  }
}

function sampleElevBilinear(t: TerrainPatch, x: number, y: number): number {
  const cx = clamp(x, 0, t.width - 1.001);
  const cy = clamp(y, 0, t.height - 1.001);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const i00 = y0 * t.width + x0;
  const a = t.elev[i00]!;
  const b = t.elev[i00 + 1]!;
  const c = t.elev[i00 + t.width]!;
  const d = t.elev[i00 + t.width + 1]!;
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Bake DEM slope relief into bits 5..7 of terrain texels. */
function applyTerrainRelief(buf: Uint8Array, z: number, tileY: number, terrain: TerrainPatch): void {
  const n = 1 << z;
  const [, latCenter] = mercatorToLonLat(0.5, (tileY + 0.5) / n);
  const tileMeters = (2 * Math.PI * EARTH_RADIUS_M * Math.cos(latCenter * DEG)) / n;
  const texelMeters = tileMeters / TILE_SIZE;
  const tTexelsPerVecTexelX = terrain.width / (TILE_SIZE * terrain.subScale);
  const tTexelsPerVecTexelY = terrain.height / (TILE_SIZE * terrain.subScale);
  const stepVec = Math.max(1, terrain.subScale * 0.5);
  const stepMeters = Math.max(4, stepVec * texelMeters);
  const exag = z <= 8 ? 3.2 : z <= 11 ? 2.6 : 2.1;

  for (let y = 0; y < TILE_SIZE; y++) {
    const ty = ((terrain.subY + (y + 0.5) / TILE_SIZE) / terrain.subScale) * terrain.height;
    const dy = stepVec * tTexelsPerVecTexelY;
    const row = y * TILE_SIZE;
    for (let x = 0; x < TILE_SIZE; x++) {
      const mat = buf[row + x]! & 31;
      if (!TERRAIN_MATS.has(mat)) continue;
      const tx = ((terrain.subX + (x + 0.5) / TILE_SIZE) / terrain.subScale) * terrain.width;
      const dx = stepVec * tTexelsPerVecTexelX;
      const eL = sampleElevBilinear(terrain, tx - dx, ty);
      const eR = sampleElevBilinear(terrain, tx + dx, ty);
      const eU = sampleElevBilinear(terrain, tx, ty - dy);
      const eD = sampleElevBilinear(terrain, tx, ty + dy);
      const dzdx = (eR - eL) / (2 * stepMeters);
      const dzdy = (eD - eU) / (2 * stepMeters);
      const nx = -dzdx * exag;
      const ny = dzdy * exag;
      const inv = 1 / Math.hypot(nx, ny, 1);
      const dot = (nx * L[0] + ny * L[1] + L[2]) * inv;
      const bias = dot - L[2];
      const q = clamp(Math.round(4 + bias * 8.5), 0, 7);
      buf[row + x] = (q << 5) | mat;
    }
  }
}

function landMaterialFor(kind: string, z: number, index: number): number | null {
  switch (kind) {
    case 'forest':
    case 'wood':
      return MAT.forest;
    case 'scrub':
      return z <= 7 ? MAT.grass : MAT.scrub;
    case 'meadow':
    case 'grass':
    case 'grassland':
    case 'park':
    case 'garden':
    case 'village_green':
      return MAT.grass;
    case 'farmland':
    case 'farmyard':
    case 'orchard':
    case 'vineyard':
      if (z < 10) return MAT.grass;
      return index % 3 === 0 ? MAT.farmlandB : index % 3 === 1 ? MAT.farmlandA : MAT.grass;
    case 'urban_area':
    case 'residential':
    case 'commercial':
    case 'industrial':
    case 'cemetery':
    case 'school':
    case 'college':
    case 'university':
    case 'hospital':
    case 'military':
    case 'aerodrome':
    case 'railway':
    case 'townhall':
    case 'playground':
      return z >= 7 ? MAT.urban : null;
    case 'bare_rock':
    case 'barren':
      return MAT.rock;
    case 'sand':
    case 'beach':
      return MAT.beach;
    case 'glacier':
      return MAT.ice;
    case 'wetland':
      return z <= 7 ? MAT.grass : MAT.scrub;
    default:
      return null;
  }
}

interface RoadCandidate {
  featId: number;
  tier: number; // 0 motorway .. 5 path
  mat: number;
  width: number;
  isBridge: boolean;
  pts: Point[][];
}

function classifyRoad(kind: string, detail: string, isLink: boolean, z: number): { tier: number; mat: number; width: number } | null {
  if (z < 8) return null;
  if (isLink && z < 14) return null;

  if (kind === 'highway') {
    return { tier: 0, mat: MAT.roadMotorway, width: z >= 14 ? 2 : 1 };
  }
  if (kind === 'major_road') {
    if (detail === 'trunk' || detail === 'trunk_link' || detail === 'primary' || detail === 'primary_link') {
      if (z < 10) return null;
      return { tier: 1, mat: MAT.roadPrimary, width: z >= 14 ? 2 : 1 };
    }
    if (detail === 'secondary' || detail === 'secondary_link') {
      if (z < 12) return null;
      return { tier: 2, mat: MAT.roadSecondary, width: 1 };
    }
    if (detail === 'tertiary' || detail === 'tertiary_link') {
      if (z < 13) return null;
      return { tier: 3, mat: MAT.roadSecondary, width: 1 };
    }
    return null;
  }
  if (kind === 'minor_road') {
    if (z < 14) return null;
    if (detail === 'service' && z < 15) return null;
    return { tier: 4, mat: MAT.roadMinor, width: 1 };
  }
  if ((kind === 'path' && detail === 'track') || kind === 'rail') {
    if (z < 15) return null;
    return { tier: 5, mat: MAT.roadPath, width: 1 };
  }
  return null;
}

/** Soften z6-z7 forest blobs so they transition gently from earth-biomes.bin. */
function softenFarForest(buf: Uint8Array, z: number, tileX: number, tileY: number): void {
  if (z > 7) return;
  const freq = z === 6 ? 0.14 : 0.09;
  const threshold = z === 6 ? 0.53 : 0.44;
  for (let y = 0; y < TILE_SIZE; y++) {
    const row = y * TILE_SIZE;
    const wy = (tileY * TILE_SIZE + y) * freq;
    for (let x = 0; x < TILE_SIZE; x++) {
      if ((buf[row + x]! & 31) !== MAT.forest) continue;
      const wx = (tileX * TILE_SIZE + x) * freq;
      if (valueNoise(wx, wy, 99) < threshold) buf[row + x] = packTexel(MAT.grass);
    }
  }
}

/** Give towns at z <= 13 an irregular silhouette and a few quiet roof glints (no street web). */
function stylizeTowns(buf: Uint8Array, z: number, tileX: number, tileY: number): void {
  if (z < 7 || z > 13) return;
  const copy = new Uint8Array(buf);
  for (let y = 1; y < TILE_SIZE - 1; y++) {
    const row = y * TILE_SIZE;
    for (let x = 1; x < TILE_SIZE - 1; x++) {
      const idx = row + x;
      const m = copy[idx]! & 31;
      if (m === MAT.urban) {
        const edge =
          (copy[idx - 1]! & 31) !== MAT.urban ||
          (copy[idx + 1]! & 31) !== MAT.urban ||
          (copy[idx - TILE_SIZE]! & 31) !== MAT.urban ||
          (copy[idx + TILE_SIZE]! & 31) !== MAT.urban;
        if (edge) {
          if ((hash3(tileX * 256 + x, tileY * 256 + y, z, 31) & 3) === 0) {
            buf[idx] = packTexel(MAT.grass);
          }
        } else if (z >= 10 && hash3(tileX * 256 + x, tileY * 256 + y, z, 91) % 31 === 0) {
          const roof = (hash3(x, y, z, 13) & 1) === 0 ? MAT.buildingRoofA : MAT.buildingRoofB;
          buf[idx] = packTexel(roof);
        }
      }
    }
  }
}

/** Rasterise a decoded Protomaps MVT tile into a 256x256 1-byte-per-texel buffer. */
export function rasterizeVectorTile(
  mvtBytes: Uint8Array,
  z: number,
  tileX: number,
  tileY: number,
  terrain: TerrainPatch | null = null,
  capRoadTier = 5,
): RasterizeResult {
  const vt = new VectorTile(new PbfReader(mvtBytes));
  const buf = new Uint8Array(TILE_SIZE * TILE_SIZE);
  const earth = vt.layers.earth;
  if (earth && earth.length > 0) {
    buf.fill(packTexel(MAT.deep));
    const scale = TILE_SIZE / earth.extent;
    for (let i = 0; i < earth.length; i++) {
      const f = earth.feature(i);
      if (f.type === 3) fillFeaturePolygons(buf, TILE_SIZE, f.loadGeometry(), scale, packTexel(MAT.grass));
    }
  } else if (!vt.layers.landcover && !vt.layers.landuse && !vt.layers.roads && !vt.layers.water) {
    buf.fill(packTexel(MAT.deep));
  } else {
    buf.fill(packTexel(MAT.grass));
  }

  // 1. Landcover (z0-z7) then Landuse (z6-z15): forests, fields, scrub, urban areas.
  for (const layerName of ['landcover', 'landuse'] as const) {
    const layer = vt.layers[layerName];
    if (!layer) continue;
    const scale = TILE_SIZE / layer.extent;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      if (f.type !== 3) continue;
      const mat = landMaterialFor(String(f.properties.kind ?? ''), z, i);
      if (mat !== null) fillFeaturePolygons(buf, TILE_SIZE, f.loadGeometry(), scale, packTexel(mat));
    }
  }

  softenFarForest(buf, z, tileX, tileY);
  stylizeTowns(buf, z, tileX, tileY);

  // 2. Bake mountain relief onto terrain before painting flat water/roads/buildings.
  if (terrain) applyTerrainRelief(buf, z, tileY, terrain);

  // 3. Prepare water mask first so we know exact land pixel count and can draw water ABOVE minor roads.
  const waterMask = new Uint8Array(TILE_SIZE * TILE_SIZE);
  const oceanMask = new Uint8Array(TILE_SIZE * TILE_SIZE);
  for (let i = 0; i < buf.length; i++) {
    if ((buf[i]! & 31) === MAT.deep) oceanMask[i] = 1;
  }
  const water = vt.layers.water;
  if (water) {
    const ext = water.extent;
    const scale = TILE_SIZE / ext;
    for (let i = 0; i < water.length; i++) {
      const f = water.feature(i);
      const kind = String(f.properties.kind ?? '');
      const detail = String(f.properties.kind_detail ?? '');
      if (f.type === 3) {
        if (kind === 'swimming_pool' && z < 15) continue;
        const target = kind === 'ocean' ? oceanMask : waterMask;
        const rings = f.loadGeometry();
        fillFeaturePolygons(target, TILE_SIZE, rings, scale, 1);
        // Keep thin river/canal polygons continuous around z7-z11 instead of breaking into dots.
        if (target === waterMask && z <= 11 && (detail === 'river' || detail === 'canal')) {
          for (const ring of rings) {
            for (let k = 0; k < ring.length; k++) {
              const a = ring[k]!;
              const b = ring[(k + 1) % ring.length]!;
              if (
                (a.x <= 0 && b.x <= 0) ||
                (a.x >= ext && b.x >= ext) ||
                (a.y <= 0 && b.y <= 0) ||
                (a.y >= ext && b.y >= ext)
              ) {
                continue;
              }
              drawThickLine(waterMask, TILE_SIZE, a.x * scale, a.y * scale, b.x * scale, b.y * scale, 1, 1);
            }
          }
        }
      } else if (f.type === 2) {
        if (z < 7) continue;
        const isStream = kind === 'stream' || detail === 'stream' || detail === 'ditch' || kind === 'drain' || detail === 'drain';
        const isCanal = kind === 'canal' || detail === 'canal';
        if (isStream && z < 12) continue;
        const w = isStream ? (z >= 15 ? 2 : 1) : isCanal ? (z >= 14 ? 2 : 1) : z >= 14 ? 4 : z >= 12 ? 3 : z >= 10 ? 2 : 1;
        for (const line of f.loadGeometry()) drawPolyline(waterMask, TILE_SIZE, line, scale, w, 1);
      }
    }
  }

  let waterCount = 0;
  for (let i = 0; i < TILE_SIZE * TILE_SIZE; i++) {
    if (waterMask[i] || oceanMask[i]) waterCount++;
  }
  const landTexels = TILE_SIZE * TILE_SIZE - waterCount;

  // 4. Roads with density budget (<= 6% up to z13, <= 12% at z14-z15) & dual-carriageway collapse.
  const roads = vt.layers.roads;
  const maxRoadBudget = Math.floor(landTexels * (z <= 13 ? 0.06 : 0.12));
  let appliedMaxTier = Math.min(5, capRoadTier);
  let roadTexels = 0;
  const roadMat = new Uint8Array(TILE_SIZE * TILE_SIZE);
  const roadClass = new Uint8Array(TILE_SIZE * TILE_SIZE);
  const roadFeat = new Int32Array(TILE_SIZE * TILE_SIZE);
  const acceptedBridges: RoadCandidate[] = [];

  if (roads && z >= 8) {
    const scale = TILE_SIZE / roads.extent;
    const byTier: RoadCandidate[][] = [[], [], [], [], [], []];
    for (let i = 0; i < roads.length; i++) {
      const f = roads.feature(i);
      if (f.type !== 2) continue;
      const p = f.properties;
      if (p.is_tunnel) continue;
      const info = classifyRoad(String(p.kind ?? ''), String(p.kind_detail ?? ''), Boolean(p.is_link), z);
      if (!info || info.tier > capRoadTier) continue;
      byTier[info.tier]!.push({
        featId: i + 1,
        tier: info.tier,
        mat: info.mat,
        width: info.width,
        isBridge: Boolean(p.is_bridge),
        pts: f.loadGeometry(),
      });
    }

    // Rasterise tier-by-tier from most important down; stop adding a lower tier if it exceeds budget.
    for (let tier = 0; tier <= Math.min(5, capRoadTier); tier++) {
      const group = byTier[tier]!;
      if (group.length === 0) continue;

      const snapMat = new Uint8Array(roadMat);
      const snapCls = new Uint8Array(roadClass);
      const snapFeat = new Int32Array(roadFeat);
      let added = 0;
      const bridgesInTier: RoadCandidate[] = [];

      for (const seg of group) {
        if (seg.isBridge) bridgesInTier.push(seg);
        for (const line of seg.pts) {
          for (let j = 1; j < line.length; j++) {
            const a = line[j - 1]!;
            const b = line[j]!;
            added += drawRoadSegment(
              roadMat,
              roadClass,
              roadFeat,
              TILE_SIZE,
              a.x * scale,
              a.y * scale,
              b.x * scale,
              b.y * scale,
              seg.width,
              seg.mat,
              tier + 1,
              seg.featId,
              waterMask,
              seg.isBridge,
            );
          }
        }
      }

      if (tier > 0 && roadTexels + added > maxRoadBudget) {
        // Revert this tier so the tile stays strictly within the density budget.
        roadMat.set(snapMat);
        roadClass.set(snapCls);
        roadFeat.set(snapFeat);
        appliedMaxTier = tier - 1;
        break;
      }
      roadTexels += added;
      for (const b of bridgesInTier) acceptedBridges.push(b);
    }

    // Paint non-bridge roads BEFORE water so rivers remain continuous.
    for (let i = 0; i < roadMat.length; i++) {
      if (roadMat[i] !== 0) buf[i] = packTexel(roadMat[i]!);
    }
  }

  // 5. Paint water OVER non-bridge roads so rivers always read cleanly above streets.
  const lakeVal = packTexel(MAT.lake);
  const deepVal = packTexel(MAT.deep);
  for (let i = 0; i < TILE_SIZE * TILE_SIZE; i++) {
    if (waterMask[i]) buf[i] = lakeVal;
    else if (oceanMask[i]) buf[i] = deepVal;
  }

  // 6. Paint real bridges AFTER water (casing only at z14-z15).
  if (roads && acceptedBridges.length > 0) {
    const scale = TILE_SIZE / roads.extent;
    if (z >= 14) {
      const edgeVal = packTexel(MAT.bridgeEdge);
      const deckVal = packTexel(MAT.bridgeDeck);
      for (const b of acceptedBridges) {
        if (b.tier >= 5) continue;
        for (const line of b.pts) drawPolyline(buf, TILE_SIZE, line, scale, b.width + 2, edgeVal);
      }
      for (const b of acceptedBridges) {
        const val = b.tier >= 5 ? packTexel(b.mat) : deckVal;
        for (const line of b.pts) drawPolyline(buf, TILE_SIZE, line, scale, b.width, val);
      }
    } else {
      for (const b of acceptedBridges) {
        const val = packTexel(b.mat);
        for (const line of b.pts) drawPolyline(buf, TILE_SIZE, line, scale, 1, val);
      }
    }
  }

  // 7. Country borders, not out at sea.
  const boundaries = vt.layers.boundaries;
  if (boundaries) {
    const scale = TILE_SIZE / boundaries.extent;
    const mask = new Uint8Array(TILE_SIZE * TILE_SIZE);
    for (let i = 0; i < boundaries.length; i++) {
      const f = boundaries.feature(i);
      if (f.type !== 2 || f.properties.kind !== 'country') continue;
      for (const line of f.loadGeometry()) drawPolyline(mask, TILE_SIZE, line, scale, 2, 1);
    }
    for (let i = 0; i < mask.length; i++) if (mask[i] && !oceanMask[i]) buf[i] = packTexel(MAT.border);
  }

  // 8. Buildings (z14 merged blocks, z15 separated houses with 3 roof tones + shadow).
  const buildings = vt.layers.buildings;
  if (buildings && z >= 14) {
    const scale = TILE_SIZE / buildings.extent;
    const bOwner = new Int32Array(TILE_SIZE * TILE_SIZE);
    const bArea = new Int32Array(buildings.length + 1);
    for (let i = 0; i < buildings.length; i++) {
      const f = buildings.feature(i);
      if (f.type !== 3) continue;
      const kind = String(f.properties.kind ?? '');
      if (kind !== 'building' && kind !== 'building_part') continue;
      const id = i + 1;
      let count = 0;
      for (const poly of classifyRings(f.loadGeometry())) {
        count += fillPolyOwner(bOwner, TILE_SIZE, poly, scale, id);
      }
      bArea[id] = count;
    }

    const painted = new Uint8Array(TILE_SIZE * TILE_SIZE);
    const shadow = packTexel(MAT.buildingShadow);
    const roofs = [packTexel(MAT.buildingRoofA), packTexel(MAT.buildingRoofB), packTexel(MAT.buildingRoofC)] as const;

    for (let y = 0; y < TILE_SIZE; y++) {
      const row = y * TILE_SIZE;
      for (let x = 0; x < TILE_SIZE; x++) {
        const idx = row + x;
        const id = bOwner[idx]!;
        if (id > 0) {
          // Separate medium/large houses by >= 1 ground pixel; keep tiny buildings merged into blocks.
          if (z >= 15 && bArea[id]! >= 5) {
            const left = x > 0 ? bOwner[idx - 1]! : 0;
            const up = y > 0 ? bOwner[idx - TILE_SIZE]! : 0;
            if ((left > 0 && left !== id) || (up > 0 && up !== id)) continue;
          }
          const tone = hash3(id, tileX, tileY, 17) % 3;
          buf[idx] = roofs[tone]!;
          painted[idx] = 1;
        }
      }
    }

    for (let y = 1; y < TILE_SIZE; y++) {
      const row = y * TILE_SIZE;
      for (let x = 1; x < TILE_SIZE; x++) {
        const idx = row + x;
        if (!painted[idx] && painted[idx - TILE_SIZE - 1]) {
          const cur = buf[idx]! & 31;
          if (
            cur === MAT.grass ||
            cur === MAT.urban ||
            cur === MAT.scrub ||
            cur === MAT.farmlandA ||
            cur === MAT.farmlandB
          ) {
            buf[idx] = shadow;
          }
        }
      }
    }
  }

  // 9. Town and village names only (city, town, village).
  const places = extractPlaces(vt.layers.places, z, tileX, tileY);
  return { data: buf, places, maxRoadTier: appliedMaxTier, roadTexels, landTexels };
}

/** Extract town/village point labels (`city`, `town`, `village`) from a vector tile layer. */
export function extractPlaces(
  placesLayer:
    | { extent: number; length: number; feature(i: number): { type: number; properties: Record<string, unknown>; loadGeometry(): Point[][] } }
    | undefined,
  z: number,
  tileX: number,
  tileY: number,
): PlaceLabel[] {
  const places: PlaceLabel[] = [];
  if (!placesLayer) return places;
  const n = 1 << z;
  const ext = placesLayer.extent;
  for (let i = 0; i < placesLayer.length; i++) {
    const f = placesLayer.feature(i);
    if (f.type !== 1) continue;
    const p = f.properties;
    if (p.kind !== 'locality') continue;
    const detail = String(p.kind_detail ?? '');
    if (detail !== 'city' && detail !== 'town' && detail !== 'village') continue;
    const name = String(p.name ?? '');
    if (!name) continue;
    const pt = f.loadGeometry()[0]?.[0];
    if (!pt) continue;
    const mx = (tileX + pt.x / ext) / n;
    const my = (tileY + pt.y / ext) / n;
    const [lon, lat] = mercatorToLonLat(mx, my);
    places.push({
      id: `${name}@${lat.toFixed(4)},${lon.toFixed(4)}`,
      name,
      lat,
      lon,
      kindDetail: detail,
      population: Number(p.population) || 0,
      minZoom: Number(p.min_zoom) || (detail === 'city' ? 5 : detail === 'town' ? 8 : 11),
    });
  }
  return places;
}
