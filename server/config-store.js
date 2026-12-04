// File access for the Gate config: revisions, a write lock, atomic replace
// with backup. Knows nothing about HTTP.
import { createHash, randomBytes } from 'node:crypto';
import {
  readFile, writeFile, rename, unlink, copyFile, open, realpath, stat, chmod,
} from 'node:fs/promises';
import path from 'node:path';

export const ABSENT_REVISION = 'absent';

/** Revision identifier for file contents (null = file does not exist). */
export function revisionOf(text) {
  if (text == null) return ABSENT_REVISION;
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export class ConfigStore {
  #lock = Promise.resolve();

  /**
   * @param {string} filePath  Gate config file to manage.
   * @param {{ backup?: boolean }} [options]  backup: copy the previous file to `<file>.bak` before overwriting.
   */
  constructor(filePath, { backup = true } = {}) {
    this.path = path.resolve(filePath);
    this.backup = backup;
  }

  get backupPath() {
    return this.backup ? `${this.path}.bak` : null;
  }

  /** Read the current file: { exists, text, revision }. */
  async read() {
    try {
      const text = await readFile(this.path, 'utf8');
      return { exists: true, text, revision: revisionOf(text) };
    } catch (err) {
      if (err.code === 'ENOENT') return { exists: false, text: '', revision: ABSENT_REVISION };
      throw err;
    }
  }

  /**
   * Read-check-write under an exclusive lock. `fn(current)` receives the
   * result of read() and returns the new file text, or throws to abort.
   * Resolves to { revision, text, previous }.
   */
  update(fn) {
    const run = this.#lock.then(async () => {
      const current = await this.read();
      const text = await fn(current);
      await this.#write(text, current.exists);
      return { revision: revisionOf(text), text, previous: current };
    });
    this.#lock = run.catch(() => {});
    return run;
  }

  async #write(text, exists) {
    // Write through symlinks (e.g. config.yml -> /etc/gate/config.yml).
    let target = this.path;
    try {
      target = await realpath(this.path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    let mode = 0o644;
    if (exists) {
      mode = (await stat(target)).mode & 0o777;
      if (this.backup) await copyFile(target, `${target}.bak`);
    }

    // Atomic replace: write a temp file next to the target, then rename.
    const tmp = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    );
    try {
      const fh = await open(tmp, 'wx', mode);
      try {
        await fh.writeFile(text, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await chmod(tmp, mode);
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      // Renaming onto a single-file bind mount (Docker) or into a read-only
      // directory fails; fall back to rewriting the file in place.
      if (['EBUSY', 'EXDEV', 'EPERM', 'EACCES', 'EROFS'].includes(err.code)) {
        await writeFile(target, text, 'utf8');
      } else {
        throw err;
      }
    }
  }
}
