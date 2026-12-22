import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { ingest, UploadError } from '../media/ingest.js';
import { toItem as rowToItem, type MediaRow } from '../media/types.js';
import { InvalidExternalPathError, resolveMediaRootPath } from '../storage.js';

export function mediaRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { repo, storage } = ctx;
  const toItem = (row: MediaRow) =>
    rowToItem(
      row,
      row.place_city !== null || row.place_country !== null || row.source_kind === 'nas'
        ? undefined
        : (lat, lon) => ctx.places().lookup(lat, lon),
    );

  // `merges`: copies recently removed as duplicates, so the uploader's page can offer an undo.
  app.get('/api/media', async () => ({ items: repo.list().map(toItem), merges: ctx.deduper.recent() }));

  // Undo duplicate merges: the removed copies come back as they were.
  app.post<{ Body: { ids?: unknown } }>('/api/merges/undo', async (req, reply) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((i) => Number.isInteger(i))) {
      return reply.code(400).send({ error: "ids doit être une liste non vide d'identifiants de fusion" });
    }
    const { items, undone } = await ctx.deduper.undo(ids as number[]);
    if (undone === 0) return reply.code(404).send({ error: 'rien à annuler (le délai a peut-être expiré)' });
    return { items: items.map(toItem), undone };
  });

  app.get<{ Params: { id: string } }>('/api/media/:id', async (req, reply) => {
    const row = repo.get(req.params.id);
    if (!row) return reply.code(404).send({ error: 'introuvable' });
    return { item: toItem(row) };
  });

  app.post('/api/media', async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ error: 'requête multipart/form-data attendue' });
    const results: { name: string; item?: ReturnType<typeof rowToItem>; duplicate?: boolean; error?: string }[] = [];
    let worstStatus = 0;
    for await (const part of req.files()) {
      try {
        const { row, duplicate } = await ingest(
          { storage, repo, extractMetadata: ctx.extractMetadata, onIngested: ctx.onIngested },
          { filename: part.filename, mimetype: part.mimetype, stream: part.file },
        );
        results.push({ name: part.filename, item: toItem(row), duplicate });
      } catch (err) {
        if (!(err instanceof UploadError)) throw err;
        worstStatus = Math.max(worstStatus, err.statusCode);
        results.push({ name: part.filename, error: err.message });
      }
    }
    if (results.length === 0) return reply.code(400).send({ error: 'aucun fichier' });
    // A single failed file gets a proper error status; batches report per file.
    const status = results.length === 1 && results[0]!.error ? worstStatus : 201;
    return reply.code(status).send({ results });
  });

  // Search towns by name (for placing photos by typing).
  app.get<{ Querystring: { q?: string } }>('/api/places', async (req, reply) => {
    const q = (req.query.q ?? '').slice(0, 100);
    if (!q.trim()) return reply.code(400).send({ error: 'q est requis' });
    return { places: ctx.places().search(q) };
  });

  // Set (or clear) the location of several items at once.
  app.patch<{ Body: { ids?: unknown; lat?: unknown; lon?: unknown } }>('/api/media', async (req, reply) => {
    const { ids, lat, lon } = req.body ?? {};
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((i) => typeof i === 'string')) {
      return reply.code(400).send({ error: "ids doit être une liste non vide d'identifiants" });
    }
    const loc = parseLocation(lat, lon);
    if (!loc) return reply.code(400).send({ error: 'lat et lon doivent être deux nombres valides, ou tous deux null' });
    const rows = (ids as string[]).map((id) => repo.get(id));
    if (rows.some((r) => !r)) return reply.code(404).send({ error: 'introuvable' });
    ctx.db.transaction(() => {
      for (const row of rows) repo.setLocation(row!.id, loc.lat, loc.lon, loc.lat === null ? null : 'manual');
    })();
    return { items: rows.map((r) => toItem(repo.get(r!.id)!)) };
  });

  app.patch<{ Params: { id: string }; Body: { lat?: unknown; lon?: unknown } }>(
    '/api/media/:id',
    async (req, reply) => {
      const row = repo.get(req.params.id);
      if (!row) return reply.code(404).send({ error: 'introuvable' });
      const loc = parseLocation(req.body?.lat, req.body?.lon);
      if (!loc) return reply.code(400).send({ error: 'lat et lon doivent être deux nombres valides, ou tous deux null' });
      repo.setLocation(row.id, loc.lat, loc.lon, loc.lat === null ? null : 'manual');
      return { item: toItem(repo.get(row.id)!) };
    },
  );

  // Delete several items (and their files) at once.
  app.delete<{ Body: { ids?: unknown } }>('/api/media', async (req, reply) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((i) => typeof i === 'string')) {
      return reply.code(400).send({ error: "ids doit être une liste non vide d'identifiants" });
    }
    const rows = (ids as string[]).map((id) => repo.get(id));
    if (rows.some((r) => !r)) return reply.code(404).send({ error: 'introuvable' });
    ctx.db.transaction(() => {
      for (const row of rows) repo.delete(row!.id);
    })();
    for (const row of rows) {
      await storage.removeItemFiles(row!.id, row!.original_path, row!.source_kind);
      await ctx.deduper.forget(row!.id);
    }
    return { deleted: rows.length };
  });

  app.delete<{ Params: { id: string } }>('/api/media/:id', async (req, reply) => {
    const row = repo.get(req.params.id);
    if (!row) return reply.code(404).send({ error: 'introuvable' });
    repo.delete(row.id);
    await storage.removeItemFiles(row.id, row.original_path, row.source_kind);
    await ctx.deduper.forget(row.id);
    return reply.code(204).send();
  });

  // ---- files ----

  const cache = 'private, max-age=86400';

  app.get<{ Params: { id: string } }>('/media/:id/thumb', async (req, reply) => {
    const row = repo.get(req.params.id);
    if (!row?.thumb_path) return reply.code(404).send({ error: 'introuvable' });
    return reply.header('cache-control', cache).sendFile(row.thumb_path, storage.root);
  });

  app.get<{ Params: { id: string } }>('/media/:id/display', async (req, reply) => {
    const row = repo.get(req.params.id);
    if (!row) return reply.code(404).send({ error: 'introuvable' });
    if (row.source_kind === 'nas') {
      if (!row.display_path) return reply.code(404).send({ error: 'introuvable' });
      return reply.header('cache-control', cache).sendFile(row.display_path, storage.root);
    }
    return reply.header('cache-control', cache).sendFile(row.display_path ?? row.original_path, storage.root);
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>(
    '/media/:id/original',
    async (req, reply) => {
      const row = repo.get(req.params.id);
      if (!row) return reply.code(404).send({ error: 'introuvable' });
      let fileRel = row.original_path;
      let fileRoot = storage.root;
      if (row.source_kind === 'nas') {
        if (!ctx.config.mediaRoot) return reply.code(404).send({ error: 'introuvable' });
        try {
          const resolved = await resolveMediaRootPath(ctx.config.mediaRoot, row.original_path);
          fileRel = resolved.rel;
          fileRoot = resolved.root;
        } catch (err) {
          if (err instanceof InvalidExternalPathError) return reply.code(403).send({ error: 'chemin invalide' });
          if ((err as { code?: string }).code === 'ENOENT') return reply.code(404).send({ error: 'introuvable' });
          throw err;
        }
      }
      if (req.query.download !== undefined) {
        const safe = row.original_name.replace(/["\\\r\n]/g, '_');
        reply.header(
          'content-disposition',
          `attachment; filename="${safe.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
        );
      }
      return reply.header('cache-control', cache).type(row.mime).sendFile(fileRel, fileRoot);
    },
  );
}

/** Both numbers in range (a manual location), or both null (unplace). */
function parseLocation(lat: unknown, lon: unknown): { lat: number | null; lon: number | null } | null {
  if (lat === null && lon === null) return { lat: null, lon: null };
  if (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  ) {
    return { lat, lon };
  }
  return null;
}
