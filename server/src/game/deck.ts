import type { DB } from '../db.js';
import type { MediaRow } from '../media/types.js';
import { parseTakenYear } from './scoring.js';
import type { GameMode } from './types.js';

export const DEFAULT_MAX_VIDEO_DURATION_S = 120;

export interface DeckOptions {
  mode: GameMode;
  count: number;
  includeVideos: boolean;
  excludeIds?: ReadonlySet<string>;
  maxHome?: number;
  maxVideoDuration?: number;
  rng?: () => number;
}

export interface ReplacementOptions {
  mode: GameMode;
  includeVideos: boolean;
  excludeIds: ReadonlySet<string>;
  allowHome: boolean;
  maxVideoDuration?: number;
  rng?: () => number;
}

/** What the game may draw at all, before mode and video filters. */
export const ELIGIBLE_SQL = `
  status = 'ready'
  AND game_eligible = 1
  AND taken_at IS NOT NULL
  AND (
    (source_kind = 'nas' AND display_path IS NOT NULL)
    OR (source_kind = 'upload' AND kind = 'photo')
  )
`;

function queryEligibleRows(
  db: DB,
  mode: GameMode,
  includeVideos: boolean,
  maxVideoDuration: number,
): MediaRow[] {
  const geoClause = mode === 'geo_time' ? 'AND lat IS NOT NULL AND lon IS NOT NULL' : '';
  const kindClause = includeVideos
    ? "AND (kind = 'photo' OR (kind = 'video' AND (duration IS NULL OR duration <= ?)))"
    : "AND kind = 'photo'";

  const sql = `
    SELECT * FROM media
    WHERE ${ELIGIBLE_SQL}
      ${geoClause}
      ${kindClause}
  `;

  const rows = (includeVideos ? db.prepare(sql).all(maxVideoDuration) : db.prepare(sql).all()) as MediaRow[];
  return rows.filter((row) => parseTakenYear(row.taken_at) !== null);
}

interface EventBucket {
  key: string;
  items: MediaRow[];
}

function groupByEvent(rows: MediaRow[]): EventBucket[] {
  const map = new Map<string, MediaRow[]>();
  for (const row of rows) {
    const key = row.event_key && row.event_key.trim() ? row.event_key : `item:${row.id}`;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(row);
  }
  return [...map.entries()].map(([key, items]) => ({ key, items }));
}

function pickWeightedIndex<T>(items: readonly T[], weightOf: (item: T) => number, rng: () => number): number {
  let total = 0;
  const weights = items.map((item) => {
    const w = Math.max(0, weightOf(item));
    total += w;
    return w;
  });
  if (total <= 0) return Math.floor(rng() * items.length);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]!;
    if (r < 0) return i;
  }
  return weights.length - 1;
}

function drawFromBuckets(
  buckets: EventBucket[],
  targetCount: number,
  maxHome: number,
  rng: () => number,
): MediaRow[] {
  const picked: MediaRow[] = [];
  let homePicked = 0;

  const canPickRow = (row: MediaRow, enforceHomeCap: boolean): boolean =>
    !enforceHomeCap || row.is_home === 0 || homePicked < maxHome;

  const pickPass = (distinctBucketsOnly: boolean, enforceHomeCap: boolean) => {
    const pool = distinctBucketsOnly
      ? buckets.map((b) => ({ key: b.key, items: b.items }))
      : buckets;

    while (picked.length < targetCount) {
      const eligibleBuckets = pool.filter((b) => b.items.some((r) => canPickRow(r, enforceHomeCap)));
      if (eligibleBuckets.length === 0) break;

      const bucketIdx = pickWeightedIndex(
        eligibleBuckets,
        (b) => Math.sqrt(b.items.filter((r) => canPickRow(r, enforceHomeCap)).length),
        rng,
      );
      const chosenBucket = eligibleBuckets[bucketIdx]!;
      const candidates = chosenBucket.items.filter((r) => canPickRow(r, enforceHomeCap));
      const chosen = candidates[Math.floor(rng() * candidates.length)]!;

      picked.push(chosen);
      if (chosen.is_home === 1) homePicked++;

      // Remove chosen item from the underlying bucket so Pass 2 never repeats it.
      const realBucket = buckets.find((b) => b.key === chosenBucket.key)!;
      const idx = realBucket.items.indexOf(chosen);
      if (idx !== -1) realBucket.items.splice(idx, 1);

      if (distinctBucketsOnly) {
        const poolIdx = pool.indexOf(chosenBucket);
        if (poolIdx !== -1) pool.splice(poolIdx, 1);
      }
    }
  };

  // Pass 1: sample distinct event buckets first, respecting home cap.
  pickPass(true, true);
  // Pass 2: if fewer distinct events than rounds, sample remaining unused items from used buckets.
  if (picked.length < targetCount) pickPass(false, true);
  // Pass 3: only if non-home items are exhausted, allow remaining home items so the game still has rounds.
  if (picked.length < targetCount) pickPass(false, false);

  return picked;
}

/**
 * Sample a weighted game deck:
 * - distinct `event_key` buckets sampled first with sqrt(bucket size) weighting
 * - `is_home = 1` capped to max 1 per 5 rounds in `geo_time` mode (unlimited in `time_only`)
 * - excludes `excludeIds` to prevent repeats within a room session
 */
export function drawDeck(db: DB, opts: DeckOptions): MediaRow[] {
  const rng = opts.rng ?? Math.random;
  const maxVideoDuration = opts.maxVideoDuration ?? DEFAULT_MAX_VIDEO_DURATION_S;
  const allEligible = queryEligibleRows(db, opts.mode, opts.includeVideos, maxVideoDuration);
  const exclude = opts.excludeIds ?? new Set<string>();
  const pool = allEligible.filter((r) => !exclude.has(r.id));
  if (pool.length === 0 || opts.count <= 0) return [];

  const maxHome =
    opts.maxHome ?? (opts.mode === 'geo_time' ? Math.max(1, Math.floor(opts.count / 5)) : opts.count);
  const buckets = groupByEvent(pool);
  return drawFromBuckets(buckets, Math.min(opts.count, pool.length), maxHome, rng);
}

/** Draw one replacement item when the host skips a bad photo. */
export function drawReplacement(db: DB, opts: ReplacementOptions): MediaRow | null {
  const rng = opts.rng ?? Math.random;
  const maxVideoDuration = opts.maxVideoDuration ?? DEFAULT_MAX_VIDEO_DURATION_S;
  const candidates = queryEligibleRows(db, opts.mode, opts.includeVideos, maxVideoDuration).filter(
    (r) => !opts.excludeIds.has(r.id),
  );
  if (candidates.length === 0) return null;

  const preferred = opts.allowHome ? candidates : candidates.filter((r) => r.is_home === 0);
  const pool = preferred.length > 0 ? preferred : candidates;
  const buckets = groupByEvent(pool);
  const bucketIdx = pickWeightedIndex(buckets, (b) => Math.sqrt(b.items.length), rng);
  const bucket = buckets[bucketIdx]!;
  return bucket.items[Math.floor(rng() * bucket.items.length)]!;
}
