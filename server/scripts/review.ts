import { config } from '../src/config.js';
import { Places } from '../src/geo/places.js';
import { parseCliArgs } from '../src/media/nas.js';
import { reviewServer } from '../src/media/review.js';

let parsed: ReturnType<typeof parseCliArgs>;
try {
  parsed = parseCliArgs(process.argv.slice(2), { valueFlags: ['--host', '--port'] });
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const host = parsed.values['--host'] ?? '127.0.0.1';
const port = Number(parsed.values['--port'] ?? 8098);
if (!Number.isInteger(port) || port <= 0) {
  console.error('--port must be a positive integer');
  process.exit(1);
}

reviewServer({ dataDir: config.dataDir, host, mediaRoot: config.mediaRoot, places: Places.load() }).listen(
  port,
  host,
  () => console.log(`review page on http://${host.includes(':') ? `[${host}]` : host}:${port} (no login; Ctrl+C to stop)`),
);
