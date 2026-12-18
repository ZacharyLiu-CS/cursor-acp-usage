import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { decodeTokenDetails } from './protobuf.js';

async function loadSqlite() {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...args) {
    const message =
      typeof warning === 'string' ? warning : warning && warning.message;
    if (typeof message === 'string' && message.includes('SQLite is an experimental feature')) {
      return;
    }
    return originalEmitWarning.call(this, warning, ...args);
  };

  try {
    return await import('node:sqlite');
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

const { DatabaseSync } = await loadSqlite();

/**
 * Resolve Cursor's config directory using the same precedence as Cursor CLI.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveCursorConfigDir(env = process.env) {
  const explicit = env.CURSOR_CONFIG_DIR?.trim();
  if (explicit) return explicit;

  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, 'cursor');

  return join(homedir(), '.cursor');
}

/**
 * @param {string} sessionId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSessionStorePath(sessionId, env = process.env) {
  return join(resolveCursorConfigDir(env), 'acp-sessions', sessionId, 'store.db');
}

/**
 * The store's `meta` table value is a hex-encoded UTF-8 JSON object.
 * Accept plain JSON too so a future format change degrades gracefully.
 *
 * @param {unknown} rawValue
 * @returns {Record<string, unknown> | null}
 */
export function parseStoreMetaValue(rawValue) {
  if (rawValue === null || rawValue === undefined) return null;

  let text;
  if (typeof rawValue === 'string') {
    text = rawValue;
  } else if (rawValue instanceof Uint8Array) {
    text = Buffer.from(rawValue).toString('utf8');
  } else {
    return null;
  }

  text = text.trim();
  if (!text) return null;

  try {
    if (text.startsWith('{')) {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    }
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(text)) return null;
    const parsed = JSON.parse(Buffer.from(text, 'hex').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read the current context usage snapshot from an ACP session store.
 *
 * @param {string} dbPath
 * @returns {{ blobId: string, usage: { used: number, size: number } | null } | null}
 */
export function readUsageSnapshotFromStore(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 250');
    } catch {
      // The timeout is best-effort; a busy database is retried on the next poll.
    }

    const metaRow = db.prepare('SELECT value FROM meta LIMIT 1').get();
    const meta = parseStoreMetaValue(metaRow?.value);
    const blobId = meta?.latestRootBlobId;
    if (typeof blobId !== 'string' || !blobId) return null;

    const blobRow = db.prepare('SELECT data FROM blobs WHERE id = ?').get(blobId);
    if (!blobRow?.data) return null;

    const data =
      blobRow.data instanceof Uint8Array ? blobRow.data : new Uint8Array(blobRow.data);
    return { blobId, usage: decodeTokenDetails(data) };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * @param {string} sessionId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ blobId: string, usage: { used: number, size: number } | null } | null}
 */
export function readSessionUsageSnapshot(sessionId, env = process.env) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (
    sessionId === '.' ||
    sessionId === '..' ||
    sessionId.includes('/') ||
    sessionId.includes('\\')
  ) {
    return null;
  }
  return readUsageSnapshotFromStore(resolveSessionStorePath(sessionId, env));
}
