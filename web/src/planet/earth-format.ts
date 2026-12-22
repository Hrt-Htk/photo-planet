/** Shared between the map generator (web/scripts/make-earth.ts) and the renderer. */

export const BIOME = {
  deep: 0,
  shallow: 1,
  beach: 2,
  grass: 3,
  forest: 4,
  desert: 5,
  rock: 6,
  ice: 7,
  lake: 8,
} as const;

/**
 * Tiny run-length format: "PPE1", u16 width, u16 height (LE), then
 * (value u8, runLength-1 u8) pairs, row-major.
 */
export function encodeRle(data: Uint8Array, width: number, height: number): Uint8Array {
  const out: number[] = [0x50, 0x50, 0x45, 0x31, width & 255, width >> 8, height & 255, height >> 8];
  let i = 0;
  while (i < data.length) {
    const v = data[i]!;
    let run = 1;
    while (run < 256 && i + run < data.length && data[i + run] === v) run++;
    out.push(v, run - 1);
    i += run;
  }
  return new Uint8Array(out);
}

export function decodeRle(bytes: Uint8Array): { width: number; height: number; data: Uint8Array } {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x50 || bytes[2] !== 0x45 || bytes[3] !== 0x31) throw new Error('bad map');
  const width = bytes[4]! | (bytes[5]! << 8);
  const height = bytes[6]! | (bytes[7]! << 8);
  const data = new Uint8Array(width * height);
  let o = 0;
  for (let i = 8; i + 1 < bytes.length; i += 2) {
    const v = bytes[i]!;
    const end = o + bytes[i + 1]! + 1;
    data.fill(v, o, end);
    o = end;
  }
  return { width, height, data };
}

/**
 * Compact vector border format: "PPB1", u16 lineCount (LE), then for each
 * polyline: u16 pointCount (LE) followed by (i16 lon*100, i16 lat*100) pairs.
 */
export function encodeBorders(lines: readonly (readonly [number, number][])[]): Uint8Array {
  let totalPts = 0;
  for (const line of lines) totalPts += line.length;
  const buf = new ArrayBuffer(6 + lines.length * 2 + totalPts * 4);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);
  out[0] = 0x50;
  out[1] = 0x50;
  out[2] = 0x42;
  out[3] = 0x31;
  view.setUint16(4, lines.length, true);
  let off = 6;
  for (const line of lines) {
    view.setUint16(off, line.length, true);
    off += 2;
    for (const [lon, lat] of line) {
      view.setInt16(off, Math.round(lon * 100), true);
      view.setInt16(off + 2, Math.round(lat * 100), true);
      off += 4;
    }
  }
  return out;
}

export function decodeBorders(bytes: Uint8Array): [number, number][][] {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x50 || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    throw new Error('bad borders');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4, true);
  const lines: [number, number][][] = [];
  let off = 6;
  for (let i = 0; i < count; i++) {
    const n = view.getUint16(off, true);
    off += 2;
    const pts: [number, number][] = [];
    for (let j = 0; j < n; j++) {
      const lon = view.getInt16(off, true) / 100;
      const lat = view.getInt16(off + 2, true) / 100;
      pts.push([lon, lat]);
      off += 4;
    }
    lines.push(pts);
  }
  return lines;
}
