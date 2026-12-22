/**
 * Extract international land borders from Natural Earth 1:50m (world-atlas)
 * into the compact vector file earth-borders.bin (~23 KB).
 * Usage: npm run borders -w web
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mesh } from 'topojson-client';
import { encodeBorders } from '../src/planet/earth-format';

const require = createRequire(import.meta.url);
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/planet');

function simplifyDp(pts: [number, number][], eps: number): [number, number][] {
  if (pts.length <= 2) return pts;
  let maxD = 0;
  let idx = 0;
  const [x1, y1] = pts[0]!;
  const [x2, y2] = pts[pts.length - 1]!;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i]!;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
    const d = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD > eps) {
    const left = simplifyDp(pts.slice(0, idx + 1), eps);
    const right = simplifyDp(pts.slice(idx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0]!, pts[pts.length - 1]!];
}

function splitAntimeridian(pts: [number, number][]): [number, number][][] {
  const out: [number, number][][] = [];
  let cur: [number, number][] = [];
  for (const pt of pts) {
    const prev = cur[cur.length - 1];
    if (prev && Math.abs(pt[0] - prev[0]) > 180) {
      if (cur.length >= 2) out.push(cur);
      cur = [pt];
    } else {
      cur.push(pt);
    }
  }
  if (cur.length >= 2) out.push(cur);
  return out;
}

export function generateBorders(): Uint8Array {
  const countryTopo = JSON.parse(readFileSync(require.resolve('world-atlas/countries-50m.json'), 'utf8'));
  const borderMesh = mesh(countryTopo, countryTopo.objects.countries, (a, b) => a !== b);
  const lines: [number, number][][] = [];
  for (const rawLine of borderMesh.coordinates) {
    for (const seg of splitAntimeridian(rawLine as [number, number][])) {
      const simplified = simplifyDp(seg, 0.04);
      if (simplified.length >= 2) lines.push(simplified);
    }
  }
  const bin = encodeBorders(lines);
  writeFileSync(path.join(outDir, 'earth-borders.bin'), bin);
  return bin;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const bin = generateBorders();
  console.log(`borders ${(bin.length / 1024).toFixed(1)}KB`);
}
