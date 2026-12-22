import '@fontsource/silkscreen/400.css';
import './style.css';
import { motion } from './motion';
import { CITIES } from './planet/cities';
import { DetailTileLayer } from './planet/detail-tiles';
import { project, type View } from './planet/geo';
import type { PlaceLabel } from './planet/rasterize-tile';
import { metersPerArtPx } from './planet/tile-math';
import { applyPaletteToCss } from './render/palette';
import type { PlacedItem } from './render/pins';
import { Scene } from './scene';

const MAX_DETAIL_RADIUS = 1_300_000; // ~4.9 m per normal art pixel

interface TownPreset {
  name: string;
  lat: number;
  lon: number;
}

applyPaletteToCss();
// Animate fly-to, clouds and tile dissolve on the test page without changing localStorage.
motion.reduced = false;

const params = new URLSearchParams(location.search);
const worldUrl = params.get('world') || '/maps/world-z7.pmtiles';
const detailUrl = params.get('map') || '/maps/gard-z15.pmtiles';
const terrainUrl = params.get('terrain') || '/maps/gard-terrain.pmtiles';
const townsUrl = params.get('towns') || '/maps/towns.json';

const detail = new DetailTileLayer(worldUrl, detailUrl, terrainUrl);

const canvas = document.querySelector<HTMLCanvasElement>('#sky')!;
const scene = new Scene(canvas, { maxRadius: MAX_DETAIL_RADIUS, detailTiles: detail });
scene.control.lat = 28;
scene.control.lon = 5;
scene.control.zoom = 1;
scene.control.idleEnabled = false;

const loadedTowns: TownPreset[] = [];

function toPinItem(t: TownPreset, idx: number): PlacedItem {
  return {
    id: `town-pin-${idx}`,
    kind: 'photo',
    name: t.name,
    mime: 'image/jpeg',
    size: 0,
    width: 1,
    height: 1,
    duration: null,
    takenAt: null,
    uploadedAt: '',
    lat: t.lat,
    lon: t.lon,
    locationSource: 'exif',
    place: { city: t.name, country: '' },
    status: 'ready',
    error: null,
    thumbUrl: '',
    displayUrl: '',
    originalUrl: '',
  };
}

// ---------------------------------------------------------------- labels (towns & villages only, non-overlapping)

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const overlay = document.querySelector<HTMLElement>('#globe-overlay')!;
const labelPool: HTMLSpanElement[] = Array.from({ length: 16 }, () => {
  const el = document.createElement('span');
  el.className = 'city-label';
  el.hidden = true;
  overlay.append(el);
  return el;
});

function overlaps(a: Box, b: Box): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

function renderLabels(view: View): void {
  const cssPx = scene.px.cssPx || 3;
  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  const isPhone = Math.min(viewW, viewH) < 600;
  const occupied: Box[] = [];

  for (const sel of ['.detail-readout', '.detail-controls', '.detail-credit']) {
    const node = document.querySelector<HTMLElement>(sel);
    if (!node) continue;
    const rect = node.getBoundingClientRect();
    occupied.push({ x1: rect.left - 6, y1: rect.top - 6, x2: rect.right + 6, y2: rect.bottom + 6 });
  }

  for (const hit of scene.pins.hits) {
    const px = hit.x * cssPx;
    const py = hit.y * cssPx;
    occupied.push({ x1: px - 14, y1: py - 30, x2: px + 14, y2: py + 6 });
  }

  const maxLabels = isPhone ? 6 : 12;
  const z = detail.activeZoom;

  type LabelCandidate = {
    name: string;
    lat: number;
    lon: number;
    tier: 1 | 2 | 3;
    rank: number;
  };
  let candidates: LabelCandidate[];

  if (z === 0) {
    const tierLimit = view.r >= 250 ? 3 : view.r >= 130 ? 2 : 1;
    candidates = CITIES.filter((c) => c.tier <= tierLimit).map((c) => ({
      name: c.name,
      lat: c.lat,
      lon: c.lon,
      tier: c.tier,
      rank: c.prio - c.tier * 10,
    }));
  } else {
    const list: PlaceLabel[] = [];
    for (const p of detail.getPlaces()) {
      if (p.minZoom <= z + 1) list.push(p);
    }
    candidates = list.map((p) => {
      const tier: 1 | 2 | 3 = p.kindDetail === 'city' ? 1 : p.kindDetail === 'town' ? 2 : 3;
      const tierWeight = tier === 1 ? 200_000_000 : tier === 2 ? 10_000_000 : 0;
      return {
        name: p.name,
        lat: p.lat,
        lon: p.lon,
        tier,
        rank: tierWeight + p.population,
      };
    });
  }

  candidates.sort((a, b) => b.rank - a.rank);

  let count = 0;
  for (const cand of candidates) {
    if (count >= maxLabels || count >= labelPool.length) break;
    const p = project(view, cand.lat, cand.lon);
    if (p.z < 0.2) continue;
    const sx = p.x * cssPx;
    const sy = p.y * cssPx;
    const bw = cand.name.length * (isPhone ? 6.8 : 7.6) + 14;
    const bh = isPhone ? 20 : 22;
    if (sx - bw / 2 < 8 || sx + bw / 2 > viewW - 8 || sy - bh / 2 < 8 || sy + bh / 2 > viewH - 8) continue;
    const box: Box = { x1: sx - bw / 2 - 4, y1: sy - bh / 2 - 4, x2: sx + bw / 2 + 4, y2: sy + bh / 2 + 4 };
    if (occupied.some((b) => overlaps(box, b))) continue;
    occupied.push(box);

    const el = labelPool[count++]!;
    el.hidden = false;
    el.className = `city-label tier${cand.tier}`;
    el.style.left = `${Math.round(sx)}px`;
    el.style.top = `${Math.round(sy)}px`;
    el.textContent = cand.name;
  }
  for (let i = count; i < labelPool.length; i++) labelPool[i]!.hidden = true;
}

// ---------------------------------------------------------------- readout & perf stats

const readoutEl = document.querySelector<HTMLElement>('#readout')!;
const frameWindow: number[] = [];
const drawStamps: number[] = [];
let worstFrameMs = 0;
let lastReadoutAt = 0;

function resetStats(): void {
  frameWindow.length = 0;
  drawStamps.length = 0;
  worstFrameMs = 0;
  lastReadoutAt = 0;
}

function getStats() {
  const sum = frameWindow.reduce((a, b) => a + b, 0);
  const avg = frameWindow.length ? sum / frameWindow.length : 0;
  const now = performance.now();
  while (drawStamps.length > 0 && now - drawStamps[0]! > 1000) drawStamps.shift();
  const road = detail.measureRoadShare();
  return {
    samples: frameWindow.length,
    avgMs: avg,
    worstMs: worstFrameMs,
    fps: drawStamps.length,
    r: scene.view.r,
    zoom: detail.activeZoom,
    mPerPx: metersPerArtPx(scene.view.r),
    visibleTiles: detail.visibleCount,
    loadedTiles: detail.loadedCount,
    fineMode: scene.finePixels,
    fineActive: scene.px.isFine,
    roadShare: road.share,
  };
}

function updateReadout(view: View, now: number): void {
  if (now - lastReadoutAt < 120) return;
  lastReadoutAt = now;
  const s = getStats();
  const m = s.mPerPx;
  const scaleStr = m >= 1000 ? `${(m / 1000).toFixed(2)} km/px` : `${m.toFixed(1)} m/px`;
  const zStr = s.zoom > 0 ? `z${s.zoom}` : 'globe';
  const tileStr = s.zoom > 0 ? ` · tiles ${s.loadedTiles}/${s.visibleTiles}` : '';
  const fineStr = s.fineActive ? ' · fine' : '';
  const roadStr = s.zoom >= 8 ? ` · roads ${(s.roadShare * 100).toFixed(1)}%` : '';
  readoutEl.textContent =
    `${zStr} (${view.r}px) · ${scaleStr}${fineStr}${tileStr}\n` +
    `${s.fps} fps · avg ${s.avgMs.toFixed(1)} ms · max ${s.worstMs.toFixed(1)} ms${roadStr}`;
}

scene.onFrame = (view, frameMs) => {
  const now = performance.now();
  frameWindow.push(frameMs);
  if (frameWindow.length > 120) frameWindow.shift();
  if (frameMs > worstFrameMs) worstFrameMs = frameMs;
  drawStamps.push(now);
  while (drawStamps.length > 0 && now - drawStamps[0]! > 1000) drawStamps.shift();

  renderLabels(view);
  updateReadout(view, now);
};

// ---------------------------------------------------------------- buttons, presets & keys

let flySeq = 0;

function flyToRadius(lat: number, lon: number, targetNormalR: number, duration = 1.2): void {
  const scale = scene.px.normalCssPx / scene.px.cssPx;
  const targetZoom = (targetNormalR * scale) / scene.baseRadius();
  scene.control.flyTo(lat, lon, targetZoom, duration);
}

async function flyTown(town: TownPreset): Promise<void> {
  const seq = ++flySeq;
  const label = detail.ready ? await detail.findPlace(town.name, town.lat, town.lon) : null;
  if (seq !== flySeq) return;
  const lat = label?.lat ?? town.lat;
  const lon = label?.lon ?? town.lon;
  const normalR = scene.view.r * (scene.px.cssPx / scene.px.normalCssPx);
  const nearTown = Math.hypot(scene.control.lat - lat, scene.control.lon - lon) < 0.03;
  const targetR = nearTown && normalR > 200_000 ? 1_274_200 : 420_000;
  flyToRadius(lat, lon, targetR, 1.2);
}

const controlsEl = document.querySelector<HTMLElement>('#controls')!;
const pixelsBtn = document.querySelector<HTMLButtonElement>('#btn-pixels')!;

function setFinePixels(enabled: boolean): void {
  scene.finePixels = enabled;
  pixelsBtn.textContent = enabled ? 'Pixels: fine' : 'Pixels: normal';
  resetStats();
  scene.invalidate();
}

pixelsBtn.addEventListener('click', () => setFinePixels(!scene.finePixels));

async function loadTownPresets(): Promise<void> {
  try {
    const res = await fetch(townsUrl);
    if (!res.ok) return;
    const raw: unknown = await res.json();
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as TownPreset).name === 'string' &&
        typeof (entry as TownPreset).lat === 'number' &&
        typeof (entry as TownPreset).lon === 'number'
      ) {
        loadedTowns.push(entry as TownPreset);
      }
    }
    if (!loadedTowns.length) return;
    scene.pins.setItems(loadedTowns.map(toPinItem));
    for (const town of loadedTowns) {
      const btn = document.createElement('button');
      btn.className = 'detail-btn';
      btn.type = 'button';
      btn.dataset.town = town.name;
      btn.textContent = town.name;
      btn.addEventListener('click', () => void flyTown(town));
      controlsEl.insertBefore(btn, pixelsBtn);
    }
    scene.invalidate();
  } catch {
    // Optional preset file absent: keep generic controls only.
  }
}
void loadTownPresets();

canvas.addEventListener('pointerdown', () => {
  flySeq++;
});

document.querySelector('#btn-globe')!.addEventListener('click', () => {
  flySeq++;
  scene.control.flyTo(28, 5, 1, 1.0);
});
document.querySelector('#btn-zoom-in')!.addEventListener('click', () => scene.control.zoomBy(1.6));
document.querySelector('#btn-zoom-out')!.addEventListener('click', () => scene.control.zoomBy(1 / 1.6));
readoutEl.addEventListener('click', () => resetStats());

addEventListener('keydown', (e) => {
  const turn: Record<string, [number, number]> = {
    ArrowLeft: [0, -60],
    ArrowRight: [0, 60],
    ArrowUp: [40, 0],
    ArrowDown: [-40, 0],
  };
  if (turn[e.key]) {
    scene.control.nudge(...turn[e.key]!);
    e.preventDefault();
  } else if (e.key === '+' || e.key === '=') scene.control.zoomBy(1.35);
  else if (e.key === '-' || e.key === '_') scene.control.zoomBy(1 / 1.35);
});

Object.assign(window, {
  __detailTest: {
    scene,
    detail,
    resetStats,
    getStats,
    flyToRadius,
    setFinePixels,
    towns: loadedTowns,
  },
});
