import path from 'node:path';
import { config } from '../src/config.js';
import { extractEvents, findManifestCsv, parseCliArgs } from '../src/media/nas.js';

let parsed: ReturnType<typeof parseCliArgs>;
try {
  parsed = parseCliArgs(process.argv.slice(2), {
    valueFlags: ['--media-root', '--manifest', '--out'],
  });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const mediaRoot = config.mediaRoot ?? (parsed.values['--media-root'] ? path.resolve(parsed.values['--media-root']) : undefined);
const explicitManifest = parsed.values['--manifest'] ?? process.env.MANIFEST_CSV;
const outFile = path.resolve(parsed.values['--out'] ?? path.join(config.dataDir, 'event-places.json'));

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
