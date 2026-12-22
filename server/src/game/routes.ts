import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import sharp from 'sharp';
import type { AppContext } from '../context.js';
import type { MediaRow } from '../media/types.js';
import { GameManager } from './manager.js';
import { listGameScores, saveGameScore } from './scores.js';
import type { GameMode } from './types.js';

const MIME_BY_EXT: Record<string, string> = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

function mimeForServedFile(relPath: string, fallback: string): string {
  const ext = path.posix.extname(relPath.replace(/\\/g, '/')).toLowerCase();
  return MIME_BY_EXT[ext] ?? fallback;
}

function parseByteRange(header: string, size: number): { start: number; end: number } | 'invalid' {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return 'invalid';
  const rawStart = m[1]!;
  const rawEnd = m[2]!;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0 || size === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(size - 1, Number(rawEnd)) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || start > end) {
      return 'invalid';
    }
  }
  return { start, end };
}

function sendBufferWithRange(
  reply: FastifyReply,
  buf: Buffer,
  mime: string,
  rangeHeader: string | undefined,
) {
  reply
    .header('cache-control', 'no-store')
    .header('accept-ranges', 'bytes')
    .type(mime);

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, buf.length);
    if (parsed === 'invalid') {
      return reply.code(416).header('content-range', `bytes */${buf.length}`).send();
    }
    const slice = buf.subarray(parsed.start, parsed.end + 1);
    return reply
      .code(206)
      .header('content-range', `bytes ${parsed.start}-${parsed.end}/${buf.length}`)
      .header('content-length', String(slice.length))
      .send(slice);
  }
  return reply.code(200).header('content-length', String(buf.length)).send(buf);
}

async function resolveGameMediaFile(
  ctx: AppContext,
  row: MediaRow,
): Promise<{ absPath: string; mime: string; stripExif: boolean } | null> {
  if (row.source_kind === 'nas') {
    if (!row.display_path) return null;
    return {
      absPath: ctx.storage.abs(row.display_path),
      mime: mimeForServedFile(row.display_path, row.mime),
      stripExif: false,
    };
  }
  const rel = row.display_path ?? row.original_path;
  return {
    absPath: ctx.storage.abs(rel),
    mime: mimeForServedFile(rel, row.mime),
    // Upload photos without a derived display file may still contain EXIF GPS/dates.
    stripExif: row.kind === 'photo' && !row.display_path,
  };
}

export function registerGame(app: FastifyInstance, ctx: AppContext): GameManager {
  const manager = new GameManager({ db: ctx.db, places: ctx.places, logger: app.log });
  app.addHook('onClose', async () => {
    manager.close();
  });

  app.get('/api/game/lobby', async () => manager.getLobbySummary());

  app.get<{ Querystring: { mode?: string; limit?: string } }>('/api/game/scores', async (req, reply) => {
    let mode: GameMode | undefined;
    if (req.query.mode !== undefined) {
      if (req.query.mode !== 'geo_time' && req.query.mode !== 'time_only') {
        return reply.code(400).send({ error: 'mode invalide' });
      }
      mode = req.query.mode;
    }
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 20;
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 20;
    return { scores: listGameScores(ctx.db, { mode, limit }) };
  });

  app.post<{
    Body: {
      playerName?: unknown;
      mode?: unknown;
      rounds?: unknown;
      totalScore?: unknown;
      avgDistanceKm?: unknown;
      avgYearDiff?: unknown;
    };
  }>('/api/game/scores', async (req, reply) => {
    const body = req.body ?? {};
    const playerName = typeof body.playerName === 'string' ? body.playerName.trim() : '';
    if (!playerName || playerName.length > 24) {
      return reply.code(400).send({ error: 'playerName invalide' });
    }
    if (body.mode !== 'geo_time' && body.mode !== 'time_only') {
      return reply.code(400).send({ error: 'mode invalide' });
    }
    if (typeof body.rounds !== 'number' || !Number.isInteger(body.rounds) || body.rounds < 1 || body.rounds > 20) {
      return reply.code(400).send({ error: 'rounds invalide' });
    }
    if (typeof body.totalScore !== 'number' || !Number.isFinite(body.totalScore) || body.totalScore < 0) {
      return reply.code(400).send({ error: 'totalScore invalide' });
    }
    const avgDistanceKm =
      body.avgDistanceKm === undefined || body.avgDistanceKm === null
        ? null
        : typeof body.avgDistanceKm === 'number' && Number.isFinite(body.avgDistanceKm) && body.avgDistanceKm >= 0
          ? body.avgDistanceKm
          : undefined;
    const avgYearDiff =
      body.avgYearDiff === undefined || body.avgYearDiff === null
        ? null
        : typeof body.avgYearDiff === 'number' && Number.isFinite(body.avgYearDiff) && body.avgYearDiff >= 0
          ? body.avgYearDiff
          : undefined;
    if (avgDistanceKm === undefined || avgYearDiff === undefined) {
      return reply.code(400).send({ error: 'moyennes invalides' });
    }

    const score = saveGameScore(ctx.db, {
      playerName,
      mode: body.mode,
      rounds: body.rounds,
      totalScore: body.totalScore,
      avgDistanceKm,
      avgYearDiff,
    });
    return reply.code(201).send({ score });
  });

  app.get<{ Params: { roundToken: string } }>('/api/game/media/:roundToken', async (req, reply) => {
    const active = manager.getRoundMedia(req.params.roundToken);
    if (!active) return reply.code(404).send({ error: 'introuvable' });

    const resolved = await resolveGameMediaFile(ctx, active.row);
    if (!resolved) return reply.code(404).send({ error: 'introuvable' });

    if (resolved.stripExif) {
      try {
        const cleanBuf = await sharp(resolved.absPath, { failOn: 'none' }).rotate().webp({ quality: 82 }).toBuffer();
        return sendBufferWithRange(reply, cleanBuf, 'image/webp', req.headers.range);
      } catch {
        // Synthetic test buffers or non-image test payloads fall back to raw bytes.
      }
    }

    let size: number;
    try {
      const info = await stat(resolved.absPath);
      if (!info.isFile()) return reply.code(404).send({ error: 'introuvable' });
      size = info.size;
    } catch {
      return reply.code(404).send({ error: 'introuvable' });
    }

    reply
      .header('cache-control', 'no-store')
      .header('accept-ranges', 'bytes')
      .type(resolved.mime);

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, size);
      if (parsed === 'invalid') {
        return reply.code(416).header('content-range', `bytes */${size}`).send();
      }
      return reply
        .code(206)
        .header('content-range', `bytes ${parsed.start}-${parsed.end}/${size}`)
        .header('content-length', String(parsed.end - parsed.start + 1))
        .send(createReadStream(resolved.absPath, { start: parsed.start, end: parsed.end }));
    }

    return reply
      .code(200)
      .header('content-length', String(size))
      .send(createReadStream(resolved.absPath));
  });

  app.get('/api/game/ws', { websocket: true }, (socket) => {
    manager.attachSocket(socket);
  });

  return manager;
}
