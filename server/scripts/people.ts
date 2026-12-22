/**
 * Limits the game to photos and videos that show chosen people.
 *
 * Reads the people a user named or marked as favourites in an Immich server that scanned the same
 * library, and writes the matching media ids to DATA_DIR/game-people.json. Immich is only read.
 * Run `npm run import-nas -w server -- --resume` afterwards to apply it; delete the file to undo it.
 *
 *   --user <name>       Immich user who owns the library
 *   --library <dir>     the library folder as Immich sees it
 *   --frames <dir>      folder of video frames named <media id>_NNN.jpg, as Immich sees it
 *   --min-face <0..1>   smallest face height, as a share of the picture height (default 0.05)
 *   --related           also use photos of the same event or town, except in home towns
 *   --container <name>  Immich database container (default immich_postgres)
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { GAME_PEOPLE_FILE, parseCliArgs, writeJsonAtomic } from '../src/media/nas.js';
import { relatedIds } from '../src/media/people.js';
import { Storage } from '../src/storage.js';

const QUERY = `
  SET default_transaction_read_only = on;
  SELECT DISTINCT a."originalPath"
  FROM person p
  JOIN "user" u ON u.id = p."ownerId"
  JOIN asset_face f ON f."personGroupId" = p."personGroupId"
  JOIN asset a ON a.id = f."assetId"
  WHERE u.name = :'user' AND NOT p."isHidden" AND (p."isFavorite" OR trim(p.name) <> '')
    AND f."deletedAt" IS NULL AND f."isVisible" AND a."deletedAt" IS NULL
    AND f."boundingBoxY2" - f."boundingBoxY1" >= :'minface'::float * f."imageHeight";
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let values: ReturnType<typeof parseCliArgs>['values'];
let flags: ReturnType<typeof parseCliArgs>['flags'];
try {
  ({ values, flags } = parseCliArgs(process.argv.slice(2), {
    valueFlags: ['--user', '--library', '--frames', '--min-face', '--container'],
    booleanFlags: ['--related'],
  }));
} catch (err) {
  fail((err as Error).message);
}
const user = values['--user'];
const library = values['--library']?.replace(/\/+$/, '');
const frames = values['--frames']?.replace(/\/+$/, '');
const minFace = Number(values['--min-face'] ?? 0.05);
if (!user || !library) fail('--user and --library are required');
if (!(minFace >= 0 && minFace <= 1)) fail('--min-face must be between 0 and 1');

const out = execFileSync(
  'docker',
  [
    'exec', '-i', values['--container'] ?? 'immich_postgres',
    'sh', '-c', 'exec psql -qtA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"', 'psql',
    '-v', `user=${user}`, '-v', `minface=${minFace}`,
  ],
  { input: QUERY, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
);

const db = openDb(new Storage(config.dataDir).dbFile);
const byPath = db.prepare('SELECT id FROM media WHERE original_path = ?').pluck();
const byId = db.prepare('SELECT id FROM media WHERE id = ?').pluck();
const ids = new Set<string>();
let unknown = 0;
for (const file of out.split('\n').filter(Boolean)) {
  let id: unknown;
  if (frames && file.startsWith(`${frames}/`)) id = byId.get(path.posix.basename(file).replace(/_\d+\.\w+$/, ''));
  else if (file.startsWith(`${library}/`)) id = byPath.get(file.slice(library.length + 1));
  else continue;
  if (typeof id === 'string') ids.add(id);
  else unknown++;
}
const related = flags.has('--related') ? relatedIds(db, ids) : [];
db.close();

if (ids.size === 0) fail('no photo or video matches: check --user, --library and the people in Immich');
writeJsonAtomic(path.join(config.dataDir, GAME_PEOPLE_FILE), { ids: [...ids, ...related].sort() });
console.log(`${ids.size} photos and videos show a chosen person (${unknown} files not in the album)`);
if (flags.has('--related')) console.log(`${related.length} more from the same events and towns`);
