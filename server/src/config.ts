import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;

function numberFrom(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface Config {
  port: number;
  dataDir: string;
  mediaRoot: string | undefined;
  appPassword: string | undefined;
  sessionSecret: string;
  sessionSecretIsRandom: boolean;
  planetTitle: string;
  maxUploadMb: number;
  readOnlyMode: boolean;
  webDist: string;
  /** How long a running game waits for a player whose connection dropped (they switched app, locked the phone). */
  gameAwayMs: number;
  /** Set at image build time (the release tag), "dev" otherwise. */
  version: string;
}

/** The only place env vars are read. */
export const config: Config = {
  port: numberFrom(env.PORT, 3000),
  dataDir: path.resolve(env.DATA_DIR ?? './data'),
  mediaRoot: env.MEDIA_ROOT?.trim() ? path.resolve(env.MEDIA_ROOT.trim()) : undefined,
  appPassword: env.APP_PASSWORD || undefined,
  sessionSecret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
  sessionSecretIsRandom: !env.SESSION_SECRET,
  planetTitle: env.PLANET_TITLE?.trim() || 'Photo Planet',
  maxUploadMb: numberFrom(env.MAX_UPLOAD_MB, 500),
  readOnlyMode: env.READ_ONLY_MODE?.trim().toLowerCase() === 'true',
  // Built frontend; served in production only (in dev, Vite serves it).
  webDist: path.resolve(env.WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url))),
  gameAwayMs: 60_000,
  version: env.APP_VERSION || 'dev',
};
