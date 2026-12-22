import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyCompress from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { config as envConfig, type Config } from './config.js';
import { registerAuth } from './auth.js';
import type { AppContext } from './context.js';
import { openDb } from './db.js';
import { registerGame } from './game/routes.js';
import { Places } from './geo/places.js';
import { Deduper } from './media/dedupe.js';
import { extractMetadata } from './media/metadata.js';
import { JobQueue } from './media/queue.js';
import { MediaRepo } from './media/repo.js';
import { mediaRoutes } from './routes/media.js';
import { Storage } from './storage.js';

const MAP_FILES = new Set(['world.pmtiles', 'detail.pmtiles', 'terrain.pmtiles']);

export function buildApp(overrides: Partial<Config> = {}) {
  const config: Config = { ...envConfig, ...overrides };
  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test' && !process.env.VITEST,
    trustProxy: true,
  });

  const storage = new Storage(config.dataDir);
  storage.init();
  const db = openDb(storage.dbFile);
  const repo = new MediaRepo(db);
  const deduper = new Deduper(db, repo, storage, app.log, async (row) => {
    if (row.source_kind === 'nas') return null;
    const meta = await extractMetadata(storage.abs(row.original_path), row.kind);
    return meta.takenSubsec;
  });
  const queue = new JobQueue(repo, storage, app.log, deduper);
  const ctx: AppContext = {
    config,
    db,
    storage,
    repo,
    extractMetadata,
    queue,
    deduper,
    places: (() => {
      let loaded: Places | null = null;
      return () => (loaded ??= Places.load());
    })(),
    onIngested: (row) => queue.enqueue(row.id),
  };
  const purge = () =>
    deduper.purgeExpired().catch((err: Error) => app.log.error(`purging old duplicates failed: ${err.message}`));
  let purgeTimer: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    await deduper.recover();
    queue.resume();
    void purge();
    purgeTimer = setInterval(() => void purge(), 6 * 3600_000).unref();
    // warm the place-name index so the first page load isn't the one waiting
    if (!config.readOnlyMode && process.env.NODE_ENV !== 'test' && !process.env.VITEST) setImmediate(() => ctx.places());
  });
  app.addHook('onClose', async () => {
    clearInterval(purgeTimer);
    await queue.stop();
    db.close();
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
  });
  // Close upgrade sockets rejected in onRequest before @fastify/websocket sets req.ws.
  app.addHook('onResponse', (req, _reply, done) => {
    if (req.raw.headers.upgrade && !req.ws) req.raw.socket?.end();
    done();
  });

  app.register(fastifyCompress, { global: true });
  app.register(fastifyCookie, { secret: config.sessionSecret });
  registerAuth(app, config);
  app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });

  if (config.readOnlyMode) {
    app.addHook('onRequest', async (req, reply) => {
      const urlPath = req.url.split('?')[0]!;
      const isAuthPost = req.method === 'POST' && (urlPath === '/api/login' || urlPath === '/api/logout');
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !isAuthPost) {
        return reply.code(403).send({ error: 'mode lecture seule activé' });
      }
    });
  }

  app.setNotFoundHandler(async (_req, reply) => reply.code(404).send({ error: 'introuvable' }));
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    else app.log.warn(err.message);
    const error =
      status === 413
        ? 'fichier trop volumineux'
        : status === 415
          ? 'type de fichier non pris en charge'
          : status < 500
            ? 'requête invalide'
            : 'erreur du serveur';
    return reply.code(status).send({ error });
  });

  app.register(fastifyMultipart, {
    limits: { fileSize: Math.round(config.maxUploadMb * 1024 * 1024), files: 100, fields: 10 },
  });

  // Media files (with range support, for video seeking). `serve: false`: only via reply.sendFile.
  const mediaRoots =
    config.mediaRoot && config.mediaRoot !== storage.root ? [storage.root, config.mediaRoot] : storage.root;
  app.register(fastifyStatic, { root: mediaRoots, serve: false });

  app.get('/api/health', async () => ({ ok: true, version: config.version }));

  const hasMap = (name: string): boolean => {
    try {
      return statSync(path.join(storage.root, 'maps', name)).isFile();
    } catch {
      return false;
    }
  };

  app.get('/api/config', async (req) => ({
    title: config.planetTitle,
    authRequired: Boolean(config.appPassword),
    authenticated: req.authed,
    maxUploadMb: config.maxUploadMb,
    readOnly: config.readOnlyMode,
    maps: {
      world: hasMap('world.pmtiles'),
      detail: hasMap('detail.pmtiles'),
      terrain: hasMap('terrain.pmtiles'),
    },
  }));

  app.register(async (scope) => mediaRoutes(scope, ctx));
  app.register(async (scope) => {
    registerGame(scope, ctx);
  });

  // Optional vector/terrain PMTiles under DATA_DIR/maps with HTTP Range support.
  app.get<{ Params: { name: string } }>('/maps/:name', async (req, reply) => {
    const { name } = req.params;
    if (!MAP_FILES.has(name)) {
      return reply.code(404).send({ error: 'introuvable' });
    }
    const mapsDir = path.join(storage.root, 'maps');
    const target = path.join(mapsDir, name);
    try {
      if (!statSync(target).isFile()) return reply.code(404).send({ error: 'introuvable' });
    } catch {
      return reply.code(404).send({ error: 'introuvable' });
    }
    return reply
      .type('application/octet-stream')
      .header('cache-control', 'public, max-age=86400, must-revalidate')
      .sendFile(`maps/${name}`, storage.root, { cacheControl: false });
  });

  const indexFile = path.join(config.webDist, 'index.html');
  if (existsSync(indexFile)) {
    // The page title is personalised server-side so tabs and link previews show it too.
    const index = readFileSync(indexFile, 'utf8').replace(
      /<title>[^<]*<\/title>/,
      `<title>${escapeHtml(config.planetTitle)}</title>`,
    );
    const sendIndex = async (_req: unknown, reply: import('fastify').FastifyReply) =>
      reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(index);
    app.get('/', sendIndex);
    app.get('/index.html', sendIndex);
    app.register(fastifyStatic, {
      root: config.webDist,
      decorateReply: false,
      index: false,
      allowedPath: (p) => p !== '/index.html',
      // hashed asset names: cache forever
      setHeaders: (res, file) => {
        if (file.includes(`${path.sep}assets${path.sep}`)) res.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
  }

  if (config.appPassword && config.sessionSecretIsRandom) {
    app.log.warn('APP_PASSWORD is set but SESSION_SECRET is not: everyone will be logged out on every restart');
  }

  return Object.assign(app, { ctx });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
