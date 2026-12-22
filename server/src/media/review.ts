import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { Places, PlaceMatch } from '../geo/places.js';
import { Storage } from '../storage.js';
import { validLatLon } from './metadata.js';
import {
  DECISIONS_FILE,
  NOTES_FILE,
  readNotes,
  type EventPlacesFile,
  readDecisions,
  readGamePeople,
  summarizeEvents,
  writeJsonAtomic,
} from './nas.js';

const PAGE = fileURLToPath(new URL('../../scripts/review.html', import.meta.url));
const DISPLAY_TYPES: Record<string, string> = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' };

export interface ReviewOptions {
  dataDir: string;
  /** The address the server is bound to, accepted as a Host header. */
  host: string;
  mediaRoot: string | undefined;
  places: Places;
}

interface Request {
  at: number;
  chat: { who: 'family' | 'ai'; text: string }[];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The owner's temporary review page: set event places and decide on the
 * pre-filter's junk candidates. Not part of the app, and it has no login.
 */
export function reviewServer(opts: ReviewOptions): Server {
  const storage = new Storage(opts.dataDir);
  const db = new Database(storage.dbFile, { fileMustExist: true });
  const eventsFile = path.join(opts.dataDir, 'event-places.json');
  const prefilterFile = path.join(opts.dataDir, 'prefilter.json');
  const command = `MEDIA_ROOT=${opts.mediaRoot ? shellQuote(opts.mediaRoot) : '<library folder>'} DATA_DIR=${shellQuote(opts.dataDir)} npm run import-nas -w server -- --resume`;

  const eventThumbs = db.prepare(
    `SELECT id FROM media WHERE event_key = ? AND status = 'ready' AND thumb_path IS NOT NULL ORDER BY taken_at, id`,
  );
  const thumbPath = db.prepare('SELECT thumb_path FROM media WHERE id = ?');
  const displayPath = db.prepare('SELECT display_path FROM media WHERE id = ?');

  const readEvents = () => JSON.parse(readFileSync(eventsFile, 'utf8')) as EventPlacesFile;

  // Events still to do come first, the biggest at the top.
  function listEvents() {
    const events = readEvents()
      .events.sort((a, b) => Number(a.confirmed !== undefined) - Number(b.confirmed !== undefined) || b.count - a.count)
      .map((ev) => ({ ...ev, thumbs: (eventThumbs.all(ev.eventKey) as { id: string }[]).map((r) => r.id) }));
    return { events, command, ...readNotes(opts.dataDir) };
  }

  function readAnswers(): Record<string, Record<string, unknown>> {
    const file = path.join(opts.dataDir, 'suggestions.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>) : {};
  }

  // The model's answers, each with a place to use when it is reasonably sure.
  function listSuggestions() {
    const raw = readAnswers();
    const suggestions = Object.fromEntries(
      Object.entries(raw).filter(([, s]) => !s.error || s.asked).map(([eventKey, s]) => {
        const lat = Number(s.lat);
        const lon = Number(s.lon);
        const town = String(s.town ?? '');
        const country = String(s.country ?? '');
        // prefer the town list's position; the model's coordinates are rough
        const known = town ? opts.places.search(`${town}, ${country}`, 1)[0] : undefined;
        const near = known && Math.abs(known.lat - lat) < 2 && Math.abs(known.lon - lon) < 3;
        const place = near ? known : town && validLatLon(lat, lon) ? { name: town, country, lat, lon } : null;
        const sure = s.confidence === 'high' || s.confidence === 'medium';
        return [eventKey, {
          asked: Number(s.asked ?? 0),
          failed: Boolean(s.error),
          reply: String(s.reply ?? ''),
          confidence: String(s.confidence ?? ''),
          findings: String(s.findings ?? ''),
          question: String(s.question ?? ''),
          place: sure ? place : null,
        }];
      }),
    );
    return { suggestions };
  }

  // Put one event at the front of the model's queue.
  function ask(body: { eventKey?: unknown; message?: unknown }) {
    const { eventKey } = body;
    if (typeof eventKey !== 'string' || !readEvents().events.some((e) => e.eventKey === eventKey)) {
      throw new HttpError(404, 'unknown event');
    }
    const file = path.join(opts.dataDir, 'suggest-requests.json');
    const requests = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Request>) : {};
    const message = checkNote(body.message ?? '');
    const chat = requests[eventKey]?.chat ?? [];
    // the model's last answer joins the conversation before the next message
    const last = readAnswers()[eventKey];
    if (last?.reply && chat.at(-1)?.who === 'family') chat.push({ who: 'ai', text: String(last.reply) });
    if (message) chat.push({ who: 'family', text: message });
    const asked = Date.now();
    requests[eventKey] = { at: asked, chat };
    writeJsonAtomic(file, requests);
    return { asked, chat };
  }

  function checkPlace(place: PlaceMatch) {
    if (!validLatLon(place.lat, place.lon) || typeof place.name !== 'string' || typeof place.country !== 'string') {
      throw new HttpError(400, 'invalid place');
    }
  }

  function checkNote(note: unknown): string {
    if (typeof note !== 'string' || note.length > 2000) throw new HttpError(400, 'note must be text');
    return note.trim();
  }

  function saveFamily(body: { note?: unknown }) {
    const notes = readNotes(opts.dataDir);
    notes.family = checkNote(body.note);
    writeJsonAtomic(path.join(opts.dataDir, NOTES_FILE), notes);
    return { family: notes.family };
  }

  // A note and/or a place for some photos. An empty note leaves theirs alone.
  function savePhotos(body: { ids?: unknown; note?: unknown; place?: PlaceMatch | null }) {
    const { ids, place } = body;
    if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === 'string' && thumbPath.get(id))) {
      throw new HttpError(404, 'unknown item');
    }
    const note = checkNote(body.note ?? '');
    if (place) checkPlace(place);
    const notes = readNotes(opts.dataDir);
    for (const id of ids as string[]) {
      notes.photos[id] = {
        ...notes.photos[id],
        ...(note ? { note } : {}),
        ...(place ? { place: { lat: place.lat, lon: place.lon, city: place.name, country: place.country } } : {}),
      };
    }
    writeJsonAtomic(path.join(opts.dataDir, NOTES_FILE), notes);
    return { photos: notes.photos, command };
  }

  // Read, change and write without awaiting, so two saves can't overwrite each other.
  function saveEvent(body: { eventKey?: unknown; action?: unknown; isHome?: unknown; note?: unknown; place?: PlaceMatch | null }) {
    const file = readEvents();
    const ev = file.events.find((e) => e.eventKey === body.eventKey);
    if (!ev) throw new HttpError(404, 'unknown event');
    const { action, place, isHome } = body;
    if (action !== 'place' && action !== 'note' && action !== 'unknown' && action !== 'leave-out') {
      throw new HttpError(400, 'unknown action');
    }
    if (typeof isHome !== 'boolean') throw new HttpError(400, 'isHome must be true or false');
    if (action === 'place') {
      if (!place) throw new HttpError(400, 'invalid place');
      checkPlace(place);
      if (ev.lat !== place.lat || ev.lon !== place.lon) ev.region = null;
      Object.assign(ev, { lat: place.lat, lon: place.lon, city: place.name, country: place.country, matchStatus: 'matched' });
    }
    if (body.note !== undefined) ev.note = checkNote(body.note) || undefined;
    // a note alone decides nothing: the event stays to do
    if (action !== 'note') {
      ev.confirmed = action === 'place';
      ev.gameEligible = action !== 'leave-out';
      ev.needsReview = false;
    }
    ev.isHome = isHome;
    file.summary = summarizeEvents(file.events, file.summary.totalFiles);
    writeJsonAtomic(eventsFile, file);
    return { event: ev, command };
  }

  function listFlagged() {
    if (!existsSync(prefilterFile)) return { flagged: [] };
    const { flagged } = JSON.parse(readFileSync(prefilterFile, 'utf8')) as {
      flagged: { id: string; reason: string; score: number }[];
    };
    const decisions = readDecisions(opts.dataDir);
    return {
      flagged: flagged.filter((f) => thumbPath.get(f.id)).map((f) => ({ ...f, decision: decisions[f.id] ?? null })),
    };
  }

  function decide(body: { id?: unknown; decision?: unknown }) {
    const { id, decision } = body;
    if (decision !== 'exclude' && decision !== 'keep') throw new HttpError(400, 'decision must be exclude or keep');
    if (typeof id !== 'string' || !thumbPath.get(id)) throw new HttpError(404, 'unknown item');
    const decisions = readDecisions(opts.dataDir);
    // "keep" only undoes our own exclusion; it never overrides the folder and event rules.
    if (decision === 'exclude' || decisions[id] === 'exclude') {
      db.prepare('UPDATE media SET game_eligible = ? WHERE id = ?').run(decision === 'keep' && (readGamePeople(opts.dataDir)?.has(id) ?? true) ? 1 : 0, id);
    }
    decisions[id] = decision;
    writeJsonAtomic(path.join(opts.dataDir, DECISIONS_FILE), decisions);
    return { id, decision };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    // Refuse other host names, so a web page can't reach us by DNS rebinding.
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (hostname !== 'localhost' && hostname !== opts.host && !isIP(hostname)) throw new HttpError(403, 'bad host');

    const send = (type: string, data: string | Buffer) => {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(data);
    };
    const json = (value: unknown) => send('application/json', JSON.stringify(value));

    if (req.method === 'GET') {
      if (url.pathname === '/') return send('text/html; charset=utf-8', await readFile(PAGE));
      if (url.pathname === '/api/events') return json(listEvents());
      if (url.pathname === '/api/flagged') return json(listFlagged());
      if (url.pathname === '/api/suggestions') return json(listSuggestions());
      if (url.pathname === '/api/places') return json({ places: opts.places.search(url.searchParams.get('q') ?? '') });
      if (url.pathname.startsWith('/thumb/')) {
        const row = thumbPath.get(url.pathname.slice('/thumb/'.length)) as { thumb_path: string | null } | undefined;
        if (row?.thumb_path) return send('image/webp', await readFile(storage.abs(row.thumb_path)));
      }
      if (url.pathname.startsWith('/view/')) {
        const row = displayPath.get(url.pathname.slice('/view/'.length)) as { display_path: string | null } | undefined;
        const type = row?.display_path && DISPLAY_TYPES[path.extname(row.display_path)];
        if (type) return send(type, await readFile(storage.abs(row.display_path!)));
      }
    } else if (req.method === 'POST') {
      // A JSON content type can't be sent cross-origin without a preflight, which we never answer.
      if (req.headers['content-type'] !== 'application/json') throw new HttpError(415, 'JSON only');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (url.pathname === '/api/event') return json(saveEvent(body));
      if (url.pathname === '/api/decision') return json(decide(body));
      if (url.pathname === '/api/photos') return json(savePhotos(body));
      if (url.pathname === '/api/family') return json(saveFamily(body));
      if (url.pathname === '/api/ask') return json(ask(body));
    }
    throw new HttpError(404, 'not found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }));
    });
  });
  server.on('close', () => db.close());
  return server;
}
