import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { PMTiles } from 'pmtiles';
import { extractPlaces, rasterizeVectorTile, type PlaceLabel, type TerrainPatch } from './rasterize-tile';
import { lonLatToMercator, mercatorToTile, tileKey, type LonLatBounds, type TileCoord } from './tile-math';

export type TileRequest = TileCoord & { capRoadTier?: number };

export type WorkerRequest =
  | { type: 'init'; worldUrl?: string; detailUrl?: string; terrainUrl?: string }
  | { type: 'sync'; needed: TileRequest[] }
  | { type: 'findPlace'; name: string; lat: number; lon: number };

export type WorkerResponse =
  | {
      type: 'ready';
      worldBounds: LonLatBounds | null;
      worldMaxZoom: number;
      detailBounds: LonLatBounds | null;
      detailMaxZoom: number;
      hasTerrain: boolean;
    }
  | { type: 'error'; message: string }
  | {
      type: 'tile';
      z: number;
      x: number;
      y: number;
      data: Uint8Array;
      places: PlaceLabel[];
      maxRoadTier: number;
      roadTexels: number;
      landTexels: number;
      capRoadTier: number;
    }
  | { type: 'missing'; z: number; x: number; y: number }
  | { type: 'placeFound'; name: string; place: PlaceLabel | null };

let worldPm: PMTiles | null = null;
let worldMaxZoom = 7;
let detailPm: PMTiles | null = null;
let detailMaxZoom = 15;
let terrainPm: PMTiles | null = null;
let terrainMaxZoom = 12;
let terrainBounds: LonLatBounds | null = null;

let pending: TileRequest[] = [];
const activeNeeded = new Map<string, number>(); // key -> capRoadTier
const inFlight = new Set<string>();
const MAX_IN_FLIGHT = 3;

interface CachedTerrain {
  elev: Int16Array;
  width: number;
  height: number;
}
const terrainCache = new Map<string, CachedTerrain | null>();
const terrainPending = new Map<string, Promise<CachedTerrain | null>>();
const MAX_TERRAIN_CACHE = 16;

function putTerrainCache(key: string, val: CachedTerrain | null): void {
  if (terrainCache.size >= MAX_TERRAIN_CACHE) {
    const oldest = terrainCache.keys().next().value;
    if (oldest !== undefined) terrainCache.delete(oldest);
  }
  terrainCache.set(key, val);
}

async function decodeTerrainTile(z: number, x: number, y: number): Promise<CachedTerrain | null> {
  if (!terrainPm) return null;
  const key = tileKey(z, x, y);
  const cached = terrainCache.get(key);
  if (cached !== undefined) {
    terrainCache.delete(key);
    terrainCache.set(key, cached);
    return cached;
  }
  let inflight = terrainPending.get(key);
  if (!inflight) {
    inflight = (async () => {
      try {
        const res = await terrainPm!.getZxy(z, x, y);
        if (!res || res.data.byteLength === 0) {
          putTerrainCache(key, null);
          return null;
        }
        const bmp = await createImageBitmap(new Blob([res.data], { type: 'image/webp' }));
        const canvas = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          bmp.close();
          putTerrainCache(key, null);
          return null;
        }
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
        const w = bmp.width;
        const h = bmp.height;
        bmp.close();
        const elev = new Int16Array(w * h);
        for (let i = 0, p = 0; i < elev.length; i++, p += 4) {
          elev[i] = Math.round(img[p]! * 256 + img[p + 1]! + img[p + 2]! / 256 - 32768);
        }
        const entry: CachedTerrain = { elev, width: w, height: h };
        putTerrainCache(key, entry);
        return entry;
      } catch {
        putTerrainCache(key, null);
        return null;
      } finally {
        terrainPending.delete(key);
      }
    })();
    terrainPending.set(key, inflight);
  }
  return inflight;
}

async function terrainForTile(z: number, x: number, y: number): Promise<TerrainPatch | null> {
  if (!terrainPm || !terrainBounds) return null;
  const tz = Math.min(z, terrainMaxZoom);
  const shift = z - tz;
  const tx = x >> shift;
  const ty = y >> shift;
  const t = await decodeTerrainTile(tz, tx, ty);
  if (!t) return null;
  const subScale = 1 << shift;
  return {
    elev: t.elev,
    width: t.width,
    height: t.height,
    subX: x & (subScale - 1),
    subY: y & (subScale - 1),
    subScale,
  };
}

function pump(): void {
  if (!worldPm && !detailPm) return;
  while (inFlight.size < MAX_IN_FLIGHT && pending.length > 0) {
    const next = pending.shift()!;
    const key = tileKey(next.z, next.x, next.y);
    if (!activeNeeded.has(key) || inFlight.has(key)) continue;
    inFlight.add(key);
    void processTile(next, key);
  }
}

async function processTile(coord: TileRequest, key: string): Promise<void> {
  try {
    const src = coord.z <= worldMaxZoom && worldPm ? worldPm : detailPm ?? worldPm;
    if (!src) return;
    const cap = coord.capRoadTier ?? 5;
    const [vecRes, terrain] = await Promise.all([
      src.getZxy(coord.z, coord.x, coord.y),
      terrainForTile(coord.z, coord.x, coord.y),
    ]);
    if (!activeNeeded.has(key)) return;
    if (!vecRes || vecRes.data.byteLength === 0) {
      workerSelf.postMessage({ type: 'missing', z: coord.z, x: coord.x, y: coord.y });
      return;
    }
    const useCap = activeNeeded.get(key) ?? cap;
    const { data, places, maxRoadTier, roadTexels, landTexels } = rasterizeVectorTile(
      new Uint8Array(vecRes.data),
      coord.z,
      coord.x,
      coord.y,
      terrain,
      useCap,
    );
    workerSelf.postMessage(
      {
        type: 'tile',
        z: coord.z,
        x: coord.x,
        y: coord.y,
        data,
        places,
        maxRoadTier,
        roadTexels,
        landTexels,
        capRoadTier: useCap,
      },
      [data.buffer as ArrayBuffer],
    );
  } catch {
    if (activeNeeded.has(key)) {
      workerSelf.postMessage({ type: 'missing', z: coord.z, x: coord.x, y: coord.y });
    }
  } finally {
    inFlight.delete(key);
    pump();
  }
}

async function openArchive(url: string): Promise<{ pm: PMTiles; bounds: LonLatBounds; maxZoom: number } | null> {
  try {
    const pm = new PMTiles(url);
    const h = await pm.getHeader();
    return {
      pm,
      bounds: { minLon: h.minLon, minLat: h.minLat, maxLon: h.maxLon, maxLat: h.maxLat },
      maxZoom: h.maxZoom,
    };
  } catch {
    return null;
  }
}

const workerSelf = self as unknown as {
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
};

workerSelf.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    const [wRes, dRes, tRes] = await Promise.all([
      msg.worldUrl ? openArchive(msg.worldUrl) : Promise.resolve(null),
      msg.detailUrl ? openArchive(msg.detailUrl) : Promise.resolve(null),
      msg.terrainUrl ? openArchive(msg.terrainUrl) : Promise.resolve(null),
    ]);
    if (!wRes && !dRes) {
      workerSelf.postMessage({ type: 'error', message: 'no vector PMTiles archives available' });
      return;
    }
    if (wRes) {
      worldPm = wRes.pm;
      worldMaxZoom = wRes.maxZoom;
    }
    if (dRes) {
      detailPm = dRes.pm;
      detailMaxZoom = dRes.maxZoom;
    }
    if (tRes) {
      terrainPm = tRes.pm;
      terrainMaxZoom = tRes.maxZoom;
      terrainBounds = tRes.bounds;
    }
    workerSelf.postMessage({
      type: 'ready',
      worldBounds: wRes?.bounds ?? null,
      worldMaxZoom: wRes ? worldMaxZoom : 0,
      detailBounds: dRes?.bounds ?? null,
      detailMaxZoom: dRes ? detailMaxZoom : 0,
      hasTerrain: Boolean(tRes),
    });
  } else if (msg.type === 'sync') {
    activeNeeded.clear();
    pending = [];
    for (const t of msg.needed) {
      const k = tileKey(t.z, t.x, t.y);
      activeNeeded.set(k, t.capRoadTier ?? 5);
      if (!inFlight.has(k)) pending.push(t);
    }
    pump();
  } else if (msg.type === 'findPlace') {
    let found: PlaceLabel | null = null;
    const src = detailPm ?? worldPm;
    if (src) {
      const z = detailPm ? Math.min(12, detailMaxZoom) : worldMaxZoom;
      const [mx, my] = lonLatToMercator(msg.lon, msg.lat);
      const c = mercatorToTile(mx, my, z);
      const n = 1 << z;
      outer: for (let dy = -1; dy <= 1; dy++) {
        const y = c.y + dy;
        if (y < 0 || y >= n) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const x = (c.x + dx + n) % n;
          try {
            const res = await src.getZxy(z, x, y);
            if (!res || res.data.byteLength === 0) continue;
            const vt = new VectorTile(new PbfReader(new Uint8Array(res.data)));
            for (const p of extractPlaces(vt.layers.places, z, x, y)) {
              if (p.name === msg.name) {
                found = p;
                break outer;
              }
            }
          } catch {
            // ignore missing neighbor tile
          }
        }
      }
    }
    workerSelf.postMessage({ type: 'placeFound', name: msg.name, place: found });
  }
};
