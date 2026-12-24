import { attachInput } from './input';
import { motion } from './motion';
import type { DetailTileLayer } from './planet/detail-tiles';
import { loadBiomes, loadBorders } from './planet/earth';
import { PlanetControl } from './planet/control';
import { GroundSnap, lonDelta, unproject, UnwrappedLon, type View } from './planet/geo';
import { PixelCanvas } from './render/pixels';
import { PinLayer } from './render/pins';
import { PlanetRenderer } from './render/planet';
import { Starfield } from './render/stars';

const CLOUD_SPEED = 0.8; // deg/s, relative to the ground
/**
 * Deepest zoom, as a planet radius in art px (whatever the screen): enough
 * that places ~20km apart (Tokyo and Yokohama) get separate pins.
 */
const MAX_RADIUS = 4800;

export interface SceneOptions {
  maxRadius?: number;
  detailTiles?: DetailTileLayer | null;
}

/** Owns the canvas and the frame loop: sky, planet and (later) pins. */
export class Scene {
  readonly px: PixelCanvas;
  readonly control = new PlanetControl();
  readonly pins = new PinLayer();
  maxRadius: number;
  detailTiles: DetailTileLayer | null;
  private ground = new GroundSnap();
  private stars = new Starfield();
  private starsW = 0;
  private starsH = 0;
  private planet = new PlanetRenderer();
  private lastFrame = 0;
  /** 0 → 1 once the map has loaded: the planet dithers in. */
  private reveal = 0;
  private mapReady = false;
  private lastDraw = 0;
  private drawnVersion = -1;
  private clearings: Uint8Array | null = null;
  /** Continuous longitude for star parallax (no jump at ±180°). */
  private skyLon = new UnwrappedLon();
  private dirty = true;
  cloudsEnabled = true;
  highContrastCoast = false;
  forceIdle = false;
  forceCloudDrift = false;
  /** Shift of the planet centre (art px), e.g. to make room for a panel. */
  private offset = { x: 0, y: 0 };
  private offsetTarget = { x: 0, y: 0 };
  view: View = { lat: 0, lon: 0, cx: 0, cy: 0, r: 10 };
  onTap: ((x: number, y: number) => void) | null = null;
  onHover: ((x: number, y: number) => void) | null = null;
  onFrame: ((view: View, frameMs: number) => void) | null = null;

  constructor(canvas: HTMLCanvasElement, opts: SceneOptions = {}) {
    this.maxRadius = opts.maxRadius ?? MAX_RADIUS;
    this.detailTiles = opts.detailTiles ?? null;
    if (this.detailTiles) this.detailTiles.onUpdate = () => this.invalidate();
    this.control.maxZoomFor = (lat, lon) => Math.max(3.4, this.maxRadiusFor(lat, lon) / this.baseRadius());
    this.px = new PixelCanvas(canvas);
    this.px.onResize = () => {
      this.dirty = true;
    };
    this.px.onResize();
    Promise.all([loadBiomes(), loadBorders()])
      .then(([map, borders]) => {
        this.planet.setMap(map);
        this.planet.setBorders(borders);
        this.mapReady = true;
        this.dirty = true;
      })
      .catch((err) => console.error(err));

    attachInput(this.px, {
      dragStart: () => this.control.startDrag(),
      drag: (dx, dy, now) => this.control.dragBy(dx, dy, this.view.r, now),
      dragEnd: (now) => this.control.endDrag(now),
      zoom: (f, x, y) => this.zoomAt(f, x, y),
      tap: (x, y) => this.onTap?.(x, y),
      hover: (x, y) => this.onHover?.(x, y),
    });
    requestAnimationFrame((t) => this.frame(t));
  }

  /** Zoom, keeping the spot under (x, y) art px where it is (like Google Earth). */
  zoomAt(factor: number, x: number, y: number): void {
    const before = unproject(this.computeView(), x, y);
    this.control.zoomBy(factor);
    if (!before) return; // pointer off the planet: zoom about the centre
    // two passes: the correction is a small rotation, nearly linear
    for (let i = 0; i < 2; i++) {
      const after = unproject(this.computeView(), x, y);
      if (!after) return;
      this.control.shift(before.lat - after.lat, lonDelta(after.lon, before.lon));
    }
  }

  /** Clear clouds around these spots (photos), or null to leave the sky alone. */
  setClearings(spots: { lat: number; lon: number }[] | null): void {
    this.clearings = spots && spots.length ? PlanetRenderer.clearingsFor(spots) : null;
    this.dirty = true;
  }

  setDetailTiles(detail: DetailTileLayer | null): void {
    this.detailTiles = detail;
    if (detail) detail.onUpdate = () => this.invalidate();
    this.dirty = true;
  }

  private maxRadiusFor(lat: number, lon: number): number {
    return this.detailTiles ? this.detailTiles.maxRadiusAt(lat, lon, this.maxRadius) : this.maxRadius;
  }

  invalidate(): void {
    this.dirty = true;
  }

  /** Base planet radius for this screen, in art px. */
  baseRadius(): number {
    const { width: w, height: h } = this.px;
    return Math.max(16, Math.min(w * 0.4, h * 0.33));
  }

  /** Move the planet centre (art px) smoothly, e.g. when a panel opens. */
  setOffset(x: number, y: number): void {
    this.offsetTarget = { x, y };
  }

  private computeView(): View {
    const { width: w, height: h } = this.px;
    return {
      lat: this.control.lat,
      lon: this.control.lon,
      cx: Math.floor(w / 2 + this.offset.x),
      cy: Math.floor(h / 2 + this.offset.y),
      // integer radius: the disc grows in whole-pixel steps
      r: Math.round(this.baseRadius() * this.control.zoom),
    };
  }

  private frame(now: number) {
    requestAnimationFrame((t) => this.frame(t));
    const dt = this.lastFrame ? (now - this.lastFrame) / 1000 : 0;
    this.lastFrame = now;
    const reduced = motion.reduced;

    this.control.update(dt, reduced, this.forceIdle);
    this.control.maxZoom = Math.max(3.4, this.maxRadiusFor(this.control.lat, this.control.lon) / this.baseRadius());
    // If the camera panned out of the detail region while zoomed deep, ease zoom back to the world limit.
    if (!this.control.isDragging && !this.control.isFlying && this.control.zoom > this.control.maxZoom) {
      const nextZ = reduced
        ? this.control.maxZoom
        : this.control.zoom * (this.control.maxZoom / this.control.zoom) ** Math.min(1, dt * 8);
      this.control.setZoom(Math.abs(nextZ - this.control.maxZoom) < 0.01 ? this.control.maxZoom : nextZ);
    }
    // Redraw for any orientation/zoom change, including ones made by input
    // handlers since the last frame (drags), not just by update().
    let changed = this.control.version !== this.drawnVersion;
    if (this.detailTiles?.animating(now)) changed = true;
    if (this.mapReady && this.reveal < 1) {
      // stepped dissolve: 8 steps over ~0.6s
      this.reveal = reduced ? 1 : Math.min(1, this.reveal + dt / 0.6);
      changed = true;
    }
    for (const k of ['x', 'y'] as const) {
      const d = this.offsetTarget[k] - this.offset[k];
      if (Math.abs(d) > 0.05) {
        this.offset[k] += reduced ? d : d * Math.min(1, dt * 8);
        changed = true;
      } else if (d !== 0) {
        this.offset[k] = this.offsetTarget[k];
        changed = true;
      }
    }

    // Pixel art moves in steps: 30fps is plenty for idle drift and twinkles.
    // While being handled (dragged, flown, gliding) go full rate, even with
    // reduced motion: that's direct manipulation, not decoration.
    const interval = this.control.handled || this.detailTiles?.animating(now) ? 1000 / 60 - 2 : 1000 / 30 - 2;
    const animateSky = !reduced || this.forceCloudDrift;
    if (!this.dirty && !changed && (!animateSky || now - this.lastDraw < 1000 / 30 - 2)) return;
    if (!this.dirty && now - this.lastDraw < interval) return;
    const drawStart = performance.now();
    this.lastDraw = now;
    this.dirty = false;
    this.drawnVersion = this.control.version;

    const t = now / 1000;
    this.view = this.ground.snap(this.computeView());
    const { buf, width: w, height: h } = this.px;
    this.detailTiles?.update(this.view, w, h, now);
    // Skip starfield work when the planet disc covers the entire viewport.
    const rLim = (this.view.r - 2) ** 2;
    const dx0 = this.view.cx;
    const dx1 = w - this.view.cx;
    const dy0 = this.view.cy;
    const dy1 = h - this.view.cy;
    const maxCorner2 = Math.max(dx0 * dx0, dx1 * dx1) + Math.max(dy0 * dy0, dy1 * dy1);
    if (this.view.r < 16 || maxCorner2 >= rLim) {
      if (this.starsW !== w || this.starsH !== h) {
        this.stars.resize(w, h);
        this.starsW = w;
        this.starsH = h;
      }
      this.stars.draw(buf, t, this.skyLon.update(this.view.lon), this.view.lat, !reduced);
    }
    const reveal = Math.ceil(this.reveal * 8) / 8;
    if (reveal > 0) {
      this.planet.draw(buf, w, h, this.view, {
        cloudLon: this.cloudsEnabled ? (animateSky ? t * CLOUD_SPEED : 0) : null,
        reveal,
        clearings: this.clearings,
        highContrastCoast: this.highContrastCoast,
        detail: this.detailTiles,
        now,
        ditherX: this.ground.x,
        ditherY: this.ground.y,
      });
    }
    if (reveal >= 1) this.pins.draw(buf, w, h, this.view, t, !reduced);
    this.px.present();
    const frameMs = performance.now() - drawStart;
    this.onFrame?.(this.view, frameMs);
  }
}
