#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';

const configDir = process.env.CURSOR_CONFIG_DIR;
if (!configDir) {
  process.stderr.write('fake-cursor-agent: CURSOR_CONFIG_DIR is required\n');
  process.exit(2);
}

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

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

function varintField(fieldNumber, value) {
  return Buffer.concat([encodeVarint(fieldNumber << 3), encodeVarint(value)]);
}

function bytesField(fieldNumber, value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(data.length),
    data,
  ]);
}

function buildRootBlob(used, max) {
  const tokenDetails = Buffer.concat([
    varintField(1, used),
    varintField(2, max),
    bytesField(3, Buffer.from([0x08, 0x01])),
  ]);
  return Buffer.concat([
    bytesField(1, Buffer.alloc(32, 0xab)),
    bytesField(5, tokenDetails),
    bytesField(9, Buffer.from('file:///fake')),
  ]);
}

function writeUsage(sessionId, used, max) {
  const sessionDir = join(configDir, 'acp-sessions', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const db = new DatabaseSync(join(sessionDir, 'store.db'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB);
    `);
    const blobId = `root-${used}-${max}`;
    const blob = buildRootBlob(used, max);
    const meta = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        agentId: sessionId,
        latestRootBlobId: blobId,
        name: 'fake cursor session',
      }),
    ).toString('hex');
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('0', meta);
    db.prepare('INSERT OR REPLACE INTO blobs (id, data) VALUES (?, ?)').run(blobId, blob);
  } finally {
    db.close();
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

const models = {
  currentModelId: 'fake-model',
  availableModels: [{ modelId: 'fake-model', name: 'Fake Model' }],
};
const modes = {
  currentModeId: 'agent',
  availableModes: [{ id: 'agent', name: 'Agent' }],
};
let lastInitializeParams = null;
const pendingPrompts = new Map();

function handle(message) {
  if (typeof message.method !== 'string') return;

  switch (message.method) {
    case 'initialize':
      lastInitializeParams = message.params;
      respond(message.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
      });
      return;

    case 'session/new':
      writeUsage(SESSION_ID, 100, 1000);
      respond(message.id, {
        sessionId: SESSION_ID,
        modes,
        models,
        configOptions: [],
      });
      return;

    case 'session/load':
      writeUsage(message.params.sessionId, 250, 1000);
      respond(message.id, { modes, models, configOptions: [] });
      return;

    case 'session/prompt': {
      const sessionId = message.params.sessionId;
      writeUsage(sessionId, 150, 1000);
      pendingPrompts.set(message.id, { id: message.id, sessionId });
      return;
    }

    case 'fake/complete': {
      const pending = pendingPrompts.values().next().value;
      if (!pending) {
        if (message.id !== undefined) respond(message.id, { ok: false });
        return;
      }
      pendingPrompts.delete(pending.id);
      writeUsage(pending.sessionId, 250, 1000);
      respond(pending.id, { stopReason: 'end_turn' });
      if (message.id !== undefined) respond(message.id, { ok: true });
      return;
    }

    case 'fake/probe': {
      respond(message.id, {
        capabilities: lastInitializeParams?.clientCapabilities ?? null,
      });
      return;
    }

    case 'session/cancel':
      return;

    default:
      if (message.id !== undefined) respond(message.id, {});
  }
}

const decoder = new StringDecoder('utf8');
let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += decoder.write(chunk);
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      process.stderr.write(`fake-cursor-agent: ${error.message}\n`);
    }
  }
});
