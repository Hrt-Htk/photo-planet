import path from 'node:path';
import { config } from '../src/config.js';
import { extractEvents, findManifestCsv } from '../src/media/nas.js';

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const mediaRoot = config.mediaRoot ?? (argValue('--media-root') ? path.resolve(argValue('--media-root')!) : undefined);
const explicitManifest = argValue('--manifest') ?? process.env.MANIFEST_CSV;
const outFile = path.resolve(argValue('--out') ?? path.join(config.dataDir, 'event-places.json'));

if (!explicitManifest && !mediaRoot) {
  console.error('MEDIA_ROOT or MANIFEST_CSV is required');
  process.exit(1);
}

const manifestPath = findManifestCsv(mediaRoot ?? path.dirname(explicitManifest!), explicitManifest);
const result = await extractEvents({ manifestPath, outFile });

console.log(
  JSON.stringify({
    outFile,
    ...result.summary,
  }),
);
