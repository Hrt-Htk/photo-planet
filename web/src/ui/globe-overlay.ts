import { CITIES } from '../planet/cities';
import { clamp, DEG, project, toVec, type View } from '../planet/geo';

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface OverlayPlayerPin {
  name: string;
  color: string;
  lat: number;
  lon: number;
}

export interface OverlayTargetPin {
  label: string;
  lat: number;
  lon: number;
}

export interface OverlayState {
  showCities: boolean;
  isPhone: boolean;
  guessPin: OverlayPlayerPin | null;
  revealTarget: OverlayTargetPin | null;
  revealGuesses: OverlayPlayerPin[];
  drawArcs: boolean;
  hideCitiesReason?: boolean;
  bottomInset?: number;
  topInset?: number;
  rightPanelWidth?: number;
}

const PIN_SPRITE = ['.ooo.', 'oPPPo', 'oPLPo', 'oPPPo', '.oPo.', '..o..'] as const;
const TARGET_SPRITE = ['..ooo..', '.oLLLo.', 'oLWWWL.', 'oLWWWL.', '.oLLLo.', '..oLo..', '...o...'] as const;

function pinSvg(color: string, isTarget: boolean, px = 4): SVGSVGElement {
  const sprite = isTarget ? TARGET_SPRITE : PIN_SPRITE;
  const w = sprite[0]!.length;
  const h = sprite.length;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(w * px));
  svg.setAttribute('height', String(h * px));
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  for (let y = 0; y < h; y++) {
    const row = sprite[y]!;
    for (let x = 0; x < w; x++) {
      const ch = row[x];
      if (ch === '.') continue;
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', '1');
      rect.setAttribute('height', '1');
      rect.setAttribute('fill', ch === 'o' ? '#0d0b1e' : ch === 'W' ? '#eef0ff' : ch === 'L' ? '#ffd69a' : color);
      svg.append(rect);
    }
  }
  return svg;
}

function overlaps(a: Box, b: Box): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

/**
 * Renders projected SVG geodesic arcs, DOM guess/target pins, and
 * non-overlapping city labels over the planet canvas.
 */
export class GlobeOverlay {
  readonly arcSvg: SVGSVGElement;
  readonly layer: HTMLElement;
  private readonly pinLayer: HTMLElement;
  private readonly cityPool: HTMLSpanElement[];

  constructor(parent: HTMLElement) {
    this.arcSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.arcSvg.id = 'arc-svg';
    this.arcSvg.setAttribute('aria-hidden', 'true');

    this.layer = document.createElement('div');
    this.layer.id = 'globe-overlay';
    this.layer.setAttribute('aria-hidden', 'true');

    this.pinLayer = document.createElement('div');
    this.pinLayer.className = 'pin-layer-dom';
    this.layer.append(this.pinLayer);

    this.cityPool = Array.from({ length: 10 }, () => {
      const el = document.createElement('span');
      el.className = 'city-label';
      el.hidden = true;
      this.layer.append(el);
      return el;
    });

    parent.append(this.arcSvg, this.layer);
  }

  render(view: View, cssPx: number, state: OverlayState): void {
    this.pinLayer.replaceChildren();
    this.arcSvg.replaceChildren();

    const occupied: Box[] = [];
    const reservePin = (cx: number, cy: number, w: number, h: number) => {
      occupied.push({ x1: cx - w / 2, y1: cy - h, x2: cx + w / 2, y2: cy + 4 });
    };

    const addPlayerPin = (p: OverlayPlayerPin) => {
      const pt = project(view, p.lat, p.lon);
      if (pt.z <= 0.05) return;
      const sx = pt.x * cssPx;
      const sy = pt.y * cssPx;
      const el = document.createElement('div');
      el.className = 'map-pin player-pin';
      el.style.left = `${sx}px`;
      el.style.top = `${sy}px`;
      el.style.color = p.color;
      const tag = document.createElement('span');
      tag.className = 'pin-tag';
      tag.textContent = p.name;
      el.append(pinSvg(p.color, false, 4), tag);

      // the tag sits above the pin; below it when something is already there
      const tagBox: Box = { x1: sx - 36, y1: sy - 44, x2: sx + 36, y2: sy - 24 };
      if (occupied.some((b) => overlaps(tagBox, b))) {
        el.classList.add('tag-low');
        reservePin(sx, sy + 14, 76, 38);
      } else {
        reservePin(sx, sy, 76, 42);
      }
      this.pinLayer.append(el);
    };

    if (state.guessPin) {
      addPlayerPin(state.guessPin);
    }

    // reserved first, so a spot-on guess puts its name below instead of under the answer
    if (state.revealTarget) {
      const tp = project(view, state.revealTarget.lat, state.revealTarget.lon);
      if (tp.z > 0.05) reservePin(tp.x * cssPx, tp.y * cssPx - 16, 92, 66);
    }

    if (state.revealTarget) {
      const target = state.revealTarget;
      if (state.drawArcs) {
        const [tX, tY, tZ] = toVec(target.lat, target.lon);
        for (const g of state.revealGuesses) {
          const [gX, gY, gZ] = toVec(g.lat, g.lon);
          const dot = clamp(tX * gX + tY * gY + tZ * gZ, -1, 1);
          const omega = Math.acos(dot);
          const steps = 32;
          const segs: string[] = [];
          let cur: string[] = [];
          for (let i = 0; i <= steps; i++) {
            const frac = i / steps;
            let px: number;
            let py: number;
            let pz: number;
            if (omega < 0.001) {
              px = tX;
              py = tY;
              pz = tZ;
            } else {
              const s0 = Math.sin((1 - frac) * omega) / Math.sin(omega);
              const s1 = Math.sin(frac * omega) / Math.sin(omega);
              px = s0 * gX + s1 * tX;
              py = s0 * gY + s1 * tY;
              pz = s0 * gZ + s1 * tZ;
            }
            const lat = Math.asin(clamp(py, -1, 1)) / DEG;
            const lon = Math.atan2(px, pz) / DEG;
            const pt = project(view, lat, lon);
            if (pt.z > 0.04) {
              cur.push(`${(pt.x * cssPx).toFixed(1)},${(pt.y * cssPx).toFixed(1)}`);
            } else if (cur.length > 0) {
              if (cur.length >= 2) segs.push('M' + cur.join(' L'));
              cur = [];
            }
          }
          if (cur.length >= 2) segs.push('M' + cur.join(' L'));
          if (segs.length > 0) {
            const d = segs.join(' ');
            const bg = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            bg.setAttribute('d', d);
            bg.setAttribute('fill', 'none');
            bg.setAttribute('stroke', '#0d0b1e');
            bg.setAttribute('stroke-width', '5');
            bg.setAttribute('stroke-dasharray', '6 6');
            const fg = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            fg.setAttribute('d', d);
            fg.setAttribute('fill', 'none');
            fg.setAttribute('stroke', g.color);
            fg.setAttribute('stroke-width', '3');
            fg.setAttribute('stroke-dasharray', '6 6');
            this.arcSvg.append(bg, fg);
          }
          addPlayerPin(g);
        }
      }

      const tp = project(view, target.lat, target.lon);
      if (tp.z > 0.05) {
        const sx = tp.x * cssPx;
        const sy = tp.y * cssPx;
        const el = document.createElement('div');
        el.className = 'map-pin target-pin';
        el.style.left = `${sx}px`;
        el.style.top = `${sy}px`;
        el.style.color = '#ffd69a';
        const tag = document.createElement('span');
        tag.className = 'pin-tag';
        tag.textContent = target.label;
        el.append(pinSvg('#ffd69a', true, 4), tag);
        this.pinLayer.append(el);
      }
    }

    if (!state.showCities || state.hideCitiesReason) {
      for (const el of this.cityPool) el.hidden = true;
      return;
    }

    const viewW = this.layer.clientWidth || window.innerWidth;
    const viewH = this.layer.clientHeight || window.innerHeight;
    const tierLimit = view.r >= 250 ? 3 : view.r >= 130 ? 2 : 1;
    const maxLabels = state.isPhone ? 5 : 9;

    const leftBound = state.isPhone ? 34 : 52;
    const rightBound = viewW - (state.isPhone ? 34 : 52) - (state.rightPanelWidth ? state.rightPanelWidth + 24 : 0);
    const topBound = state.topInset ?? (state.isPhone ? 56 : 62);
    const bottomBound = viewH - (state.bottomInset ?? 28);

    for (const selector of ['.zoom-hud', '.corner-thumb']) {
      const node = document.querySelector(selector);
      if (node && !(node as HTMLElement).hidden) {
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          occupied.push({
            x1: rect.left - 6,
            y1: rect.top - 6,
            x2: rect.right + 6,
            y2: rect.bottom + 6,
          });
        }
      }
    }

    const centerX = view.cx * cssPx;
    const centerY = view.cy * cssPx;

    const candidates = CITIES.filter((c) => c.tier <= tierLimit)
      .map((c) => {
        const p = project(view, c.lat, c.lon);
        const sx = p.x * cssPx;
        const sy = p.y * cssPx;
        const distPenalty = tierLimit === 3 ? Math.hypot(sx - centerX, sy - centerY) * 0.08 : 0;
        const rank = c.prio - (tierLimit < 3 ? c.tier * 10 : 0) - distPenalty;
        return { city: c, p, sx, sy, rank };
      })
      .sort((a, b) => b.rank - a.rank);

    let count = 0;
    for (const cand of candidates) {
      if (count >= maxLabels || count >= this.cityPool.length) break;
      const { city, p, sx, sy } = cand;
      if (p.z < 0.25 || sx < leftBound || sx > rightBound || sy < topBound || sy > bottomBound) continue;
      const bw = city.name.length * (state.isPhone ? 6.8 : 7.5) + 14;
      const bh = state.isPhone ? 20 : 22;
      const box: Box = {
        x1: sx - bw / 2 - 4,
        y1: sy - bh / 2 - 4,
        x2: sx + bw / 2 + 4,
        y2: sy + bh / 2 + 4,
      };
      if (occupied.some((b) => overlaps(box, b))) continue;
      occupied.push(box);
      const el = this.cityPool[count++]!;
      el.hidden = false;
      el.className = `city-label tier${city.tier}`;
      el.style.left = `${sx}px`;
      el.style.top = `${sy}px`;
      el.textContent = city.name;
    }

    for (let i = count; i < this.cityPool.length; i++) {
      this.cityPool[i]!.hidden = true;
    }
  }
}
