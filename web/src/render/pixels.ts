/**
 * A full-screen canvas at low "art" resolution. Each art pixel covers an
 * integer number of *device* pixels, whatever devicePixelRatio is, so the
 * nearest-neighbour upscale stays perfectly crisp.
 */
export class PixelCanvas {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  width = 0;
  height = 0;
  /** Device pixels per art pixel (integer). */
  devicePx = 1;
  /** CSS pixels per art pixel (devicePx / devicePixelRatio). */
  cssPx = 1;
  /** CSS pixels per normal (1x) art pixel, unaffected by fine mode. */
  normalCssPx = 1;
  private fine = false;
  image!: ImageData;
  buf!: Uint32Array;
  onResize: (() => void) | null = null;

  /**
   * A fixed, full-screen, invisible element we measure for the screen size.
   * window.innerHeight can't be trusted: iOS home-screen apps with a
   * translucent status bar report it without the status bar while the page
   * starts underneath it, which left a strip of bare background at the bottom.
   */
  private sizer: HTMLElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.sizer = document.createElement('div');
    this.sizer.setAttribute('aria-hidden', 'true');
    this.sizer.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;';
    document.body.prepend(this.sizer);
    this.resize();
    addEventListener('resize', () => this.resize());
    // also catches iOS toolbars and the status bar settling after launch
    new ResizeObserver(() => this.resize()).observe(this.sizer);
    this.watchDpr();
  }

  /** Target CSS px per art pixel, by screen size (the spec asks for ~3–4). */
  static cssScaleFor(w: number, h: number): number {
    const short = Math.min(w, h);
    if (short < 600) return 3;
    if (short < 1300) return 4;
    return Math.round(short / 300);
  }

  get isFine(): boolean {
    return this.fine;
  }

  /** Halve art-pixel size (keeping integer device pixels) when zoomed in. */
  setFine(enabled: boolean): void {
    if (this.fine === enabled) return;
    this.fine = enabled;
    this.resize();
  }

  resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.sizer.getBoundingClientRect();
    const vw = Math.max(rect.width, window.innerWidth);
    const vh = Math.max(rect.height, window.innerHeight);
    const normalDev = Math.max(1, Math.round(PixelCanvas.cssScaleFor(vw, vh) * dpr));
    this.normalCssPx = normalDev / dpr;
    this.devicePx = this.fine ? Math.max(1, Math.floor(normalDev / 2)) : normalDev;
    this.cssPx = this.devicePx / dpr;
    const w = Math.ceil((vw * dpr) / this.devicePx);
    const h = Math.ceil((vh * dpr) / this.devicePx);
    if (w === this.width && h === this.height && this.image) {
      this.applyCss(normalDev);
      return;
    }
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;
    this.image = this.ctx.createImageData(w, h);
    this.buf = new Uint32Array(this.image.data.buffer);
    this.applyCss(normalDev);
    this.onResize?.();
  }

  private applyCss(normalDev: number) {
    this.canvas.style.width = `${this.width * this.cssPx}px`;
    this.canvas.style.height = `${this.height * this.cssPx}px`;
    const root = document.documentElement.style;
    root.setProperty('--px', `${this.cssPx}px`);
    // UI text uses half-size pixels (still whole device pixels, so still crisp):
    // at full art-pixel size the "tiny" title would be huge.
    const dpr = this.devicePx / this.cssPx;
    root.setProperty('--tpx', `${Math.max(1, Math.round(normalDev / 2)) / dpr}px`);
  }

  private watchDpr() {
    // Fires when the window moves to a screen with a different DPR, or on browser zoom.
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    mq.addEventListener(
      'change',
      () => {
        this.resize();
        this.watchDpr();
      },
      { once: true },
    );
  }

  present(): void {
    this.ctx.putImageData(this.image, 0, 0);
  }

  /** Client (CSS px) coordinates → art pixel coordinates (fractional). */
  toArt(clientX: number, clientY: number): { x: number; y: number } {
    return { x: clientX / this.cssPx, y: clientY / this.cssPx };
  }

  /** Art pixel coordinates → client CSS px. */
  toClient(x: number, y: number): { x: number; y: number } {
    return { x: x * this.cssPx, y: y * this.cssPx };
  }
}

/** Plot a pixel if it's on screen. */
export function plot(buf: Uint32Array, w: number, h: number, x: number, y: number, color: number): void {
  if (x >= 0 && y >= 0 && x < w && y < h) buf[y * w + x] = color;
}
