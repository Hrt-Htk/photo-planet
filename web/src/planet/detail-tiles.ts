import type { View } from './geo';
import type { PlaceLabel } from './rasterize-tile';
import {
  boundsOverlap,
  desiredZoom,
  lonLatToMercator,
  MAX_DETAIL_RADIUS,
  mercatorToTile,
  MIN_DETAIL_ZOOM,
  radiusForZoom,
  TILE_SIZE,
  tileToBbox,
  visibleTiles,
  type LonLatBounds,
} from './tile-math';
import type { TileRequest, WorkerRequest, WorkerResponse } from './detail-worker';

const DISSOLVE_MS = 200;
const INV_DISSOLVE = 1 / DISSOLVE_MS;
const MAX_CACHE = 160;
const MAX_MISSING = 512;

export interface CachedTile {
  key: number;
  z: number;
  x: number;
  y: number;
  data: Uint8Array;
  loadedAt: number;
  usedAt: number;
  maxRoadTier: number;
  capRoadTier: number;
}

function numKey(z: number, x: number, y: number): number {
  return (z * 32768 + x) * 32768 + y;
}

export class DetailTileLayer {
  private worker: Worker;
  private cache = new Map<number, CachedTile>();
  private missing = new Set<number>();
  private placesByName = new Map<string, PlaceLabel[]>();
  private placeTilesLoaded = new Set<number>();
  private neededKeys = new Set<number>();
  private lastSyncSignature = '';
  private lastSampleKey = -1;
  private lastSampleTile: CachedTile | null = null;

  ready = false;
  hasTerrain = false;
  worldBounds: LonLatBounds | null = null;
  worldMaxZoom = 0;
  detailBounds: LonLatBounds | null = null;
  detailMaxZoom = 0;
  terrainBounds: LonLatBounds | null = null;
  activeZoom = 0;
  activeUsesTerrain = false;
  hasLoadedData = false;
  visibleCount = 0;
  loadedCount = 0;
  onUpdate: (() => void) | null = null;

  constructor(worldUrl?: string, detailUrl?: string, terrainUrl?: string) {
    this.worker = new Worker(new URL('./detail-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onWorkerMessage(ev.data);
    const req: WorkerRequest = { type: 'init', worldUrl, detailUrl, terrainUrl };
    this.worker.postMessage(req);
  }

  private onWorkerMessage(msg: WorkerResponse): void {
    if (msg.type === 'ready') {
      this.worldBounds = msg.worldBounds;
      this.worldMaxZoom = msg.worldMaxZoom;
      this.detailBounds = msg.detailBounds;
      this.detailMaxZoom = msg.detailMaxZoom;
      this.terrainBounds = msg.terrainBounds;
      this.hasTerrain = msg.hasTerrain;
      this.ready = true;
      this.lastSyncSignature = '';
      this.onUpdate?.();
      return;
    }
    if (msg.type === 'error') {
      console.warn('detail tiles unavailable:', msg.message);
      return;
    }
    const k = numKey(msg.z, msg.x, msg.y);
    if (msg.type === 'missing') {
      if (this.missing.size >= MAX_MISSING) this.missing.clear();
      this.missing.add(k);
      return;
    }
    if (msg.places.length > 0) {
      for (const p of msg.places) this.addPlace(p);
    }
    this.placeTilesLoaded.add(k);

    const now = performance.now();
    const prev = this.cache.get(k);
    if (!prev) this.evictIfNeeded(now);
    this.cache.set(k, {
      key: k,
      z: msg.z,
      x: msg.x,
      y: msg.y,
      data: msg.data,
      // Re-cap updates shouldn't flash a full 200ms dissolve over an already-visible tile.
      loadedAt: prev ? prev.loadedAt : now,
      usedAt: now,
      maxRoadTier: msg.maxRoadTier,
      capRoadTier: msg.capRoadTier,
    });
    if (k === this.lastSampleKey) this.lastSampleTile = this.cache.get(k) ?? null;
    this.onUpdate?.();
  }

  private addPlace(p: PlaceLabel): void {
    const list = this.placesByName.get(p.name);
    if (list) {
      for (const existing of list) {
        if (Math.abs(existing.lat - p.lat) < 0.03 && Math.abs(existing.lon - p.lon) < 0.03) {
          existing.lat = p.lat;
          existing.lon = p.lon;
          if (p.minZoom < existing.minZoom) existing.minZoom = p.minZoom;
          if (p.population > existing.population) existing.population = p.population;
          return;
        }
      }
      list.push({ ...p });
    } else {
      this.placesByName.set(p.name, [{ ...p }]);
    }
  }

  private evictIfNeeded(now: number): void {
    while (this.cache.size >= MAX_CACHE) {
      let oldestKey: number | null = null;
      let oldestUsed = Infinity;
      for (const [k, entry] of this.cache) {
        if (this.neededKeys.has(k) && now - entry.usedAt < 200) continue;
        if (entry.usedAt < oldestUsed) {
          oldestUsed = entry.usedAt;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      this.cache.delete(oldestKey);
      if (oldestKey === this.lastSampleKey) {
        this.lastSampleKey = -1;
        this.lastSampleTile = null;
      }
    }
  }

  private hasTileSource(z: number, x: number, y: number): boolean {
    const box = tileToBbox(z, x, y);
    if (z <= this.worldMaxZoom && this.worldBounds && boundsOverlap(box, this.worldBounds)) return true;
    if (z <= this.detailMaxZoom && this.detailBounds && boundsOverlap(box, this.detailBounds)) return true;
    return false;
  }

  /** Maximum planet radius (art px) at `(lat, lon)`, keeping stretched world tiles sharp outside the detail region. */
  maxRadiusAt(lat: number, lon: number, fallbackMax: number): number {
    if (!this.ready || (this.worldMaxZoom === 0 && this.detailMaxZoom === 0)) return fallbackMax;
    const worldCap = this.worldMaxZoom > 0 ? Math.max(fallbackMax, radiusForZoom(this.worldMaxZoom + 1.5, lat)) : fallbackMax;
    if (this.detailBounds && this.detailMaxZoom > 0) {
      const b = this.detailBounds;
      if (lon >= b.minLon - 0.05 && lon <= b.maxLon + 0.05 && lat >= b.minLat - 0.05 && lat <= b.maxLat + 0.05) {
        return this.detailMaxZoom >= 15 ? MAX_DETAIL_RADIUS : Math.max(worldCap, radiusForZoom(this.detailMaxZoom + 0.5, lat));
      }
    }
    return worldCap;
  }

  /** Sync visible tile requests for the current frame. */
  update(view: View, w: number, h: number, now: number): void {
    this.lastSampleKey = -1;
    this.lastSampleTile = null;
    const rawZ = desiredZoom(view.r, view.lat);
    const maxAvail = Math.max(this.worldMaxZoom, this.detailMaxZoom);
    let z = rawZ > 0 && maxAvail > 0 ? Math.min(rawZ, maxAvail) : 0;
    let vis = this.ready && z > 0 ? visibleTiles(view, w, h, z) : [];

    // Outside the detail box, stop requesting over-zoomed tiles and sample worldMaxZoom directly.
    if (z > this.worldMaxZoom && this.detailBounds) {
      const overlapsDetail = vis.some((t) => boundsOverlap(tileToBbox(t.z, t.x, t.y), this.detailBounds!));
      if (!overlapsDetail) {
        z = this.worldMaxZoom > 0 ? Math.min(rawZ, this.worldMaxZoom) : 0;
        vis = z > 0 ? visibleTiles(view, w, h, z) : [];
      }
    }

    this.activeZoom = z;
    if (!this.ready || z === 0) {
      this.visibleCount = 0;
      this.loadedCount = 0;
      this.activeUsesTerrain = false;
      this.hasLoadedData = false;
      if (this.lastSyncSignature !== '') {
        this.lastSyncSignature = '';
        this.neededKeys.clear();
        const req: WorkerRequest = { type: 'sync', needed: [] };
        this.worker.postMessage(req);
      }
      return;
    }

    this.activeUsesTerrain =
      this.hasTerrain &&
      this.terrainBounds !== null &&
      vis.some((t) => boundsOverlap(tileToBbox(t.z, t.x, t.y), this.terrainBounds!));
    this.visibleCount = vis.length;

    const toFetch: TileRequest[] = [];
    const fetchSet = new Set<number>();
    this.neededKeys.clear();
    let loaded = 0;
    let anyLoaded = false;

    // First pass: find the strictest road-tier cap among already-loaded visible tiles at activeZoom
    // so neighbouring tiles never disagree on which road classes are shown.
    let commonCap = 5;
    for (const t of vis) {
      const k = numKey(t.z, t.x, t.y);
      const cached = this.cache.get(k);
      if (cached && cached.maxRoadTier < commonCap) commonCap = cached.maxRoadTier;
    }

    const enqueue = (tz: number, x: number, y: number, capRoadTier = 5) => {
      const k = numKey(tz, x, y);
      if (fetchSet.has(k) || this.missing.has(k)) return;
      fetchSet.add(k);
      toFetch.push({ z: tz, x, y, capRoadTier });
    };

    for (const t of vis) {
      const k = numKey(t.z, t.x, t.y);
      this.neededKeys.add(k);
      const inDetail = this.hasTileSource(t.z, t.x, t.y);
      const cached = inDetail ? this.cache.get(k) : undefined;

      if (cached) {
        cached.usedAt = now;
        loaded++;
        anyLoaded = true;
        if (cached.maxRoadTier > commonCap && cached.capRoadTier > commonCap) {
          enqueue(t.z, t.x, t.y, commonCap);
        }
      } else if (inDetail && !this.missing.has(k)) {
        enqueue(t.z, t.x, t.y, commonCap);
      }

      // Ensure z7 world fallback is warm when outside detailBounds or while detail tiles load.
      if (t.z > this.worldMaxZoom && this.worldMaxZoom > 0 && (!inDetail || !cached || this.missing.has(k))) {
        const shift = t.z - this.worldMaxZoom;
        const wz = this.worldMaxZoom;
        const wx = t.x >> shift;
        const wy = t.y >> shift;
        const wk = numKey(wz, wx, wy);
        this.neededKeys.add(wk);
        const wCached = this.cache.get(wk);
        if (wCached) {
          wCached.usedAt = now;
          anyLoaded = true;
          if (!inDetail) loaded++;
        } else if (this.hasTileSource(wz, wx, wy)) {
          enqueue(wz, wx, wy, 5);
        }
      }

      // Keep direct parent tile warm so zoom-in/out dissolves have a fallback.
      for (let pz = t.z - 1, px = t.x >> 1, py = t.y >> 1; pz >= MIN_DETAIL_ZOOM; pz--, px >>= 1, py >>= 1) {
        const pk = numKey(pz, px, py);
        const pCached = this.cache.get(pk);
        if (pCached) {
          pCached.usedAt = now;
          anyLoaded = true;
          break;
        }
      }
    }

    // When zoomed past z12, ensure the z12 place tile at view centre is fetched once for town labels.
    if (this.activeZoom > 12 && this.detailBounds) {
      const [cmx, cmy] = lonLatToMercator(view.lon, view.lat);
      const pt = mercatorToTile(cmx, cmy, 12);
      const pk = numKey(12, pt.x, pt.y);
      if (
        !this.cache.has(pk) &&
        !this.placeTilesLoaded.has(pk) &&
        !this.missing.has(pk) &&
        boundsOverlap(tileToBbox(12, pt.x, pt.y), this.detailBounds)
      ) {
        enqueue(12, pt.x, pt.y, 5);
      }
    }

    this.loadedCount = loaded;
    this.hasLoadedData = anyLoaded;
    const sig = toFetch.map((t) => `${t.z}/${t.x}/${t.y}:${t.capRoadTier ?? 5}`).join(',');
    if (sig !== this.lastSyncSignature) {
      this.lastSyncSignature = sig;
      const req: WorkerRequest = { type: 'sync', needed: toFetch };
      this.worker.postMessage(req);
    }
  }

  /** True while any visible tile is still dissolving in. */
  animating(now: number): boolean {
    if (this.activeZoom === 0) return false;
    for (const k of this.neededKeys) {
      const tile = this.cache.get(k);
      if (tile && now - tile.loadedAt < DISSOLVE_MS) return true;
    }
    return false;
  }

  /** Return raw 256x256 tile data if (tx, ty) at activeZoom is loaded and fully dissolved. */
  getSettledTile(tx: number, ty: number, now: number): Uint8Array | null {
    const z = this.activeZoom;
    if (z <= 0) return null;
    const k = (z * 32768 + tx) * 32768 + ty;
    let tile: CachedTile | null | undefined;
    if (k === this.lastSampleKey) {
      tile = this.lastSampleTile;
    } else {
      tile = this.cache.get(k) ?? null;
      this.lastSampleKey = k;
      this.lastSampleTile = tile;
    }
    if (!tile || now - tile.loadedAt < DISSOLVE_MS) return null;
    return tile.data;
  }

  /** Sample packed byte `(relief << 5) | mat` at normalized Mercator `(mx, my)`, or -1 if fallback to coarse map. */
  sample(mx: number, my: number, bayerVal: number, now: number): number {
    const z = this.activeZoom;
    if (z <= 0) return -1;
    const n = 1 << z;
    const fx = (mx < 0 ? mx + 1 : mx >= 1 ? mx - 1 : mx) * n;
    const fy = (my < 0 ? 0 : my >= 1 ? 0.9999999 : my) * n;
    const tx = Math.min(n - 1, fx | 0);
    const ty = Math.min(n - 1, fy | 0);
    const k = (z * 32768 + tx) * 32768 + ty;

    let tile: CachedTile | null | undefined;
    if (k === this.lastSampleKey) {
      tile = this.lastSampleTile;
    } else {
      tile = this.cache.get(k) ?? null;
      this.lastSampleKey = k;
      this.lastSampleTile = tile;
    }

    if (tile) {
      const fade = (now - tile.loadedAt) * INV_DISSOLVE;
      if (fade >= 1 || bayerVal < fade) {
        const px = ((fx - tx) * TILE_SIZE) | 0;
        const py = ((fy - ty) * TILE_SIZE) | 0;
        return tile.data[(py >= TILE_SIZE ? TILE_SIZE - 1 : py) * TILE_SIZE + (px >= TILE_SIZE ? TILE_SIZE - 1 : px)]!;
      }
    }

    // Fallback: walk up parent tiles (including enlarged z7 outside the detailed box).
    for (let pz = z - 1, shift = 1; pz >= MIN_DETAIL_ZOOM; pz--, shift++) {
      const ptx = tx >> shift;
      const pty = ty >> shift;
      const pk = (pz * 32768 + ptx) * 32768 + pty;
      const parent = this.cache.get(pk);
      if (parent) {
        const pn = 1 << pz;
        const pfx = (mx < 0 ? mx + 1 : mx >= 1 ? mx - 1 : mx) * pn - ptx;
        const pfy = (my < 0 ? 0 : my >= 1 ? 0.9999999 : my) * pn - pty;
        const px = (pfx * TILE_SIZE) | 0;
        const py = (pfy * TILE_SIZE) | 0;
        return parent.data[(py >= TILE_SIZE ? TILE_SIZE - 1 : py) * TILE_SIZE + (px >= TILE_SIZE ? TILE_SIZE - 1 : px)]!;
      }
    }
    return -1;
  }

  *getPlaces(): IterableIterator<PlaceLabel> {
    for (const list of this.placesByName.values()) {
      for (const p of list) yield p;
    }
  }

  dispose(): void {
    this.worker.terminate();
  }
}
