import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { extractEvents, importNas, parseCliArgs, resolveTakenAt } from '../src/media/nas.js';
import { InvalidExternalPathError, resolveMediaRootPath, Storage } from '../src/storage.js';
import { testApp, type TestApp } from './helpers.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

function has(cmd: string, arg = '-version') {
  try {
    execFileSync(cmd, [arg], { stdio: 'ignore' });
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== 'ENOENT';
  }
}
const hasFfmpeg = has('ffmpeg');

let tempDirs: string[] = [];
let app: TestApp | undefined;

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await app?.cleanup();
  app = undefined;
  for (const dir of tempDirs.splice(0)) {
    // Restore write permissions so cleanup can remove read-only test directories.
    try {
      execFileSync('chmod', ['-R', 'u+rwX', dir], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('migration 003 and read-only resolver', () => {
  it('adds archive columns, indexes, and game_scores table', () => {
    const dir = makeTemp('pp-mig3-');
    const db = openDb(path.join(dir, 'test.db'));
    const cols = (db.prepare('PRAGMA table_info(media)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'source_kind',
        'event_name',
        'event_key',
        'place_city',
        'place_country',
        'place_region',
        'is_home',
        'game_eligible',
        'camera_model',
      ]),
    );
    const indexes = (db.prepare('PRAGMA index_list(media)').all() as { name: string }[]).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(['media_original_path', 'media_game_deck']));

    db.prepare(
      `INSERT INTO game_scores (player_name, mode, rounds, total_score, avg_distance_km, avg_year_diff, played_at)
       VALUES ('Alice', 'geo_time', 5, 42000, 12.5, 0.4, '2026-01-01T12:00:00Z')`,
    ).run();
    expect((db.prepare('SELECT COUNT(*) AS n FROM game_scores').get() as { n: number }).n).toBe(1);
    db.close();
  });

  it('rejects traversal, absolute paths, and escaping symlinks in MEDIA_ROOT', async () => {
    const root = makeTemp('pp-media-root-');
    const outside = makeTemp('pp-outside-');
    writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    mkdirSync(path.join(root, 'sub'), { recursive: true });
    writeFileSync(path.join(root, 'sub', 'ok.jpg'), 'ok');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'sub', 'escape.jpg'));

    const ok = await resolveMediaRootPath(root, 'sub/ok.jpg');
    expect(ok.rel).toBe('sub/ok.jpg');

    await expect(resolveMediaRootPath(root, '../secret.txt')).rejects.toThrow(InvalidExternalPathError);
    await expect(resolveMediaRootPath(root, 'sub/../../secret.txt')).rejects.toThrow(InvalidExternalPathError);
    await expect(resolveMediaRootPath(root, '/etc/passwd')).rejects.toThrow(InvalidExternalPathError);
    await expect(resolveMediaRootPath(root, 'sub/escape.jpg')).rejects.toThrow(InvalidExternalPathError);
    await expect(resolveMediaRootPath(root, 'sub')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('external library HTTP serving and safety guards', () => {
  it('serves derived files from DATA_DIR only, streams original from MEDIA_ROOT, and never deletes or dedupes NAS originals', async () => {
    const mediaRoot = makeTemp('pp-nas-root-');
    mkdirSync(path.join(mediaRoot, 'album'), { recursive: true });
    const origBytes = readFileSync(path.join(fixtures, 'photo-lisbon.jpg'));
    const origFile = path.join(mediaRoot, 'album', 'sample.jpg');
    writeFileSync(origFile, origBytes);

    app = testApp({ mediaRoot, readOnlyMode: true });
    const id = 'nas_item1';
    mkdirSync(app.ctx.storage.derivedDirFor(id), { recursive: true });
    const thumbBytes = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#112233' } }).webp().toBuffer();
    const dispBytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#334455' } }).webp().toBuffer();
    writeFileSync(app.ctx.storage.abs(app.ctx.storage.derivedRel(id, 'thumb.webp')), thumbBytes);
    writeFileSync(app.ctx.storage.abs(app.ctx.storage.derivedRel(id, 'display.webp')), dispBytes);

    app.ctx.repo.upsertNas({
      id,
      original_name: 'sample.jpg',
      mime: 'image/jpeg',
      kind: 'photo',
      size: origBytes.length,
      sha256: 'abc',
      lat: 45.764,
      lon: 4.8357,
      location_source: 'manual',
      taken_at: '2015-07-14T12:00:00',
      taken_subsec: null,
      uploaded_at: '2026-01-01T00:00:00Z',
      width: 16,
      height: 12,
      duration: null,
      status: 'ready',
      error: null,
      original_path: 'album/sample.jpg',
      thumb_path: app.ctx.storage.derivedRel(id, 'thumb.webp'),
      display_path: app.ctx.storage.derivedRel(id, 'display.webp'),
      event_name: 'Vacances Lyon',
      event_key: '2015/2015_07_Vacances_Lyon',
      place_city: 'Lyon',
      place_country: 'France',
      place_region: null,
      is_home: 0,
      game_eligible: 1,
      camera_model: 'TestCam X1',
    });

    // Seed several NAS items so /api/media exceeds the 1KB compression threshold.
    for (let k = 2; k <= 5; k++) {
      app.ctx.repo.upsertNas({
        id: `nas_item${k}`,
        original_name: `sample${k}.jpg`,
        mime: 'image/jpeg',
        kind: 'photo',
        size: origBytes.length,
        sha256: `abc${k}`,
        lat: 45.764,
        lon: 4.8357,
        location_source: 'manual',
        taken_at: '2015-07-14T12:00:00',
        taken_subsec: null,
        uploaded_at: '2026-01-01T00:00:00Z',
        width: 16,
        height: 12,
        duration: null,
        status: 'ready',
        error: null,
        original_path: 'album/sample.jpg',
        thumb_path: app.ctx.storage.derivedRel(id, 'thumb.webp'),
        display_path: app.ctx.storage.derivedRel(id, 'display.webp'),
        event_name: 'Vacances Lyon',
        event_key: '2015/2015_07_Vacances_Lyon',
        place_city: 'Lyon',
        place_country: 'France',
        place_region: null,
        is_home: 0,
        game_eligible: 1,
        camera_model: 'TestCam X1',
      });
    }

    // Cached place fields avoid loading GeoNames on /api/media, and compress works.
    const placesSpy = vi.spyOn(app.ctx, 'places');
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/media',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.headers['content-encoding']).toBe('gzip');
    expect(placesSpy).not.toHaveBeenCalled();

    // /thumb and /display come from DATA_DIR/derived/.
    const thumbRes = await app.inject({ method: 'GET', url: `/media/${id}/thumb` });
    expect(thumbRes.statusCode).toBe(200);
    expect(thumbRes.rawPayload.equals(thumbBytes)).toBe(true);

    const dispRes = await app.inject({ method: 'GET', url: `/media/${id}/display` });
    expect(dispRes.statusCode).toBe(200);
    expect(dispRes.rawPayload.equals(dispBytes)).toBe(true);

    // /display never falls back to MEDIA_ROOT when display_path is missing.
    app.ctx.repo.update(id, { display_path: null });
    expect((await app.inject({ method: 'GET', url: `/media/${id}/display` })).statusCode).toBe(404);

    // /original streams from MEDIA_ROOT with Range and ?download support.
    const origRes = await app.inject({ method: 'GET', url: `/media/${id}/original?download` });
    expect(origRes.statusCode).toBe(200);
    expect(origRes.headers['content-disposition']).toContain('attachment;');
    expect(origRes.rawPayload.equals(origBytes)).toBe(true);

    const rangeRes = await app.inject({
      method: 'GET',
      url: `/media/${id}/original`,
      headers: { range: 'bytes=0-9' },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.rawPayload.equals(origBytes.subarray(0, 10))).toBe(true);

    // Path traversal stored in DB is rejected with 403.
    app.ctx.repo.update(id, { original_path: '../secret.txt' });
    expect((await app.inject({ method: 'GET', url: `/media/${id}/original` })).statusCode).toBe(403);
    app.ctx.repo.update(id, { original_path: 'album/sample.jpg' });

    // Queue resume & dedupe never touch NAS items.
    app.ctx.repo.update(id, { status: 'failed', dedupe_pending: 1 });
    expect(app.ctx.repo.idsWithStatus('failed')).toEqual([]);
    expect(app.ctx.repo.idsWithoutFingerprint()).toEqual([]);
    await app.ctx.deduper.fingerprint(id);
    expect(app.ctx.repo.get(id)?.phash).toBeNull();
    await app.ctx.deduper.check(id);
    expect(app.ctx.repo.get(id)?.dedupe_pending).toBe(1);

    // Storage removal removes derived files in DATA_DIR, NEVER MEDIA_ROOT original.
    await app.ctx.storage.removeItemFiles(id, 'album/sample.jpg', 'nas');
    expect(existsSync(app.ctx.storage.derivedDirFor(id))).toBe(false);
    expect(existsSync(origFile)).toBe(true);
  });
});

describe('extractEvents and importNas', () => {
  it('extracts French event labels, sorts needsReview first by count desc, preserves owner edits, and skips non-media/VOB rows', async () => {
    const dir = makeTemp('pp-extract-');
    const manifestPath = path.join(dir, 'manifest.csv');
    const outFile = path.join(dir, 'event-places.json');
    writeFileSync(
      manifestPath,
      [
        'old_path,new_path,date_taken,date_source,kind,size,flag',
        'Root/2015/2015_07_Vacances_Lyon/IMG_1.JPG,Root/Photos/2015/07/14/IMG_1.JPG,2015-07-14 12:00:00,meta:DateTimeOriginal,photo,1000,',
        'Root/2015/2015_07_Vacances_Lyon/IMG_1b.JPG,Root/Photos/2015/07/14/IMG_1b.JPG,2015-07-14 12:05:00,meta:DateTimeOriginal,photo,1000,',
        'Root/2016/2016_04_Voyage_Lisbonne/IMG_2.JPG,Root/Photos/2016/04/10/IMG_2.JPG,2016-04-10 10:00:00,meta:DateTimeOriginal,photo,1000,',
        'Root/2014/2014_12_Anniversaire_Maison/IMG_3.JPG,Root/Photos/2014/12/20/IMG_3.JPG,2014-12-20 18:00:00,meta:DateTimeOriginal,photo,1000,',
        'Root/2011/2011_05_Vrac/IMG_4.JPG,Root/Unsorted/No-date/Photos/IMG_4.JPG,,none,photo,1000,',
        'Root/2011/2011_05_Vrac/IMG_5.JPG,Root/Unsorted/No-date/Photos/IMG_5.JPG,,none,photo,1000,',
        'Root/2010/DVD/CLIP_01.VOB,Root/Videos/2010/01/01/CLIP_01.VOB,2010-01-01 00:00:00,guess:folder-name,video,5000,',
        'Root/2010/Docs/notes.pdf,Root/Unsorted/No-date/notes.pdf,,none,other,200,',
      ].join('\n'),
    );

    const res = await extractEvents({ manifestPath, outFile });
    expect(res.summary.totalFiles).toBe(6);
    expect(res.summary.totalEvents).toBe(4);
    expect(res.summary.needsReview).toBe(2);

    // needsReview=true comes first (count 2 then count 1), then needsReview=false (count 2 then count 1).
    expect(res.events.map((e) => [e.eventKey, e.needsReview, e.count])).toEqual([
      ['2011/2011_05_Vrac', true, 2],
      ['2014/2014_12_Anniversaire_Maison', true, 1],
      ['2015/2015_07_Vacances_Lyon', false, 2],
      ['2016/2016_04_Voyage_Lisbonne', false, 1],
    ]);

    const byKey = new Map(res.events.map((e) => [e.eventKey, e]));
    expect(byKey.get('2015/2015_07_Vacances_Lyon')).toMatchObject({
      eventName: 'Vacances Lyon',
      city: 'Lyon',
      country: 'France',
      needsReview: false,
      gameEligible: true,
    });
    expect(byKey.get('2016/2016_04_Voyage_Lisbonne')).toMatchObject({
      eventName: 'Voyage Lisbonne',
      city: 'Lisbon',
      country: 'Portugal',
      needsReview: false,
    });
    expect(byKey.get('2014/2014_12_Anniversaire_Maison')).toMatchObject({
      eventName: 'Anniversaire Maison',
      lat: null,
      lon: null,
      needsReview: true,
    });
    expect(byKey.get('2011/2011_05_Vrac')).toMatchObject({
      gameEligible: false,
    });

    // Simulate owner edits, add a new event to the manifest, and verify existing entries are preserved.
    const edited = JSON.parse(readFileSync(outFile, 'utf8'));
    const anniv = edited.events.find((e: { eventKey: string }) => e.eventKey === '2014/2014_12_Anniversaire_Maison');
    anniv.eventName = 'Anniversaire chez Mamie';
    anniv.lat = 48.8566;
    anniv.lon = 2.3522;
    anniv.city = 'Quartier Custom';
    anniv.country = 'France';
    anniv.isHome = true;
    anniv.needsReview = false;
    writeFileSync(outFile, JSON.stringify(edited, null, 2));

    writeFileSync(
      manifestPath,
      readFileSync(manifestPath, 'utf8') +
        '\nRoot/2019/2019_09_Nouvel_Evenement/IMG_6.JPG,Root/Photos/2019/09/01/IMG_6.JPG,2019-09-01 10:00:00,meta:DateTimeOriginal,photo,1000,',
    );

    const res2 = await extractEvents({ manifestPath, outFile });
    expect(res2.summary.totalEvents).toBe(5);
    expect(res2.summary.needsReview).toBe(2);
    const byKey2 = new Map(res2.events.map((e) => [e.eventKey, e]));
    expect(byKey2.get('2014/2014_12_Anniversaire_Maison')).toMatchObject({
      eventName: 'Anniversaire chez Mamie',
      lat: 48.8566,
      lon: 2.3522,
      city: 'Quartier Custom',
      isHome: true,
      needsReview: false,
    });
    expect(byKey2.get('2019/2019_09_Nouvel_Evenement')).toMatchObject({
      needsReview: true,
      count: 1,
    });
    expect(res2.events.slice(0, 2).map((e) => e.eventKey)).toEqual([
      '2011/2011_05_Vrac',
      '2019/2019_09_Nouvel_Evenement',
    ]);
  });

  it.skipIf(!hasFfmpeg)('imports photos and videos from a strictly read-only MEDIA_ROOT and supports --limit, --kind, --resume', async () => {
    const mediaRoot = makeTemp('pp-ro-nas-');
    const dataDir = makeTemp('pp-data-');

    mkdirSync(path.join(mediaRoot, 'Photos/2018/06/14'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Photos/2017/05/01'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Unsorted/Check-date/Photos'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Videos/2016/08/02'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Videos/2016/08/03'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Videos/2016/08/03/DVD'), { recursive: true });

    // Photo 1: Lisbon fixture (EXIF GPS + date 2023-06-14T18:32:05+01:00; CSV says 2023-06-14 -> keeps HH:MM:SS+01:00)
    writeFileSync(path.join(mediaRoot, 'Photos/2018/06/14/p1.jpg'), readFileSync(path.join(fixtures, 'photo-lisbon.jpg')));

    // Photo 2: rotated portrait JPEG without GPS (uses event-places.json manual location + date mismatch override)
    const bigJpg = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#336699' } })
      .jpeg()
      .withMetadata({ orientation: 6, exif: { IFD0: { Make: 'TestMake', Model: 'TestMake Cam9' } } })
      .toBuffer();
    writeFileSync(path.join(mediaRoot, 'Photos/2017/05/01/p2.jpg'), bigJpg);

    // Photo 3: Unsorted/Check-date (game_eligible = 0)
    writeFileSync(path.join(mediaRoot, 'Unsorted/Check-date/Photos/p3.jpg'), readFileSync(path.join(fixtures, 'photo-no-gps.jpg')));

    // Video 1: AVI with 8kHz mono pcm_u8 audio + GPS metadata (to verify resampling, faststart, and metadata strip)
    const aviPath = path.join(mediaRoot, 'Videos/2016/08/02/v1.avi');
    execFileSync(
      'ffmpeg',
      [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=5:duration=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=1.5',
        '-c:v', 'mjpeg', '-c:a', 'pcm_u8', '-ac', '1', '-ar', '8000',
        aviPath,
      ],
      { stdio: 'pipe' },
    );

    // Video 2: MOV fixture (has QuickTime GPS + creationdate)
    writeFileSync(path.join(mediaRoot, 'Videos/2016/08/03/v2.mov'), readFileSync(path.join(fixtures, 'video-new-york.mov')));

    // Skipped DVD VOB
    writeFileSync(path.join(mediaRoot, 'Videos/2016/08/03/DVD/CLIP_01.VOB'), Buffer.from('vob'));

    const manifestPath = path.join(mediaRoot, 'manifest-images-2026-01-01.csv');
    writeFileSync(
      manifestPath,
      [
        'old_path,new_path,date_taken,date_source,kind,size,flag',
        'Root/2023/2023_06_Lisbon/p1.jpg,Root/Photos/2018/06/14/p1.jpg,2023-06-14 00:00:00,meta:DateTimeOriginal,photo,0,',
        'Root/2017/2017_05_Lyon/p2.jpg,Root/Photos/2017/05/01/p2.jpg,2017-05-01 14:20:00,fix:folder-name,photo,0,',
        'Root/2015/2015_01_Check/p3.jpg,Root/Unsorted/Check-date/Photos/p3.jpg,2015-01-01 09:00:00,guess:neighbour,photo,0,date mismatch',
        'Root/2016/2016_08_Lyon/v1.avi,Root/Videos/2016/08/02/v1.avi,2016-08-02 10:00:00,meta:CreateDate,video,0,',
        'Root/2022/2022_07_NY/v2.mov,Root/Videos/2016/08/03/v2.mov,2022-07-04 00:00:00,meta:CreateDate,video,0,',
        'Root/2016/2016_08_DVD/CLIP_01.VOB,Root/Videos/2016/08/03/DVD/CLIP_01.VOB,2016-08-03 00:00:00,guess:folder-name,video,3,',
      ].join('\n'),
    );

    // Lock down MEDIA_ROOT strictly read-only at filesystem permission level.
    execFileSync('chmod', ['-R', 'a-w', mediaRoot]);

    const eventPlacesPath = path.join(dataDir, 'event-places.json');
    await extractEvents({ manifestPath, outFile: eventPlacesPath });
    // Only places the owner confirmed are applied.
    const confirmed = JSON.parse(readFileSync(eventPlacesPath, 'utf8')) as { events: { confirmed?: boolean }[] };
    for (const ev of confirmed.events) ev.confirmed = true;
    writeFileSync(eventPlacesPath, JSON.stringify(confirmed, null, 2));

    const storage = new Storage(dataDir);
    storage.init();
    const db = openDb(storage.dbFile);

    try {
      // 1. --kind photo --limit 2
      const r1 = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        kind: 'photo',
        limit: 2,
      });
      expect(r1).toMatchObject({ totalMatching: 3, imported: 2, photosImported: 2, videosImported: 0, failed: 0 });

      // 2. --resume --kind all (skips the 2 already-imported photos, imports remaining photo + 2 videos)
      const r2 = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        kind: 'all',
        resume: true,
      });
      expect(r2).toMatchObject({ skippedExisting: 2, imported: 3, photosImported: 1, videosImported: 2, failed: 0 });

      // 3. Re-running with --resume skips everything
      const r3 = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        resume: true,
      });
      expect(r3).toMatchObject({ skippedExisting: 5, imported: 0, failed: 0 });

      // Verify rows in SQLite
      const rows = db.prepare('SELECT * FROM media ORDER BY original_name').all() as Record<string, unknown>[];
      expect(rows).toHaveLength(5);

      const p1 = rows.find((r) => r.original_name === 'p1.jpg')!;
      expect(p1).toMatchObject({
        source_kind: 'nas',
        location_source: 'exif',
        place_city: 'Lisbon',
        place_country: 'Portugal',
        taken_at: '2023-06-14T18:32:05+01:00',
        game_eligible: 1,
        dedupe_pending: 0,
      });

      const p2 = rows.find((r) => r.original_name === 'p2.jpg')!;
      expect(p2).toMatchObject({
        location_source: 'manual',
        place_city: 'Lyon',
        place_country: 'France',
        width: 1000,
        height: 2000,
        camera_model: 'TestMake Cam9',
        taken_at: '2017-05-01T14:20:00',
      });
      const p2DispMeta = await sharp(storage.abs(p2.display_path as string)).metadata();
      expect(p2DispMeta.format).toBe('webp');
      expect([p2DispMeta.width, p2DispMeta.height]).toEqual([800, 1600]);
      expect(p2DispMeta.exif).toBeUndefined();

      const p3 = rows.find((r) => r.original_name === 'p3.jpg')!;
      expect(p3.game_eligible).toBe(0);

      // Verify AVI & MOV transcoded videos with ffprobe
      for (const name of ['v1.avi', 'v2.mov']) {
        const v = rows.find((r) => r.original_name === name)!;
        const dispAbs = storage.abs(v.display_path as string);
        const probeJson = execFileSync(
          'ffprobe',
          ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', dispAbs],
          { encoding: 'utf8' },
        );
        const probe = JSON.parse(probeJson) as {
          format: { tags?: Record<string, string> };
          streams: { codec_type: string; codec_name: string; pix_fmt?: string; sample_rate?: string; channels?: number }[];
        };
        const vs = probe.streams.find((s) => s.codec_type === 'video')!;
        const as = probe.streams.find((s) => s.codec_type === 'audio')!;
        expect(vs.codec_name).toBe('h264');
        expect(vs.pix_fmt).toBe('yuv420p');
        expect(as.codec_name).toBe('aac');
        expect(as.sample_rate).toBe('44100');
        expect(as.channels).toBe(2);
        // GPS & creation_time stripped
        expect(probe.format.tags?.location).toBeUndefined();
        expect(probe.format.tags?.['com.apple.quicktime.location.ISO6709']).toBeUndefined();
        expect(probe.format.tags?.creation_time).toBeUndefined();
        // faststart: moov atom before mdat
        const buf = readFileSync(dispAbs);
        expect(buf.indexOf(Buffer.from('moov'))).toBeGreaterThan(-1);
        expect(buf.indexOf(Buffer.from('moov'))).toBeLessThan(buf.indexOf(Buffer.from('mdat')));
      }

      // 4. Edit event-places.json, re-run with --resume: metadata updates without touching derived files.
      const p2ThumbStatBefore = statSync(storage.abs(p2.thumb_path as string));
      const p2DispStatBefore = statSync(storage.abs(p2.display_path as string));
      const eventsDoc = JSON.parse(readFileSync(eventPlacesPath, 'utf8')) as {
        events: Record<string, unknown>[];
      };
      // Owner custom city/country takes precedence over GeoNames for manual locations.
      const evLyon = eventsDoc.events.find((e) => e.eventKey === '2017/2017_05_Lyon')!;
      evLyon.eventName = 'Événement Modifié';
      evLyon.lat = 48.8566;
      evLyon.lon = 2.3522;
      evLyon.city = 'Quartier Custom';
      evLyon.country = 'Pays Custom';
      evLyon.region = 'Île-de-France';
      evLyon.isHome = true;

      // EXIF GPS item ignores manual lat/lon override, while updating eventName/isHome/region.
      const evLisbon = eventsDoc.events.find((e) => e.eventKey === '2023/2023_06_Lisbon')!;
      evLisbon.eventName = 'Séjour Lisbonne';
      evLisbon.lat = 40.4168;
      evLisbon.lon = -3.7038;
      evLisbon.city = 'Madrid';
      evLisbon.country = 'Espagne';
      evLisbon.isHome = true;

      // Unsorted/Check-date keeps game_eligible = 0 even if event says gameEligible = true.
      const evCheck = eventsDoc.events.find((e) => e.eventKey === '2015/2015_01_Check')!;
      evCheck.gameEligible = true;
      evCheck.lat = 43.7102;
      evCheck.lon = 7.262;
      evCheck.city = 'Nice';
      evCheck.country = 'France';

      // Clear a previous manual place on the AVI event.
      const evAvi = eventsDoc.events.find((e) => e.eventKey === '2016/2016_08_Lyon')!;
      evAvi.lat = null;
      evAvi.lon = null;
      evAvi.city = null;
      evAvi.country = null;

      writeFileSync(eventPlacesPath, JSON.stringify(eventsDoc, null, 2));

      const r4 = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        resume: true,
      });
      expect(r4).toMatchObject({ skippedExisting: 5, imported: 0, updatedMetadata: 4, failed: 0 });

      // Derived files untouched (same inode & mtime).
      expect(statSync(storage.abs(p2.thumb_path as string)).mtimeMs).toBe(p2ThumbStatBefore.mtimeMs);
      expect(statSync(storage.abs(p2.display_path as string)).mtimeMs).toBe(p2DispStatBefore.mtimeMs);
      expect(statSync(storage.abs(p2.display_path as string)).ino).toBe(p2DispStatBefore.ino);

      const p1After = db.prepare('SELECT * FROM media WHERE id = ?').get(p1.id) as Record<string, unknown>;
      expect(p1After).toMatchObject({
        location_source: 'exif',
        place_city: 'Lisbon',
        place_country: 'Portugal',
        event_name: 'Séjour Lisbonne',
        is_home: 1,
      });
      expect(p1After.lat as number).toBeCloseTo(38.7223, 3);

      const p2After = db.prepare('SELECT * FROM media WHERE id = ?').get(p2.id) as Record<string, unknown>;
      expect(p2After).toMatchObject({
        lat: 48.8566,
        lon: 2.3522,
        location_source: 'manual',
        place_city: 'Quartier Custom',
        place_country: 'Pays Custom',
        place_region: 'Île-de-France',
        event_name: 'Événement Modifié',
        is_home: 1,
        game_eligible: 1,
      });

      const p3After = db.prepare('SELECT * FROM media WHERE id = ?').get(p3.id) as Record<string, unknown>;
      expect(p3After).toMatchObject({
        lat: 43.7102,
        lon: 7.262,
        location_source: 'manual',
        place_city: 'Nice',
        place_country: 'France',
        game_eligible: 0,
      });

      // A place the owner gave one photo beats a wrong camera GPS.
      const nice = { lat: 43.7102, lon: 7.262, city: 'Nice', country: 'France' };
      writeFileSync(path.join(dataDir, 'review-notes.json'), JSON.stringify({ family: '', photos: { [p1.id as string]: { place: nice } } }));
      await importNas({ mediaRoot, storage, db, manifestPath, eventPlacesPath, resume: true });
      expect(db.prepare('SELECT * FROM media WHERE id = ?').get(p1.id)).toMatchObject({ location_source: 'manual', place_city: 'Nice', lat: 43.7102 });

      // Once the owner sets the event's year, the doubtful date no longer matters.
      evCheck.year = 2015;
      writeFileSync(eventPlacesPath, JSON.stringify(eventsDoc, null, 2));
      await importNas({ mediaRoot, storage, db, manifestPath, eventPlacesPath, resume: true });
      const p3WithYear = db.prepare('SELECT taken_at, game_eligible FROM media WHERE id = ?').get(p3.id) as Record<string, unknown>;
      expect(p3WithYear.game_eligible).toBe(1);
      expect(p3WithYear.taken_at).toMatch(/^2015/);

      const v1 = rows.find((r) => r.original_name === 'v1.avi')!;
      const v1After = db.prepare('SELECT * FROM media WHERE id = ?').get(v1.id) as Record<string, unknown>;
      expect(v1After).toMatchObject({
        lat: null,
        lon: null,
        location_source: null,
        place_city: null,
        place_country: null,
      });
    } finally {
      db.close();
      chmodSync(mediaRoot, 0o755);
    }
  }, 30_000);

  it('continues past missing/escaping pre-scan rows, validates event-places coords, dedupes manifest, cleans .part, and preserves ready rows on failure', async () => {
    const mediaRoot = makeTemp('pp-resilience-nas-');
    const outside = makeTemp('pp-resilience-outside-');
    const dataDir = makeTemp('pp-resilience-data-');

    mkdirSync(path.join(mediaRoot, 'Photos/2018/01/01'), { recursive: true });
    mkdirSync(path.join(mediaRoot, 'Unsorted/No-date/Photos'), { recursive: true });
    writeFileSync(path.join(outside, 'secret.jpg'), readFileSync(path.join(fixtures, 'photo-lisbon.jpg')));
    symlinkSync(path.join(outside, 'secret.jpg'), path.join(mediaRoot, 'Photos/2018/01/01/escape.jpg'));

    // Valid photo with date-only CSV + duplicate row + NaN CSV size.
    writeFileSync(path.join(mediaRoot, 'Photos/2018/01/01/good.jpg'), readFileSync(path.join(fixtures, 'photo-no-gps.jpg')));
    // Photo with EXIF DateTimeOriginal under Unsorted/No-date and empty CSV date -> must get taken_at = null.
    writeFileSync(path.join(mediaRoot, 'Unsorted/No-date/Photos/nodate.jpg'), readFileSync(path.join(fixtures, 'photo-lisbon.jpg')));
    // Corrupt file that fails sharp conversion -> must clean up *.part files.
    writeFileSync(path.join(mediaRoot, 'Photos/2018/01/01/corrupt.jpg'), Buffer.from('not-a-jpeg'));

    const manifestPath = path.join(mediaRoot, 'manifest-images-2026-01-01.csv');
    writeFileSync(
      manifestPath,
      [
        'old_path,new_path,date_taken,date_source,kind,size,flag',
        'Root/2018/2018_01_Missing/missing.jpg,Root/Photos/2018/01/01/missing.jpg,2018-01-01,meta:DateTimeOriginal,photo,100,',
        'Root/2018/2018_01_Escape/escape.jpg,Root/Photos/2018/01/01/escape.jpg,2018-01-01,meta:DateTimeOriginal,photo,100,',
        'Root/2018/2018_01_Trav/x.jpg,Root/../../etc/passwd,2018-01-01,meta:DateTimeOriginal,photo,100,',
        'Root/2018/2018_01_Good/good.jpg,Root/Photos/2018/01/01/good.jpg,2018-01-01,fix:folder-name,photo,not-a-number,',
        'Root/2018/2018_01_Good/good.jpg,Root/Photos/2018/01/01/good.jpg,2018-01-01,fix:folder-name,photo,not-a-number,',
        'Root/2015/2015_01_NoDate/nodate.jpg,Root/Unsorted/No-date/Photos/nodate.jpg,,none,photo,0,',
        'Root/2018/2018_01_Bad/corrupt.jpg,Root/Photos/2018/01/01/corrupt.jpg,2018-01-01,meta:DateTimeOriginal,photo,10,',
      ].join('\n'),
    );

    const eventPlacesPath = path.join(dataDir, 'event-places.json');
    writeFileSync(
      eventPlacesPath,
      JSON.stringify({
        events: [
          { eventKey: '2018/2018_01_Good', eventName: 'Good Event', lat: '45.764', lon: '4.8357', city: 'Lyon', country: 'France' },
          { eventKey: '2018/2018_01_MissingLon', eventName: 'Missing Lon', lat: 45.764 },
          { eventKey: '2018/2018_01_OutOfRange', eventName: 'Out of Range', lat: 95, lon: 200 },
          { eventKey: '2018/2018_01_ZeroZero', eventName: 'Zero Zero', lat: 0, lon: 0 },
          { eventKey: '2015/2015_01_NoDate', eventName: 'Valid Place', lat: 48.8566, lon: 2.3522, city: 'Paris', country: 'France', isHome: false, gameEligible: false },
        ],
      }),
    );

    const storage = new Storage(dataDir);
    storage.init();
    const db = openDb(storage.dbFile);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);

    try {
      const logs: string[] = [];
      const res = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        log: (m) => logs.push(m),
      });

      // 3 pre-scan failures (missing, escaping symlink, traversal) + 1 corrupt conversion = 4 failed; 2 valid imported (duplicate good.jpg deduped).
      expect(res).toMatchObject({
        totalMatching: 6,
        imported: 2,
        failed: 4,
        invalidEventEntries: 4,
      });
      expect(logs.some((l) => l.includes('4 invalid coordinate entries ignored'))).toBe(true);
      expect(logs.filter((l) => l.startsWith('[fail]')).length).toBe(4);

      const good = db.prepare("SELECT * FROM media WHERE original_name = 'good.jpg'").get() as Record<string, unknown>;
      expect(good).toMatchObject({
        status: 'ready',
        taken_at: '2018-01-01',
        lat: null,
        lon: null,
        location_source: null,
      });
      expect((good.size as number) > 0).toBe(true);

      const nodate = db.prepare("SELECT * FROM media WHERE original_name = 'nodate.jpg'").get() as Record<string, unknown>;
      expect(nodate).toMatchObject({
        status: 'ready',
        taken_at: null,
        taken_subsec: null,
        game_eligible: 0,
      });

      // No leftover *.part files anywhere under corrupt derived dir.
      const corrupt = db.prepare("SELECT * FROM media WHERE original_name = 'corrupt.jpg'").get() as Record<string, unknown>;
      expect(corrupt.status).toBe('failed');
      const corruptDir = storage.derivedDirFor(corrupt.id as string);
      if (existsSync(corruptDir)) {
        expect(readdirSync(corruptDir).filter((f) => f.endsWith('.part'))).toEqual([]);
      }

      // --resume updates taken_at when CSV date_taken changes without re-converting.
      writeFileSync(
        manifestPath,
        readFileSync(manifestPath, 'utf8').replace(
          'Root/2018/2018_01_Good/good.jpg,Root/Photos/2018/01/01/good.jpg,2018-01-01,',
          'Root/2018/2018_01_Good/good.jpg,Root/Photos/2018/01/01/good.jpg,2019-03-04,',
        ),
      );
      const resResume = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
        resume: true,
      });
      expect(resResume.updatedMetadata).toBe(1);
      const goodAfter = db.prepare("SELECT taken_at FROM media WHERE id = ?").get(good.id) as { taken_at: string };
      expect(goodAfter.taken_at).toBe('2019-03-04');

      // Failure on a non-resume re-run must not wipe an existing ready row.
      writeFileSync(path.join(mediaRoot, 'Photos/2018/01/01/good.jpg'), Buffer.from('broken-now'));
      const resReimport = await importNas({
        mediaRoot,
        storage,
        db,
        manifestPath,
        eventPlacesPath,
      });
      expect(resReimport.failed).toBeGreaterThanOrEqual(1);
      const goodKept = db.prepare('SELECT status, thumb_path, display_path FROM media WHERE id = ?').get(good.id) as Record<string, unknown>;
      expect(goodKept.status).toBe('ready');
      expect(goodKept.thumb_path).toBeTruthy();
      expect(goodKept.display_path).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it.skipIf(!hasFfmpeg)('preserves aspect ratio on anamorphic video and strips chapters', async () => {
    const mediaRoot = makeTemp('pp-anamorphic-nas-');
    const dataDir = makeTemp('pp-anamorphic-data-');
    mkdirSync(path.join(mediaRoot, 'Videos/2010/01/01'), { recursive: true });
    const srcVid = path.join(mediaRoot, 'Videos/2010/01/01/wide.mp4');
    execFileSync(
      'ffmpeg',
      ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=720x576:rate=5:duration=1', '-vf', 'setsar=64/45', '-c:v', 'libx264', srcVid],
      { stdio: 'pipe' },
    );
    const manifestPath = path.join(mediaRoot, 'manifest-images-2026-01-01.csv');
    writeFileSync(
      manifestPath,
      'old_path,new_path,date_taken,date_source,kind,size,flag\nRoot/2010/2010_01_Wide/wide.mp4,Root/Videos/2010/01/01/wide.mp4,2010-01-01,meta:CreateDate,video,0,\n',
    );
    const storage = new Storage(dataDir);
    storage.init();
    const db = openDb(storage.dbFile);
    try {
      const res = await importNas({ mediaRoot, storage, db, manifestPath });
      expect(res.imported).toBe(1);
      const row = db.prepare('SELECT display_path FROM media').get() as { display_path: string };
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'quiet', '-print_format', 'json', '-show_chapters', '-show_streams', storage.abs(row.display_path)],
          { encoding: 'utf8' },
        ),
      ) as { chapters: unknown[]; streams: { width: number; height: number; sample_aspect_ratio: string }[] };
      expect(probe.streams[0]).toMatchObject({ width: 1024, height: 576, sample_aspect_ratio: '1:1' });
      expect(probe.chapters).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('validates resolveTakenAt date-only and Unsorted/No-date rules, plus CLI arg parsing', () => {
    expect(resolveTakenAt('2015-07-14', null, null)).toEqual({ takenAt: '2015-07-14', takenSubsec: null });
    expect(resolveTakenAt('2015-07-14', '2015-07-14T18:30:00+01:00', '123')).toEqual({
      takenAt: '2015-07-14T18:30:00+01:00',
      takenSubsec: '123',
    });
    expect(resolveTakenAt('', '2015-07-14T18:30:00', '123', { noExifFallback: true })).toEqual({
      takenAt: null,
      takenSubsec: null,
    });
    // the event's year replaces a missing date or another year, and keeps a date within it
    const yearOnly = { takenAt: '2007', takenSubsec: null };
    expect(resolveTakenAt('', null, null, { noExifFallback: true, eventYear: 2007 })).toEqual(yearOnly);
    expect(resolveTakenAt('2004-01-01', '2004-01-01T03:12:49', '5', { eventYear: 2007 })).toEqual(yearOnly);
    expect(resolveTakenAt('2007-07-14', '2007-07-14T18:30:00', '123', { eventYear: 2007 })).toEqual({
      takenAt: '2007-07-14T18:30:00',
      takenSubsec: '123',
    });

    expect(parseCliArgs(['--limit=5', '--kind=photo', '--resume'], { valueFlags: ['--limit', '--kind'], booleanFlags: ['--resume'] })).toEqual({
      values: { '--limit': '5', '--kind': 'photo' },
      flags: new Set(['--resume']),
    });
    expect(() => parseCliArgs(['--unknown'], { valueFlags: ['--limit'] })).toThrow(/unknown option/);
    expect(() => parseCliArgs(['--limit'], { valueFlags: ['--limit'] })).toThrow(/missing value/);
    expect(() => parseCliArgs(['--limit='], { valueFlags: ['--limit'] })).toThrow(/missing value/);
    expect(() => parseCliArgs(['--resume=1'], { valueFlags: ['--limit'], booleanFlags: ['--resume'] })).toThrow(/does not take a value/);

    const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const badImport = spawnSync('npx', ['tsx', 'scripts/import-nas.ts', '--bogus'], {
      cwd: serverRoot,
      env: { ...process.env, MEDIA_ROOT: serverRoot },
      encoding: 'utf8',
    });
    expect(badImport.status).not.toBe(0);
    const missingExtract = spawnSync('npx', ['tsx', 'scripts/extract-events.ts', '--manifest'], {
      cwd: serverRoot,
      env: { ...process.env, MEDIA_ROOT: serverRoot },
      encoding: 'utf8',
    });
    expect(missingExtract.status).not.toBe(0);
  });
});
