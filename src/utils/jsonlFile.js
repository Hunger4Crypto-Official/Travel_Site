import { closeSync, fsyncSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

const NEW_FILE_MODE = 0o600;

// Replaces a JSONL file in one step: the records go to a temporary sibling that
// is flushed to disk and then renamed over the target. A crash or a full disk
// part way through leaves the previous file intact instead of a truncated one.
// Stores that rewrite the file many times in a row pass flush: false to skip the
// wait for the disk; the swap itself is still atomic.
// Throws on failure; callers record the error the way they always have.
export function writeJsonlAtomic(filePath, records, { flush = true } = {}) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const body = records.map((record) => JSON.stringify(record)).join('\n');
  try {
    const fd = openSync(tempPath, 'w', modeOf(filePath));
    try {
      writeFileSync(fd, body ? `${body}\n` : '');
      if (flush) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

// Keep whatever permissions the operator gave the file; new files hold member
// data, so they start private to the service user.
function modeOf(filePath) {
  try {
    return statSync(filePath).mode & 0o777;
  } catch {
    return NEW_FILE_MODE;
  }
}
