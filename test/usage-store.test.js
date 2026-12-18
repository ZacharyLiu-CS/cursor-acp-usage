import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { decodeTokenDetails } from '../src/protobuf.js';
import {
  parseStoreMetaValue,
  readSessionUsageSnapshot,
  readUsageSnapshotFromStore,
  resolveCursorConfigDir,
  resolveSessionStorePath,
} from '../src/usage-store.js';

function encodeVarint(value) {
  let current = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0n);
  return Buffer.from(bytes);
}

function fieldVarint(fieldNumber, value) {
  return Buffer.concat([encodeVarint(fieldNumber << 3), encodeVarint(value)]);
}

function fieldBytes(fieldNumber, value) {
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(value.length),
    value,
  ]);
}

function makeRootBlob(used, size) {
  const details = Buffer.concat([fieldVarint(1, used), fieldVarint(2, size)]);
  return Buffer.concat([fieldBytes(5, details)]);
}

function createStore(dbPath, { blobId = 'root-blob', used = 12345, size = 500000 } = {}) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB);
    `);
    const meta = Buffer.from(
      JSON.stringify({ schemaVersion: 1, latestRootBlobId: blobId }),
    ).toString('hex');
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('0', meta);
    db.prepare('INSERT OR REPLACE INTO blobs (id, data) VALUES (?, ?)').run(
      blobId,
      makeRootBlob(used, size),
    );
  } finally {
    db.close();
  }
  return dbPath;
}

test('resolveCursorConfigDir prefers CURSOR_CONFIG_DIR, then XDG_CONFIG_HOME', () => {
  assert.equal(resolveCursorConfigDir({ CURSOR_CONFIG_DIR: '/x/cursor' }), '/x/cursor');
  assert.equal(resolveCursorConfigDir({ XDG_CONFIG_HOME: '/x/config' }), '/x/config/cursor');
});

test('parseStoreMetaValue accepts hex JSON and plain JSON', () => {
  const object = { latestRootBlobId: 'abc' };
  const hex = Buffer.from(JSON.stringify(object)).toString('hex');
  assert.deepEqual(parseStoreMetaValue(hex), object);
  assert.deepEqual(parseStoreMetaValue(JSON.stringify(object)), object);
  assert.equal(parseStoreMetaValue('not-json'), null);
  assert.equal(parseStoreMetaValue(null), null);
});

test('readUsageSnapshotFromStore reads used and size from a session db', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-store-'));
  try {
    const dbPath = join(dir, 'store.db');
    createStore(dbPath, { used: 70223, size: 500000 });

    const snapshot = readUsageSnapshotFromStore(dbPath);
    assert.equal(snapshot?.blobId, 'root-blob');
    assert.deepEqual(snapshot?.usage, { used: 70223, size: 500000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readSessionUsageSnapshot respects CURSOR_CONFIG_DIR layout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-layout-'));
  try {
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const env = { CURSOR_CONFIG_DIR: dir };
    const dbPath = resolveSessionStorePath(sessionId, env);
    assert.equal(dbPath, join(dir, 'acp-sessions', sessionId, 'store.db'));
    createStore(dbPath, { used: 517373, size: 1000000 });

    const snapshot = readSessionUsageSnapshot(sessionId, env);
    assert.deepEqual(snapshot?.usage, { used: 517373, size: 1000000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readUsageSnapshotFromStore returns null for missing or corrupt stores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-corrupt-'));
  try {
    assert.equal(readUsageSnapshotFromStore(join(dir, 'missing.db')), null);

    const corruptPath = join(dir, 'corrupt.db');
    writeFileSync(corruptPath, 'not a sqlite database');
    assert.equal(readUsageSnapshotFromStore(corruptPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readSessionUsageSnapshot rejects path traversal session ids', () => {
  const env = { CURSOR_CONFIG_DIR: '/tmp/does-not-matter' };
  assert.equal(readSessionUsageSnapshot('../escape', env), null);
  assert.equal(readSessionUsageSnapshot('a/b', env), null);
  assert.equal(readSessionUsageSnapshot('', env), null);
});

test('decodeTokenDetails is exported for reuse', () => {
  assert.deepEqual(decodeTokenDetails(makeRootBlob(1, 2)), { used: 1, size: 2 });
});
