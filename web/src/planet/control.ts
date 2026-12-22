import { clamp, DEG, lonDelta, wrapLon } from './geo';

const IDLE_SPEED = -2.4; // deg/s; negative = the surface drifts west → east, like the real Earth
const IDLE_DELAY = 3.5; // seconds after the last touch before idle spin resumes
// Fling: after letting go the globe keeps the speed you threw it at and slows
// down exponentially, like Google Earth. velocity halves every ln2/FRICTION s.
const FRICTION = 1.1; // 1/s: a brisk flick coasts for ~3 seconds
const FLING_WINDOW = 80; // ms of pointer movement used to measure the throw
const FLING_STALE = 60; // ms: if the pointer had stopped this long before release, no fling
const MAX_SPIN = 600; // deg/s
const MAX_LAT = 80;
export const MIN_ZOOM = 0.7;
/** Default zoom limit; the scene raises it so the planet can grow to a fixed size in art px. */
export const MAX_ZOOM = 3.4;

/**
 * Pointer speed (deg/s) over the last FLING_WINDOW ms before `now`. Zero if
 * the pointer had come to rest before release.
 */
export function flingVelocity(samples: { t: number; dLat: number; dLon: number }[], now: number): { lat: number; lon: number } {
  const last = samples[samples.length - 1];
  if (!last || now - last.t > FLING_STALE) return { lat: 0, lon: 0 };
  const inWindow = samples.filter((s) => now - s.t <= FLING_WINDOW);
  if (!inWindow.length) return { lat: 0, lon: 0 };
  // motion in the window started at the sample just before it (or ~a frame earlier)
  const firstIdx = samples.indexOf(inWindow[0]!);
  const start = firstIdx > 0 ? samples[firstIdx - 1]!.t : inWindow[0]!.t - 16;
  const span = Math.max(16, now - start) / 1000;
  return {
    lat: inWindow.reduce((a, s) => a + s.dLat, 0) / span,
    lon: inWindow.reduce((a, s) => a + s.dLon, 0) / span,
  };
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

interface Flight {
  fromLat: number;
  fromLon: number;
  dLat: number;
  dLon: number;
  fromZoom: number;
  toZoom: number;
  t: number;
  duration: number;
}

/**
 * The planet's orientation and zoom, and how they move: drag with inertia,
 * gentle idle spin, wheel/pinch zoom and smooth fly-to.
 */
export class PlanetControl {
  lat = 22;
  lon = 12;
  zoom = 1;
  private vLat = 0;
  private vLon = 0;
  private idleSpeed = 0;
  private sinceTouch = IDLE_DELAY; // start spinning straight away
  private dragging = false;
  private flight: Flight | null = null;
  private samples: { t: number; dLat: number; dLon: number }[] = [];
  /** The last press caught a fling or a fly-to: its tap means "stop", not "this spot". */
  stoppedMotion = false;
  /** Upper zoom limit (set by the scene from the screen size). */
  maxZoom = MAX_ZOOM;
  /** Optional location-dependent upper zoom limit (used by flyTo). */
  maxZoomFor: ((lat: number, lon: number) => number) | null = null;
  /** When false (reduced motion, or a panel is open), no idle spin. */
  idleEnabled = true;
  /**
   * Bumped on every change to lat/lon/zoom, however it happened (input
   * handlers run between frames), so the renderer knows to redraw.
   */
  version = 0;

  /** Drag by a screen delta (art px) on a disc of radius r (art px). */
  dragBy(dx: number, dy: number, r: number, now: number): void {
    this.flight = null;
    this.dragging = true;
    this.sinceTouch = 0;
    // A full disc-width drag turns the globe by ~115°: feels like grabbing the surface.
    const k = 57.3 / r;
    const dLon = (-dx * k) / Math.max(0.25, Math.cos(this.lat * DEG));
    const dLat = dy * k;
    this.lon = wrapLon(this.lon + dLon);
    this.lat = clamp(this.lat + dLat, -MAX_LAT, MAX_LAT);
    this.version++;
    this.samples.push({ t: now, dLat, dLon });
    // keep one sample older than the window, to know when the window's motion began
    while (this.samples.length > 2 && now - this.samples[1]!.t > FLING_WINDOW) this.samples.shift();
  }

  startDrag(): void {
    // anything slower than the idle drift counts as already still
    const still = -IDLE_SPEED / Math.max(1, this.zoom);
    this.stoppedMotion = this.flight !== null || Math.hypot(this.vLat, this.vLon) > still;
    this.touched = true;
    this.dragging = true;
    this.flight = null;
    this.vLat = this.vLon = 0;
    this.idleSpeed = 0;
    this.samples = [];
    this.sinceTouch = 0;
  }

  /** Let go: carry on at the speed the pointer was moving (a fling). */
  endDrag(now: number): void {
    this.dragging = false;
    const v = flingVelocity(this.samples, now);
    this.vLon = clamp(v.lon, -MAX_SPIN, MAX_SPIN);
    this.vLat = clamp(v.lat, -MAX_SPIN / 2, MAX_SPIN / 2);
    this.samples = [];
  }

  /** Postpone idle spin (e.g. while the mouse rests on a pin). */
  poke(): void {
    this.sinceTouch = 0;
    this.idleSpeed = 0;
  }

  zoomBy(factor: number): void {
    this.touched = true;
    this.zoom = clamp(this.zoom * factor, MIN_ZOOM, this.maxZoom);
    this.sinceTouch = 0;
    this.version++;
  }

  /** Keep a point under the pointer while zooming: shift the view by this much. */
  shift(dLat: number, dLon: number): void {
    this.lat = clamp(this.lat + dLat, -MAX_LAT, MAX_LAT);
    this.lon = wrapLon(this.lon + dLon);
    this.version++;
  }

  /** Keyboard nudge: a short spin in a direction (degrees/second impulse, scaled down when zoomed in). */
  nudge(dLat: number, dLon: number): void {
    dLat /= Math.max(1, this.zoom);
    dLon /= Math.max(1, this.zoom);
    this.touched = true;
    this.flight = null;
    this.sinceTouch = 0;
    this.idleSpeed = 0;
    this.vLat = clamp(this.vLat + dLat, -120, 120);
    this.vLon = clamp(this.vLon + dLon, -200, 200);
  }

  setZoom(z: number): void {
    this.zoom = clamp(z, MIN_ZOOM, this.maxZoom);
    this.sinceTouch = 0;
    this.version++;
  }

  /** Smoothly rotate so lat/lon faces the viewer (optionally zooming). */
  flyTo(lat: number, lon: number, zoom = this.zoom, duration = 0.9): void {
    this.vLat = this.vLon = 0;
    this.idleSpeed = 0;
    this.sinceTouch = 0;
    const toLat = clamp(lat, -MAX_LAT, MAX_LAT);
    const limit = this.maxZoomFor ? this.maxZoomFor(toLat, lon) : this.maxZoom;
    this.flight = {
      fromLat: this.lat,
      fromLon: this.lon,
      dLat: toLat - this.lat,
      dLon: lonDelta(this.lon, lon),
      fromZoom: this.zoom,
      toZoom: clamp(zoom, MIN_ZOOM, limit),
      t: 0,
      duration,
    };
  }

  /** True until someone drags, zooms or flies somewhere. */
  get untouched(): boolean {
    return !this.touched;
  }
  private touched = false;

  /** Dragged, flying, or gliding after a drag (not just idle spin). */
  get handled(): boolean {
    const minV = 0.05 / Math.max(1, this.zoom);
    return this.dragging || this.flight !== null || Math.abs(this.vLon) + Math.abs(this.vLat) > minV;
  }

  /** True while a pointer drag is active. */
  get isDragging(): boolean {
    return this.dragging;
  }

  /** True while a fly-to animation is in progress. */
  get isFlying(): boolean {
    return this.flight !== null;
  }

  /** Advance by dt seconds. Returns true if anything changed. */
  update(dt: number, reducedMotion: boolean, forceIdle = false): boolean {
    dt = Math.min(dt, 0.1);
    const prevLat = this.lat;
    const prevLon = this.lon;
    const prevZoom = this.zoom;
    if (this.flight) {
      const f = this.flight;
      f.t = reducedMotion ? f.duration : f.t + dt;
      const e = f.duration <= 0 ? 1 : easeInOut(Math.min(1, f.t / f.duration));
      this.lat = f.fromLat + f.dLat * e;
      this.lon = wrapLon(f.fromLon + f.dLon * e);
      this.zoom = f.t >= f.duration ? f.toZoom : f.fromZoom * (f.toZoom / f.fromZoom) ** e;
      if (f.t >= f.duration) this.flight = null;
    } else if (!this.dragging) {
      this.sinceTouch += dt;
      const decay = Math.exp(-FRICTION * dt);
      this.vLon *= decay;
      this.vLat *= decay;
      const minV = 0.05 / Math.max(1, this.zoom);
      if (Math.abs(this.vLon) < minV) this.vLon = 0;
      if (Math.abs(this.vLat) < minV) this.vLat = 0;
      // ease the idle spin in and out rather than snapping
      // the same gentle drift on screen at any zoom: slower in degrees when zoomed in
      const idle = IDLE_SPEED / Math.max(1, this.zoom);
      const target = this.idleEnabled && (!reducedMotion || forceIdle) && this.sinceTouch > IDLE_DELAY ? idle : 0;
      this.idleSpeed += (target - this.idleSpeed) * Math.min(1, dt * 0.8);
      if (Math.abs(this.idleSpeed) < 0.001 / Math.max(1, this.zoom) && target === 0) this.idleSpeed = 0;
      this.lon = wrapLon(this.lon + (this.vLon + this.idleSpeed) * dt);
      this.lat = clamp(this.lat + this.vLat * dt, -MAX_LAT, MAX_LAT);
      if (Math.abs(this.lat) >= MAX_LAT) this.vLat = 0;
    }
    const changed = this.lat !== prevLat || this.lon !== prevLon || this.zoom !== prevZoom;
    if (changed) this.version++;
    return changed;
  }
}
