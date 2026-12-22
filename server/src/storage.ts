import { mkdirSync } from 'node:fs';
import { realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export class InvalidExternalPathError extends Error {}

/**
 * Resolve a relative path inside `MEDIA_ROOT` strictly read-only, rejecting
 * `..`, absolute paths, null bytes, and symlinks that escape `mediaRoot`.
 */
export async function resolveMediaRootPath(
  mediaRoot: string,
  relPath: string,
): Promise<{ root: string; rel: string; abs: string }> {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new InvalidExternalPathError('chemin externe invalide');
  }
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    path.isAbsolute(normalized)
  ) {
    throw new InvalidExternalPathError('chemin externe invalide');
  }
  const realRoot = await realpath(mediaRoot);
  const candidate = path.resolve(realRoot, normalized);
  if (!candidate.startsWith(realRoot + path.sep)) {
    throw new InvalidExternalPathError('chemin externe hors racine');
  }
  const realTarget = await realpath(candidate);
  if (!realTarget.startsWith(realRoot + path.sep)) {
    throw new InvalidExternalPathError('lien symbolique hors racine');
  }
  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw Object.assign(new Error('fichier introuvable'), { code: 'ENOENT' });
  }
  return { root: realRoot, rel: path.relative(realRoot, realTarget), abs: realTarget };
}

/** Layout of DATA_DIR. Everything the app writes at runtime lives under here. */
export class Storage {
  readonly dbFile: string;
  readonly originalsDir: string;
  readonly derivedDir: string;
  readonly tmpDir: string;
  /** Copies removed as duplicates, kept for a while so the merge can be undone. */
  readonly trashDir: string;

  constructor(readonly root: string) {
    this.dbFile = path.join(root, 'photo-planet.db');
    this.originalsDir = path.join(root, 'originals');
    this.derivedDir = path.join(root, 'derived');
    this.tmpDir = path.join(root, 'tmp');
    this.trashDir = path.join(root, 'trash');
  }

  init(): void {
    for (const dir of [this.root, this.originalsDir, this.derivedDir, this.tmpDir, this.trashDir]) mkdirSync(dir, { recursive: true });
  }

  /** Absolute path for a path stored relative to DATA_DIR. */
  abs(rel: string): string {
    return path.join(this.root, rel);
  }

  originalRel(id: string, ext: string): string {
    return `originals/${id}.${ext}`;
  }

  derivedRel(id: string, file: string): string {
    return `derived/${id}/${file}`;
  }

  derivedDirFor(id: string): string {
    return path.join(this.derivedDir, id);
  }

  trashDirFor(id: string): string {
    return path.join(this.trashDir, id);
  }

  async removeItemFiles(id: string, originalRel: string, sourceKind: 'upload' | 'nas' = 'upload'): Promise<void> {
    if (sourceKind !== 'nas') await rm(this.abs(originalRel), { force: true });
    await rm(this.derivedDirFor(id), { recursive: true, force: true });
  }
}
