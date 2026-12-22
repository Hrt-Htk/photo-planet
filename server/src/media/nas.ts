import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import exifr from 'exifr';
import sharp from 'sharp';
import type { DB } from '../db.js';
import { run } from '../exec.js';
import { normalizeName, type PlaceMatch, Places } from '../geo/places.js';
import { resolveMediaRootPath, type Storage } from '../storage.js';
import { THUMB_SIZE } from './derive.js';
import { findExifBlock } from './exif-blocks.js';
import { heifToJpeg } from './heif.js';
import { ffprobe, metadataFromProbe, parseExifDate, validLatLon, videoMetadata, type Metadata } from './metadata.js';
import { MediaRepo } from './repo.js';
import type { Kind, LocationSource } from './types.js';

export const DISPLAY_PHOTO_SIZE = 1600;
const PHOTO_CONCURRENCY = 4;
const VIDEO_CONCURRENCY = 2;

export interface ManifestRow {
  old_path: string;
  new_path: string;
  date_taken: string;
  date_source: string;
  kind: string;
  size: number;
  flag: string;
}

export interface EventPlaceEntry {
  eventKey: string;
  eventName: string;
  years: number[];
  count: number;
  lat: number | null;
  lon: number | null;
  city: string | null;
  country: string | null;
  region?: string | null;
  isHome: boolean;
  gameEligible: boolean;
  matchStatus: 'matched' | 'ambiguous' | 'unmatched';
  needsReview: boolean;
  candidates?: PlaceMatch[];
}

export interface EventPlacesFile {
  generatedAt: string;
  summary: {
    totalEvents: number;
    matched: number;
    ambiguous: number;
    unmatched: number;
    needsReview: number;
    totalFiles: number;
  };
  events: EventPlaceEntry[];
}

// ---------------------------------------------------------------- CSV parsing

export function parseCsv(text: string): Record<string, string>[] {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  if (rows.length === 0) return [];

  const header = rows[0]!.map((h) => h.trim());
  const out: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const vals = rows[r]!;
    const obj: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) {
      obj[header[c]!] = vals[c] ?? '';
    }
    out.push(obj);
  }
  return out;
}

export function parseManifestCsv(text: string): ManifestRow[] {
  return parseCsv(text).map((r) => ({
    old_path: r.old_path ?? '',
    new_path: r.new_path ?? '',
    date_taken: r.date_taken ?? '',
    date_source: r.date_source ?? '',
    kind: r.kind ?? '',
    size: Number(r.size ?? 0),
    flag: r.flag ?? '',
  }));
}

export function findManifestCsv(mediaRoot: string, explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  const files = readdirSync(mediaRoot)
    .filter((f) => /^manifest-images-.*\.csv$/i.test(f))
    .sort();
  if (files.length === 0) {
    throw new Error(`aucun fichier manifest-images-*.csv trouvé dans ${mediaRoot}`);
  }
  return path.join(mediaRoot, files[files.length - 1]!);
}

// ---------------------------------------------------------------- path & event helpers

const TECH_DIR_RE = /^(dcim|\d{3}[a-z0-9_]+|jpg|jpeg|png|raw|mov|mp4|avi|video|videos|film|films|photos?|images?|originals?|selected?|best|export|edits?|part\d*|cd\d*|dvd\d*)$/i;

export function isUnsortedDateExcluded(newPath: string): boolean {
  const segs = newPath.replace(/\\/g, '/').split('/').map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === 'unsorted' && (segs[i + 1] === 'no-date' || segs[i + 1] === 'check-date')) {
      return true;
    }
  }
  return false;
}

const DVD_DIR = ['VIDEO', 'TS'].join('_');

export function isVideoTsOrSkippedExt(relPath: string, kind: string): boolean {
  if (kind !== 'photo' && kind !== 'video') return true;
  const norm = relPath.replace(/\\/g, '/');
  const ext = path.posix.extname(norm).toLowerCase();
  if (ext === '.vob' || ext === '.ifo' || ext === '.bup') return true;
  return norm.split('/').some((s) => s.toUpperCase() === DVD_DIR);
}

export function extractEventInfo(oldPath: string, newPath: string): { eventKey: string; eventName: string } {
  const segs = oldPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const dirs = segs.slice(0, -1);

  let eventKey: string;
  let rawLabel: string;

  if (dirs.length >= 3 && /^\d{4}$/.test(dirs[1]!)) {
    eventKey = `${dirs[1]}/${dirs[2]}`;
    rawLabel = dirs[2]!;
  } else if (dirs.length >= 2 && /^\d{4}$/.test(dirs[0]!)) {
    eventKey = `${dirs[0]}/${dirs[1]}`;
    rawLabel = dirs[1]!;
  } else if (dirs.length >= 2) {
    const trimmed = [...dirs];
    while (trimmed.length > 1 && TECH_DIR_RE.test(trimmed[trimmed.length - 1]!)) trimmed.pop();
    const meaningful = trimmed.length > 1 ? trimmed.slice(1) : trimmed;
    eventKey = meaningful.join('/');
    rawLabel = meaningful[meaningful.length - 1]!;
  } else if (dirs.length === 1) {
    eventKey = dirs[0]!;
    rawLabel = dirs[0]!;
  } else {
    const newDirs = newPath.replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1);
    eventKey = newDirs.slice(1, 3).join('/') || 'divers';
    rawLabel = newDirs[newDirs.length - 1] || 'Divers';
  }

  return { eventKey, eventName: cleanEventLabel(rawLabel) };
}

export function cleanEventLabel(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^\d{4}[-_.]\d{2}(?:[-_.]\d{2})?[\s_-]*/, '');
  s = s.replace(/^\d{4}[\s_-]+/, '');
  s = s.replace(/^\d{2}[-_.]\d{2}[\s_-]+/, '');
  s = s.replace(/_/g, ' ').replace(/\s*-\s*/g, ' - ').replace(/\s+/g, ' ').replace(/^[\s-]+|[\s-]+$/g, '');
  if (!s) s = raw.replace(/_/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Divers';
}

const STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'au', 'aux', 'en', 'et', 'ou', 'chez', 'pour', 'par',
  'sur', 'sous', 'avec', 'sans', 'dans', 'vers', 'entre', 'mes', 'mon', 'ma', 'nos', 'notre', 'vos',
  'vacances', 'weekend', 'week', 'end', 'noel', 'paques', 'anniversaire', 'fete', 'mariage', 'voyage',
  'sejour', 'ski', 'ete', 'hiver', 'printemps', 'automne', 'photos', 'photo', 'video', 'videos', 'famille',
  'divers', 'vrac', 'soiree', 'jour', 'jours', 'journee', 'semaine', 'sortie', 'balade', 'visite',
  'salon', 'spectacle', 'concert', 'match', 'tournoi', 'ecole', 'classe', 'maison', 'jardin', 'repas',
  'janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre',
  'new', 'check', 'date', 'unsorted', 'non', 'img', 'test', 'album', 'copie', 'bis', 'suite', 'part',
]);

const EXONYMS: Record<string, string> = {
  londres: 'london',
  lisbonne: 'lisbon',
  barcelone: 'barcelona',
  venise: 'venice',
  bruxelles: 'brussels',
  anvers: 'antwerp',
  gand: 'ghent',
  geneve: 'geneva',
  bale: 'basel',
  vienne: 'vienna',
  varsovie: 'warsaw',
  cracovie: 'krakow',
  athenes: 'athens',
  moscou: 'moscow',
  pekin: 'beijing',
  seville: 'seville',
  naples: 'naples',
  genes: 'genoa',
  copenhague: 'copenhagen',
  edimbourg: 'edinburgh',
  marrakech: 'marrakesh',
  tanger: 'tangier',
  saragosse: 'zaragoza',
  valence: 'valencia',
  munich: 'munich',
  cologne: 'cologne',
  rome: 'rome',
  milan: 'milan',
  turin: 'turin',
  florence: 'florence',
  prague: 'prague',
};

export function matchEventPlace(
  label: string,
  places: Places,
): Pick<EventPlaceEntry, 'lat' | 'lon' | 'city' | 'country' | 'matchStatus' | 'needsReview' | 'candidates'> {
  const norm = normalizeName(label);
  const tokens = norm
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !STOPWORDS.has(t));

  const queries: string[] = [];
  for (let size = Math.min(3, tokens.length); size >= 1; size--) {
    for (let i = 0; i <= tokens.length - size; i++) {
      const slice = tokens.slice(i, i + size);
      const q = size === 1 ? (EXONYMS[slice[0]!] ?? slice[0]!) : slice.join(' ');
      if (!queries.includes(q)) queries.push(q);
    }
  }

  let bestExact: { query: string; match: PlaceMatch; candidates: PlaceMatch[] } | null = null;
  let bestPartial: { query: string; match: PlaceMatch; candidates: PlaceMatch[] } | null = null;

  for (const q of queries) {
    const candidates = places.search(q, 5);
    if (candidates.length === 0) continue;
    const top = candidates[0]!;
    const isExact = normalizeName(top.name) === normalizeName(q);
    if (isExact) {
      if (!bestExact || q.includes(' ')) {
        bestExact = { query: q, match: top, candidates };
        if (q.includes(' ')) break;
      }
    } else if (!bestPartial && q.length >= 5) {
      bestPartial = { query: q, match: top, candidates };
    }
  }

  if (bestExact) {
    const m = bestExact.match;
    const exactSiblings = bestExact.candidates.filter(
      (c) => normalizeName(c.name) === normalizeName(bestExact.query),
    );
    const ambiguous = exactSiblings.length > 1 && bestExact.query.length <= 4;
    const looked = places.lookup(m.lat, m.lon);
    return {
      lat: m.lat,
      lon: m.lon,
      city: looked.city ?? m.name,
      country: looked.country ?? m.country,
      matchStatus: ambiguous ? 'ambiguous' : 'matched',
      needsReview: ambiguous,
      candidates: bestExact.candidates.slice(0, 3),
    };
  }

  if (bestPartial) {
    const m = bestPartial.match;
    const looked = places.lookup(m.lat, m.lon);
    return {
      lat: m.lat,
      lon: m.lon,
      city: looked.city ?? m.name,
      country: looked.country ?? m.country,
      matchStatus: 'ambiguous',
      needsReview: true,
      candidates: bestPartial.candidates.slice(0, 3),
    };
  }

  return {
    lat: null,
    lon: null,
    city: null,
    country: null,
    matchStatus: 'unmatched',
    needsReview: true,
  };
}

export async function extractEvents(opts: {
  manifestPath: string;
  outFile: string;
  places?: Places;
}): Promise<EventPlacesFile> {
  const csvText = await readFile(opts.manifestPath, 'utf8');
  const rows = parseManifestCsv(csvText);
  const places = opts.places ?? Places.load();

  const grouped = new Map<
    string,
    { eventName: string; years: Set<number>; count: number; allExcluded: boolean }
  >();

  let totalFiles = 0;
  for (const r of rows) {
    if (isVideoTsOrSkippedExt(r.new_path, r.kind)) continue;
    totalFiles++;
    const { eventKey, eventName } = extractEventInfo(r.old_path, r.new_path);
    const yearMatch = /^(\d{4})/.exec(r.date_taken);
    const year = yearMatch ? Number(yearMatch[1]) : null;
    const excluded = isUnsortedDateExcluded(r.new_path);

    let g = grouped.get(eventKey);
    if (!g) {
      g = { eventName, years: new Set(), count: 0, allExcluded: true };
      grouped.set(eventKey, g);
    }
    if (year && year > 1970) g.years.add(year);
    g.count++;
    if (!excluded) g.allExcluded = false;
  }

  const existingMap = new Map<string, EventPlaceEntry>();
  if (existsSync(opts.outFile)) {
    const raw = JSON.parse(await readFile(opts.outFile, 'utf8')) as Partial<EventPlacesFile>;
    for (const ev of raw.events ?? []) existingMap.set(ev.eventKey, ev);
  }

  const events: EventPlaceEntry[] = [];
  for (const [eventKey, g] of grouped.entries()) {
    const prev = existingMap.get(eventKey);
    if (prev) {
      events.push(prev);
      existingMap.delete(eventKey);
      continue;
    }
    const match = matchEventPlace(g.eventName, places);
    events.push({
      eventKey,
      eventName: g.eventName,
      years: [...g.years].sort((a, b) => a - b),
      count: g.count,
      lat: match.lat,
      lon: match.lon,
      city: match.city,
      country: match.country,
      region: null,
      isHome: false,
      gameEligible: !g.allExcluded,
      matchStatus: match.matchStatus,
      needsReview: match.needsReview,
      ...(match.candidates ? { candidates: match.candidates } : {}),
    });
  }
  for (const prev of existingMap.values()) events.push(prev);

  events.sort(
    (a, b) => Number(b.needsReview) - Number(a.needsReview) || b.count - a.count || a.eventKey.localeCompare(b.eventKey),
  );

  let matched = 0;
  let ambiguous = 0;
  let unmatched = 0;
  let needsReview = 0;
  for (const ev of events) {
    if (ev.matchStatus === 'matched') matched++;
    else if (ev.matchStatus === 'ambiguous') ambiguous++;
    else unmatched++;
    if (ev.needsReview) needsReview++;
  }

  const result: EventPlacesFile = {
    generatedAt: new Date().toISOString(),
    summary: {
      totalEvents: events.length,
      matched,
      ambiguous,
      unmatched,
      needsReview,
      totalFiles,
    },
    events,
  };

  await mkdir(path.dirname(opts.outFile), { recursive: true });
  await writeFile(opts.outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  return result;
}

// ---------------------------------------------------------------- import-nas

const NAS_PHOTO_MIMES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const NAS_VIDEO_MIMES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
};

export function nasMimeFor(relPath: string, kind: Kind): string {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (kind === 'photo') return NAS_PHOTO_MIMES[ext] ?? 'image/jpeg';
  return NAS_VIDEO_MIMES[ext] ?? 'video/mp4';
}

export function deterministicNasId(relPath: string): string {
  return 'nas_' + createHash('sha256').update(relPath).digest('base64url').slice(0, 14);
}

/**
 * Date precedence: use CSV `date_taken`, preserving EXIF/QuickTime `HH:MM:SS`
 * (and any timezone offset) when calendar dates agree.
 */
export function resolveTakenAt(
  csvDateTaken: string,
  metaTakenAt: string | null,
  metaSubsec: string | null,
): { takenAt: string | null; takenSubsec: string | null } {
  const trimmed = csvDateTaken.trim();
  if (trimmed) {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(trimmed);
    if (m) {
      const csvIso = `${m[1]}T${m[2]}`;
      if (metaTakenAt && metaTakenAt.slice(0, 10) === m[1]) {
        return { takenAt: metaTakenAt, takenSubsec: metaSubsec };
      }
      return { takenAt: csvIso, takenSubsec: null };
    }
  }
  return { takenAt: metaTakenAt, takenSubsec: metaTakenAt ? metaSubsec : null };
}

export function formatCameraModel(make: unknown, model: unknown): string | null {
  const mk = typeof make === 'string' ? make.trim() : '';
  const md = typeof model === 'string' ? model.trim() : '';
  if (!mk && !md) return null;
  if (mk && md) {
    return md.toLowerCase().startsWith(mk.toLowerCase()) ? md : `${mk} ${md}`;
  }
  return md || mk;
}

const PHOTO_EXIF_OPTS = {
  tiff: true,
  exif: true,
  gps: true,
  ifd1: false,
  xmp: false,
  icc: false,
  iptc: false,
  jfif: false,
  ihdr: false,
  reviveValues: false,
  translateValues: false,
  translateKeys: true,
  mergeOutput: true,
} as const;

async function readPhotoMeta(file: string): Promise<Metadata & { cameraModel: string | null }> {
  let data: Record<string, unknown> | undefined;
  try {
    data = (await exifr.parse(file, PHOTO_EXIF_OPTS)) as Record<string, unknown> | undefined;
  } catch {
    data = undefined;
  }
  if (!data || (typeof data.latitude !== 'number' && typeof data.DateTimeOriginal !== 'string' && typeof data.Model !== 'string')) {
    const buf = await readFile(file);
    const block = findExifBlock(buf);
    if (block) {
      data = ((await exifr.parse(block, PHOTO_EXIF_OPTS).catch(() => undefined)) as Record<string, unknown> | undefined) ?? data;
    }
  }
  const lat = validLatLon(data?.latitude, data?.longitude) ? (data!.latitude as number) : null;
  const lon = lat !== null ? (data!.longitude as number) : null;
  const takenAt =
    parseExifDate(data?.DateTimeOriginal, data?.OffsetTimeOriginal) ??
    parseExifDate(data?.CreateDate, data?.OffsetTimeDigitized);
  const subRaw = parseExifDate(data?.DateTimeOriginal) ? data?.SubSecTimeOriginal : data?.SubSecTimeDigitized;
  const takenSubsec =
    takenAt && (typeof subRaw === 'string' || typeof subRaw === 'number')
      ? /^\s*(\d{1,9})/.exec(String(subRaw))?.[1] ?? null
      : null;
  return {
    lat,
    lon,
    takenAt,
    takenSubsec,
    width: null,
    height: null,
    duration: null,
    cameraModel: formatCameraModel(data?.Make, data?.Model),
  };
}

async function resolveRelativeCsvPath(mediaRoot: string, newPath: string): Promise<{ rel: string; abs: string }> {
  const clean = newPath.replace(/\\/g, '/').replace(/^\/+/, '');
  try {
    const resolved = await resolveMediaRootPath(mediaRoot, clean);
    return { rel: resolved.rel.replace(/\\/g, '/'), abs: resolved.abs };
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err;
    const slash = clean.indexOf('/');
    if (slash === -1) throw err;
    const stripped = clean.slice(slash + 1);
    const resolved = await resolveMediaRootPath(mediaRoot, stripped);
    return { rel: resolved.rel.replace(/\\/g, '/'), abs: resolved.abs };
  }
}

async function hashFileSha256(absPath: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const stream = createReadStream(absPath);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      hash.update(buf);
      size += buf.length;
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
  });
}

async function nonEmptyFile(absPath: string | null): Promise<boolean> {
  if (!absPath) return false;
  try {
    const s = await stat(absPath);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

async function processNasPhoto(
  id: string,
  absInput: string,
  ext: string,
  storage: Storage,
): Promise<{ thumbRel: string; displayRel: string; width: number | null; height: number | null }> {
  const dir = storage.derivedDirFor(id);
  await mkdir(dir, { recursive: true });
  let source = absInput;
  const temps: string[] = [];

  try {
    if (ext === '.heic' || ext === '.heif') {
      const tmpJpg = path.join(storage.tmpDir, `${id}-heic.jpg`);
      temps.push(tmpJpg);
      await heifToJpeg(absInput, tmpJpg);
      source = tmpJpg;
    } else if (ext === '.bmp') {
      const tmpPng = path.join(storage.tmpDir, `${id}-bmp.png`);
      temps.push(tmpPng);
      await run('ffmpeg', ['-v', 'error', '-y', '-i', absInput, '-frames:v', '1', tmpPng], { timeoutMs: 60_000 });
      source = tmpPng;
    }

    const meta = await sharp(source, { failOn: 'none' }).metadata();
    const swap = (meta.orientation ?? 1) >= 5;
    const width = (swap ? meta.height : meta.width) ?? null;
    const height = (swap ? meta.width : meta.height) ?? null;

    const thumbRel = storage.derivedRel(id, 'thumb.webp');
    const thumbAbs = storage.abs(thumbRel);
    const thumbPart = `${thumbAbs}.part`;
    await sharp(source, { failOn: 'none' })
      .rotate()
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(thumbPart);
    await rename(thumbPart, thumbAbs);

    const displayRel = storage.derivedRel(id, 'display.webp');
    const displayAbs = storage.abs(displayRel);
    const displayPart = `${displayAbs}.part`;
    await sharp(source, { failOn: 'none' })
      .rotate()
      .resize(DISPLAY_PHOTO_SIZE, DISPLAY_PHOTO_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(displayPart);
    await rename(displayPart, displayAbs);

    return { thumbRel, displayRel, width, height };
  } finally {
    for (const t of temps) await rm(t, { force: true });
  }
}

async function processNasVideo(
  id: string,
  absInput: string,
  storage: Storage,
  durationHint: number | null,
): Promise<{ thumbRel: string; displayRel: string }> {
  const dir = storage.derivedDirFor(id);
  await mkdir(dir, { recursive: true });

  const at = durationHint && durationHint > 0 ? Math.min(1, durationHint / 2) : 0;
  const poster = path.join(dir, 'poster.jpg');
  const thumbRel = storage.derivedRel(id, 'thumb.webp');
  try {
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', at.toFixed(2), '-i', absInput, '-frames:v', '1', '-q:v', '3', poster], {
      timeoutMs: 120_000,
    }).catch(() =>
      run('ffmpeg', ['-v', 'error', '-y', '-i', absInput, '-frames:v', '1', '-q:v', '3', poster], { timeoutMs: 120_000 }),
    );
    const thumbAbs = storage.abs(thumbRel);
    const thumbPart = `${thumbAbs}.part`;
    await sharp(poster)
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(thumbPart);
    await rename(thumbPart, thumbAbs);
  } finally {
    await rm(poster, { force: true });
  }

  const displayRel = storage.derivedRel(id, 'display.mp4');
  const displayAbs = storage.abs(displayRel);
  const displayPart = `${displayAbs}.part`;
  await run(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-i', absInput,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:out_range=tv,setsar=1,format=yuv420p",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-maxrate', '3.5M', '-bufsize', '7M',
      '-profile:v', 'high', '-level:v', '4.1', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k',
      '-map_metadata', '-1', '-movflags', '+faststart',
      '-f', 'mp4', displayPart,
    ],
    { timeoutMs: 10 * 60_000 },
  );
  await rename(displayPart, displayAbs);
  return { thumbRel, displayRel };
}

export interface ImportNasOptions {
  mediaRoot: string;
  storage: Storage;
  db: DB;
  manifestPath: string;
  eventPlacesPath?: string;
  limit?: number;
  kind?: 'photo' | 'video' | 'all';
  resume?: boolean;
  places?: Places;
  log?: (msg: string) => void;
}

export interface ImportNasSummary {
  totalMatching: number;
  imported: number;
  skippedExisting: number;
  updatedMetadata: number;
  skippedUnsupported: number;
  failed: number;
  photosImported: number;
  videosImported: number;
}

function resolveEventMetadata(params: {
  exifLoc: { lat: number; lon: number; placeCity?: string | null; placeCountry?: string | null } | null;
  ev: EventPlaceEntry | undefined;
  fallbackEventName: string;
  eventKey: string;
  excluded: boolean;
  places: Places;
}) {
  const { exifLoc, ev, fallbackEventName, eventKey, excluded, places } = params;
  let lat: number | null = null;
  let lon: number | null = null;
  let locationSource: LocationSource | null = null;
  let placeCity: string | null = null;
  let placeCountry: string | null = null;

  if (exifLoc) {
    lat = exifLoc.lat;
    lon = exifLoc.lon;
    locationSource = 'exif';
    if (exifLoc.placeCity !== undefined || exifLoc.placeCountry !== undefined) {
      placeCity = exifLoc.placeCity ?? null;
      placeCountry = exifLoc.placeCountry ?? null;
    } else {
      const looked = places.lookup(lat, lon);
      placeCity = looked.city;
      placeCountry = looked.country;
    }
  } else if (ev && ev.lat !== null && ev.lon !== null) {
    lat = ev.lat;
    lon = ev.lon;
    locationSource = 'manual';
    const needLookup = ev.city == null || ev.country == null;
    const looked = needLookup ? places.lookup(lat, lon) : null;
    placeCity = ev.city ?? looked?.city ?? null;
    placeCountry = ev.country ?? looked?.country ?? null;
  }

  return {
    lat,
    lon,
    location_source: locationSource,
    place_city: placeCity,
    place_country: placeCountry,
    place_region: ev?.region ?? null,
    event_name: ev?.eventName ?? fallbackEventName,
    event_key: eventKey,
    is_home: ev?.isHome ? 1 : 0,
    game_eligible: excluded || ev?.gameEligible === false ? 0 : 1,
  };
}

function findExistingByCsvPath(repo: MediaRepo, newPath: string) {
  const clean = newPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const direct = repo.findByOriginalPath(clean, 'nas');
  if (direct) return direct;
  const slash = clean.indexOf('/');
  return slash !== -1 ? repo.findByOriginalPath(clean.slice(slash + 1), 'nas') : undefined;
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const n = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (true) {
        const i = index++;
        if (i >= items.length) break;
        await worker(items[i]!);
      }
    }),
  );
}

export async function importNas(opts: ImportNasOptions): Promise<ImportNasSummary> {
  const repo = new MediaRepo(opts.db);
  const places = opts.places ?? Places.load();
  const kindFilter = opts.kind ?? 'all';
  const log = opts.log ?? (() => {});

  const eventMap = new Map<string, EventPlaceEntry>();
  if (opts.eventPlacesPath && existsSync(opts.eventPlacesPath)) {
    const raw = JSON.parse(await readFile(opts.eventPlacesPath, 'utf8')) as EventPlacesFile | { events?: EventPlaceEntry[] };
    for (const ev of raw.events ?? []) eventMap.set(ev.eventKey, ev);
  }

  const csvRows = parseManifestCsv(await readFile(opts.manifestPath, 'utf8'));
  const candidates: ManifestRow[] = [];
  let skippedUnsupported = 0;

  for (const r of csvRows) {
    if (isVideoTsOrSkippedExt(r.new_path, r.kind)) {
      skippedUnsupported++;
      continue;
    }
    if (kindFilter !== 'all' && r.kind !== kindFilter) continue;
    candidates.push(r);
  }

  const summary: ImportNasSummary = {
    totalMatching: candidates.length,
    imported: 0,
    skippedExisting: 0,
    updatedMetadata: 0,
    skippedUnsupported,
    failed: 0,
    photosImported: 0,
    videosImported: 0,
  };

  type Prepared = {
    row: ManifestRow;
    kind: Kind;
    rel: string;
    abs: string;
    id: string;
    size: number;
  };
  const toProcess: Prepared[] = [];

  for (const r of candidates) {
    if (opts.limit !== undefined && toProcess.length >= opts.limit) break;
    const kind = r.kind as Kind;

    let existing = opts.resume && r.size > 0 ? findExistingByCsvPath(repo, r.new_path) : undefined;
    let resolved: { rel: string; abs: string } | undefined;
    let size = r.size;

    if (!existing) {
      resolved = await resolveRelativeCsvPath(opts.mediaRoot, r.new_path);
      if (size <= 0) size = (await stat(resolved.abs)).size;
      existing = repo.findByOriginalPath(resolved.rel, 'nas');
    }

    if (opts.resume && existing && existing.size === size && existing.status === 'ready') {
      const thumbOk = await nonEmptyFile(existing.thumb_path ? opts.storage.abs(existing.thumb_path) : null);
      const dispOk = await nonEmptyFile(existing.display_path ? opts.storage.abs(existing.display_path) : null);
      if (thumbOk && dispOk) {
        const { eventKey, eventName } = extractEventInfo(r.old_path, r.new_path);
        const ev = eventMap.get(eventKey);
        const excluded = isUnsortedDateExcluded(r.new_path);
        const exifLoc =
          existing.location_source === 'exif' && existing.lat !== null && existing.lon !== null
            ? {
                lat: existing.lat,
                lon: existing.lon,
                placeCity: existing.place_city,
                placeCountry: existing.place_country,
              }
            : null;
        const next = resolveEventMetadata({
          exifLoc,
          ev,
          fallbackEventName: eventName,
          eventKey,
          excluded,
          places,
        });
        const changed = (Object.keys(next) as (keyof typeof next)[]).some((k) => existing[k] !== next[k]);
        if (changed) {
          repo.update(existing.id, next);
          summary.updatedMetadata++;
        }
        summary.skippedExisting++;
        continue;
      }
    }

    if (!resolved) {
      resolved = await resolveRelativeCsvPath(opts.mediaRoot, r.new_path);
      if (size <= 0) size = (await stat(resolved.abs)).size;
    }

    toProcess.push({
      row: r,
      kind,
      rel: resolved.rel,
      abs: resolved.abs,
      id: existing?.id ?? deterministicNasId(resolved.rel),
      size,
    });
  }

  const processOne = async (item: Prepared) => {
    const t0 = Date.now();
    const { row, kind, rel, abs, id } = item;
    const ext = path.posix.extname(rel).toLowerCase();
    const { eventKey, eventName } = extractEventInfo(row.old_path, row.new_path);
    const ev = eventMap.get(eventKey);
    const excluded = isUnsortedDateExcluded(row.new_path);

    try {
      const [{ sha256, size }, meta] = await Promise.all([
        hashFileSha256(abs),
        kind === 'photo'
          ? readPhotoMeta(abs)
          : videoMetadata(abs).then((m) => ({ ...m, cameraModel: null as string | null })),
      ]);

      const { takenAt, takenSubsec } = resolveTakenAt(row.date_taken, meta.takenAt, meta.takenSubsec);
      const evMeta = resolveEventMetadata({
        exifLoc: meta.lat !== null && meta.lon !== null ? { lat: meta.lat, lon: meta.lon } : null,
        ev,
        fallbackEventName: eventName,
        eventKey,
        excluded,
        places,
      });

      let thumbRel: string;
      let displayRel: string;
      let width = meta.width;
      let height = meta.height;
      let duration = meta.duration;

      if (kind === 'photo') {
        const out = await processNasPhoto(id, abs, ext, opts.storage);
        thumbRel = out.thumbRel;
        displayRel = out.displayRel;
        width = out.width;
        height = out.height;
      } else {
        const out = await processNasVideo(id, abs, opts.storage, duration);
        thumbRel = out.thumbRel;
        displayRel = out.displayRel;
        if ((width === null || height === null || duration === null)) {
          const dispProbe = await ffprobe(opts.storage.abs(displayRel));
          if (dispProbe) {
            const dm = metadataFromProbe(dispProbe);
            width ??= dm.width;
            height ??= dm.height;
            duration ??= dm.duration;
          }
        }
      }

      repo.upsertNas({
        id,
        original_name: path.posix.basename(rel),
        mime: nasMimeFor(rel, kind),
        kind,
        size,
        sha256,
        ...evMeta,
        taken_at: takenAt,
        taken_subsec: takenSubsec,
        uploaded_at: new Date().toISOString(),
        width,
        height,
        duration,
        status: 'ready',
        error: null,
        original_path: rel,
        thumb_path: thumbRel,
        display_path: displayRel,
        camera_model: meta.cameraModel,
      });

      summary.imported++;
      if (kind === 'photo') summary.photosImported++;
      else summary.videosImported++;
      log(`[ok] ${kind} id=${id} ms=${Date.now() - t0}`);
    } catch (err) {
      summary.failed++;
      const msg = (err as Error).message.slice(0, 500);
      log(`[fail] ${kind} id=${id} err=${msg}`);
      repo.upsertNas({
        id,
        original_name: path.posix.basename(rel),
        mime: nasMimeFor(rel, kind),
        kind,
        size: item.size,
        sha256: '',
        lat: null,
        lon: null,
        location_source: null,
        taken_at: null,
        taken_subsec: null,
        uploaded_at: new Date().toISOString(),
        width: null,
        height: null,
        duration: null,
        status: 'failed',
        error: msg,
        original_path: rel,
        thumb_path: null,
        display_path: null,
        event_name: ev?.eventName ?? eventName,
        event_key: eventKey,
        place_city: null,
        place_country: null,
        place_region: ev?.region ?? null,
        is_home: ev?.isHome ? 1 : 0,
        game_eligible: excluded || ev?.gameEligible === false ? 0 : 1,
        camera_model: null,
      });
    }
  };

  const photos = toProcess.filter((p) => p.kind === 'photo');
  const videos = toProcess.filter((p) => p.kind === 'video');
  await runPool(photos, PHOTO_CONCURRENCY, processOne);
  await runPool(videos, VIDEO_CONCURRENCY, processOne);

  return summary;
}
