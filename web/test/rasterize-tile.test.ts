import { PbfWriter } from 'pbf';
import { describe, expect, it } from 'vitest';
import {
  clipLineSegment,
  drawRoadSegment,
  drawThickLine,
  fillPolyRings,
  MAT,
  packTexel,
  rasterizeVectorTile,
} from '../src/planet/rasterize-tile';
import { TILE_SIZE } from '../src/planet/tile-math';

const zigzag = (n: number) => (n << 1) ^ (n >> 31);
const cmdInt = (id: number, count: number) => (id & 7) | (count << 3);

function encodeRings(rings: [number, number][][]): number[] {
  const out: number[] = [];
  let cx = 0;
  let cy = 0;
  for (const pts of rings) {
    out.push(cmdInt(1, 1));
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      if (i === 1) out.push(cmdInt(2, pts.length - 1));
      out.push(zigzag(x - cx), zigzag(y - cy));
      cx = x;
      cy = y;
    }
    out.push(cmdInt(7, 1));
  }
  return out;
}

function encodeLine(pts: [number, number][]): number[] {
  const out: number[] = [cmdInt(1, 1)];
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i]!;
    if (i === 1) out.push(cmdInt(2, pts.length - 1));
    out.push(zigzag(x - cx), zigzag(y - cy));
    cx = x;
    cy = y;
  }
  return out;
}

function encodePoint(x: number, y: number): number[] {
  return [cmdInt(1, 1), zigzag(x), zigzag(y)];
}

interface MockFeature {
  type: 1 | 2 | 3;
  props: Record<string, string | number | boolean>;
  geom: number[];
}

function buildMvt(layers: { name: string; features: MockFeature[]; extent?: number }[]): Uint8Array {
  const pbf = new PbfWriter();
  for (const layer of layers) {
    pbf.writeMessage(
      3,
      (l, lpbf) => {
        const keys: string[] = [];
        const vals: (string | number | boolean)[] = [];
        const keyIdx = (k: string) => {
          const i = keys.indexOf(k);
          if (i >= 0) return i;
          keys.push(k);
          return keys.length - 1;
        };
        const valIdx = (v: string | number | boolean) => {
          const i = vals.indexOf(v);
          if (i >= 0) return i;
          vals.push(v);
          return vals.length - 1;
        };

        lpbf.writeVarintField(15, 2);
        lpbf.writeStringField(1, layer.name);
        lpbf.writeVarintField(5, layer.extent ?? 4096);

        for (const f of layer.features) {
          const tags: number[] = [];
          for (const [k, v] of Object.entries(f.props)) {
            tags.push(keyIdx(k), valIdx(v));
          }
          lpbf.writeMessage(
            2,
            (feat, fpbf) => {
              fpbf.writePackedVarint(2, feat.tags);
              fpbf.writeVarintField(3, feat.type);
              fpbf.writePackedVarint(4, feat.geom);
            },
            { tags, ...f },
          );
        }
        for (const k of keys) lpbf.writeStringField(3, k);
        for (const v of vals) {
          lpbf.writeMessage(
            4,
            (val, vpbf) => {
              if (typeof val === 'string') vpbf.writeStringField(1, val);
              else if (typeof val === 'number') vpbf.writeVarintField(5, val);
              else vpbf.writeBooleanField(7, val);
            },
            v,
          );
        }
      },
      layer,
    );
  }
  return pbf.finish();
}

describe('rasterize-tile primitives', () => {
  it('fills polygon outer ring while preserving interior holes', () => {
    const buf = new Uint8Array(64 * 64);
    const outer = [
      { x: 10, y: 10 },
      { x: 50, y: 10 },
      { x: 50, y: 50 },
      { x: 10, y: 50 },
    ];
    const hole = [
      { x: 20, y: 20 },
      { x: 20, y: 40 },
      { x: 40, y: 40 },
      { x: 40, y: 20 },
    ];
    const painted = fillPolyRings(buf, 64, [outer, hole], 1, 7);
    expect(painted).toBe(40 * 40 - 20 * 20);
    expect(buf[15 * 64 + 15]).toBe(7); // inside outer, outside hole
    expect(buf[30 * 64 + 30]).toBe(0); // inside hole
    expect(buf[5 * 64 + 5]).toBe(0); // outside outer
  });

  it('clips polygons extending outside tile boundaries without wrapping', () => {
    const buf = new Uint8Array(32 * 32);
    const poly = [
      { x: -20, y: -10 },
      { x: 16, y: -10 },
      { x: 16, y: 50 },
      { x: -20, y: 50 },
    ];
    fillPolyRings(buf, 32, [poly], 1, 5);
    expect(buf[0]).toBe(5);
    expect(buf[10 * 32 + 15]).toBe(5);
    expect(buf[10 * 32 + 16]).toBe(0);
    expect(buf[10 * 32 + 31]).toBe(0);
  });

  it('clips line segments accurately and draws thick lines without OOB writes', () => {
    expect(clipLineSegment(-50, -50, -10, -10, 0, 0, 255, 255)).toBeNull();
    const c = clipLineSegment(-100, -100, 355, 355, 0, 0, 255, 255)!;
    expect(c).toEqual([0, 0, 255, 255]);

    const buf = new Uint8Array(32 * 32);
    drawThickLine(buf, 32, -1000, -1000, 1031, 1031, 3, 9);
    expect(buf[0]).toBe(9);
    expect(buf[16 * 32 + 16]).toBe(9);
    expect(buf[16 * 32 + 17]).toBe(9);
    expect(buf[16 * 32 + 20]).toBe(0);
  });

  it('collapses parallel dual carriageways into one line while preserving intersections', () => {
    const mat = new Uint8Array(32 * 32);
    const cls = new Uint8Array(32 * 32);
    const feat = new Int32Array(32 * 32);
    drawRoadSegment(mat, cls, feat, 32, 2, 10, 28, 10, 1, MAT.roadPrimary, 2, 1);
    drawRoadSegment(mat, cls, feat, 32, 2, 11, 28, 11, 1, MAT.roadPrimary, 2, 2);
    // Parallel second line at y=11 is suppressed.
    expect(mat[10 * 32 + 15]).toBe(MAT.roadPrimary);
    expect(mat[11 * 32 + 15]).toBe(0);

    // Crossing vertical road connects right through y=10..11.
    drawRoadSegment(mat, cls, feat, 32, 15, 2, 15, 28, 1, MAT.roadPrimary, 2, 3);
    expect(mat[5 * 32 + 15]).toBe(MAT.roadPrimary);
    expect(mat[15 * 32 + 15]).toBe(MAT.roadPrimary);
  });
});

describe('rasterizeVectorTile', () => {
  it('draws water over minor roads, bridges over water, separated z15 houses, and town-only labels', () => {
    const mvt = buildMvt([
      {
        name: 'earth',
        features: [
          {
            type: 3,
            props: { kind: 'earth' },
            geom: encodeRings([
              [
                [0, 0],
                [4096, 0],
                [4096, 4096],
                [0, 4096],
              ],
            ]),
          },
        ],
      },
      {
        name: 'landuse',
        features: [
          {
            type: 3,
            props: { kind: 'forest' },
            geom: encodeRings([
              [
                [0, 0],
                [2048, 0],
                [2048, 2048],
                [0, 2048],
              ],
              [
                [512, 512],
                [512, 1536],
                [1536, 1536],
                [1536, 512],
              ],
            ]),
          },
        ],
      },
      {
        name: 'water',
        features: [
          {
            type: 2,
            props: { kind: 'river' },
            geom: encodeLine([
              [2048, 0],
              [2048, 4096],
            ]),
          },
        ],
      },
      {
        name: 'roads',
        features: [
          {
            type: 2,
            props: { kind: 'minor_road', kind_detail: 'residential', is_bridge: false },
            // Crosses river at y=1536 (texel 96) without a bridge -> river stays continuous!
            geom: encodeLine([
              [1024, 1536],
              [3072, 1536],
            ]),
          },
          {
            type: 2,
            props: { kind: 'major_road', kind_detail: 'primary', is_bridge: true },
            // Real bridge crosses river at y=2048 (texel 128)
            geom: encodeLine([
              [1024, 2048],
              [3072, 2048],
            ]),
          },
        ],
      },
      {
        name: 'buildings',
        features: [
          {
            type: 3,
            props: { kind: 'building' },
            geom: encodeRings([
              [
                [3072, 3072],
                [3328, 3072],
                [3328, 3328],
                [3072, 3328],
              ],
            ]),
          },
          {
            type: 3,
            props: { kind: 'building' },
            // Touching neighbour house starting at x=3328 (texel 208) -> separated by 1 ground pixel!
            geom: encodeRings([
              [
                [3328, 3072],
                [3584, 3072],
                [3584, 3328],
                [3328, 3328],
              ],
            ]),
          },
        ],
      },
      {
        name: 'places',
        features: [
          {
            type: 1,
            props: { kind: 'locality', kind_detail: 'city', name: 'Avignon', population: 90597, min_zoom: 6 },
            geom: encodePoint(2048, 2048),
          },
          {
            type: 1,
            props: { kind: 'neighbourhood', kind_detail: 'quarter', name: 'Quartier Test', population: 100 },
            geom: encodePoint(1000, 1000),
          },
        ],
      },
    ]);

    const { data, places } = rasterizeVectorTile(mvt, 15, 16821, 11920, null);
    expect(data).toHaveLength(TILE_SIZE * TILE_SIZE);
    // Forest vs hole clearing
    expect(data[16 * TILE_SIZE + 16]).toBe(packTexel(MAT.forest));
    expect(data[64 * TILE_SIZE + 64]).toBe(packTexel(MAT.grass));
    // River stays continuous over non-bridge residential road at (128, 96)
    expect(data[96 * TILE_SIZE + 128]).toBe(packTexel(MAT.lake));
    expect(data[96 * TILE_SIZE + 100]).toBe(packTexel(MAT.roadMinor));
    // Bridge deck clearly over the river at (128, 128)
    expect(data[128 * TILE_SIZE + 128]).toBe(packTexel(MAT.bridgeDeck));
    // Two touching houses at x=192..207 and x=208..223 have a 1px ground/shadow gap at x=208
    expect([MAT.buildingRoofA, MAT.buildingRoofB, MAT.buildingRoofC]).toContain(data[196 * TILE_SIZE + 200]! & 31);
    expect(data[192 * TILE_SIZE + 208]! & 31).toBe(MAT.grass);
    expect(data[196 * TILE_SIZE + 208]! & 31).toBe(MAT.buildingShadow);
    expect([MAT.buildingRoofA, MAT.buildingRoofB, MAT.buildingRoofC]).toContain(data[196 * TILE_SIZE + 214]! & 31);
    // Town/village places only (neighbourhood filtered out)
    expect(places.map((p) => p.name)).toEqual(['Avignon']);
  });

  it('enforces road density budget <= 6% up to z13 by dropping lower-priority classes', () => {
    const roadFeatures: MockFeature[] = [];
    roadFeatures.push({
      type: 2,
      props: { kind: 'highway', kind_detail: 'motorway' },
      geom: encodeLine([
        [0, 2048],
        [4096, 2048],
      ]),
    });
    // Dense grid of primary roads (> 6% of tile)
    for (let y = 128; y < 4096; y += 160) {
      roadFeatures.push({
        type: 2,
        props: { kind: 'major_road', kind_detail: 'primary' },
        geom: encodeLine([
          [0, y],
          [4096, y],
        ]),
      });
    }
    const mvt = buildMvt([
      {
        name: 'earth',
        features: [
          {
            type: 3,
            props: { kind: 'earth' },
            geom: encodeRings([
              [
                [0, 0],
                [4096, 0],
                [4096, 4096],
                [0, 4096],
              ],
            ]),
          },
        ],
      },
      { name: 'roads', features: roadFeatures },
    ]);

    const res = rasterizeVectorTile(mvt, 11, 1051, 745, null);
    expect(res.roadTexels / res.landTexels).toBeLessThanOrEqual(0.06);
    expect(res.maxRoadTier).toBe(0);
  });

  it('keeps thin z8 river polygons continuous and draws z11 canals 1px wide', () => {
    const mvt8 = buildMvt([
      {
        name: 'earth',
        features: [
          {
            type: 3,
            props: { kind: 'earth' },
            geom: encodeRings([
              [
                [0, 0],
                [4096, 0],
                [4096, 4096],
                [0, 4096],
              ],
            ]),
          },
        ],
      },
      {
        name: 'water',
        features: [
          {
            type: 3,
            props: { kind: 'water', kind_detail: 'river' },
            // Diagonal ribbon only ~0.3 texels wide (6 tile units wide in 4096 extent).
            geom: encodeRings([
              [
                [512, 512],
                [3584, 3584],
                [3590, 3584],
                [518, 512],
              ],
            ]),
          },
        ],
      },
    ]);
    const res8 = rasterizeVectorTile(mvt8, 8, 131, 93, null);
    let waterPx = 0;
    let isolated = 0;
    for (let y = 32; y < 224; y++) {
      for (let x = 32; x < 224; x++) {
        if ((res8.data[y * TILE_SIZE + x]! & 31) !== MAT.lake) continue;
        waterPx++;
        let neighbors = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if ((dx || dy) && (res8.data[(y + dy) * TILE_SIZE + (x + dx)]! & 31) === MAT.lake) neighbors++;
          }
        }
        if (neighbors === 0) isolated++;
      }
    }
    expect(waterPx).toBeGreaterThan(180);
    expect(isolated).toBe(0);

    const mvt11 = buildMvt([
      {
        name: 'earth',
        features: [
          {
            type: 3,
            props: { kind: 'earth' },
            geom: encodeRings([
              [
                [0, 0],
                [4096, 0],
                [4096, 4096],
                [0, 4096],
              ],
            ]),
          },
        ],
      },
      {
        name: 'water',
        features: [
          {
            type: 2,
            props: { kind: 'canal' },
            geom: encodeLine([
              [0, 2048],
              [4096, 2048],
            ]),
          },
        ],
      },
    ]);
    const res11 = rasterizeVectorTile(mvt11, 11, 1051, 745, null);
    expect(res11.data[128 * TILE_SIZE + 128]! & 31).toBe(MAT.lake);
    expect(res11.data[129 * TILE_SIZE + 128]! & 31).toBe(MAT.grass);
  });

  it('draws country borders on land, but not at sea and not for regions', () => {
    const line = (kind: string, y: number) => ({ type: 2 as const, props: { kind }, geom: encodeLine([[0, y], [4096, y]]) });
    const mvt = buildMvt([
      { name: 'earth', features: [{ type: 3, props: { kind: 'earth' }, geom: encodeRings([[[0, 0], [2048, 0], [2048, 4096], [0, 4096]]]) }] },
      { name: 'boundaries', features: [line('country', 1024), line('region', 3072)] },
    ]);
    const { data } = rasterizeVectorTile(mvt, 8, 131, 93, null);
    const mat = (x: number, y: number) => data[y * TILE_SIZE + x]! & 31;
    expect(mat(50, 64)).toBe(MAT.border);
    expect(mat(200, 64)).toBe(MAT.deep);
    expect(mat(50, 192)).toBe(MAT.grass);
  });
});
