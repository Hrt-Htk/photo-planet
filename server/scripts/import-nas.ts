import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { findManifestCsv, importNas, parseCliArgs } from '../src/media/nas.js';
import { Storage } from '../src/storage.js';

let parsed: ReturnType<typeof parseCliArgs>;
try {
  parsed = parseCliArgs(process.argv.slice(2), {
    valueFlags: ['--limit', '--kind', '--manifest', '--events'],
    booleanFlags: ['--resume'],
  });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

if (!config.mediaRoot) {
  console.error('MEDIA_ROOT is required');
  process.exit(1);
}

const limitRaw = parsed.values['--limit'];
const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
  console.error('--limit must be a positive integer');
  process.exit(1);
}

const kindRaw = parsed.values['--kind'] ?? 'all';
if (kindRaw !== 'photo' && kindRaw !== 'video' && kindRaw !== 'all') {
  console.error('--kind must be photo, video, or all');
  process.exit(1);
}

const resume = parsed.flags.has('--resume');
const manifestPath = findManifestCsv(config.mediaRoot, parsed.values['--manifest'] ?? process.env.MANIFEST_CSV);
const defaultEvents = path.join(config.dataDir, 'event-places.json');
const eventPlacesPath = parsed.values['--events'] ?? (existsSync(defaultEvents) ? defaultEvents : undefined);

const storage = new Storage(config.dataDir);
storage.init();
const db = openDb(storage.dbFile);

try {
  const summary = await importNas({
    mediaRoot: config.mediaRoot,
    storage,
    db,
    manifestPath,
    eventPlacesPath,
    limit,
    kind: kindRaw,
    resume,
    log: (msg) => console.log(msg),
  });
  console.log(JSON.stringify(summary));
  if (summary.failed > 0) process.exitCode = 1;
} finally {
  db.close();
}
