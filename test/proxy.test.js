import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import test from 'node:test';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const binPath = join(repoRoot, 'bin', 'cursor-acp-usage.js');
const fakeAgentPath = join(repoRoot, 'test', 'fixtures', 'fake-cursor-agent.mjs');
const SESSION_ID = '11111111-2222-4333-8444-555555555555';

function startProxy(configDir) {
  const child = spawn(
    process.execPath,
    [binPath, '--cursor-bin', fakeAgentPath, '--poll-ms', '25', '--debug'],
    {
      env: { ...process.env, CURSOR_CONFIG_DIR: configDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const messages = [];
  const stderr = [];

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    try {
      messages.push(JSON.parse(line));
    } catch {
      messages.push({ unparsed: line });
    }
  });
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()));

  const send = (message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const waitFor = (predicate, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const found = messages.find(predicate);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(
            new Error(
              `Timed out waiting for message. stderr:\n${stderr.join('')}\nmessages:\n${JSON.stringify(messages, null, 2)}`,
            ),
          );
        }
      }, 10);
    });

  return { child, messages, stderr, send, waitFor };
}

async function stopProxy(proxy) {
  proxy.child.kill('SIGTERM');
  await new Promise((resolve) => {
    if (proxy.child.exitCode !== null) return resolve();
    proxy.child.once('exit', resolve);
    setTimeout(() => {
      proxy.child.kill('SIGKILL');
      resolve();
    }, 2000).unref();
  });
}

test('proxy relays ACP and injects usage_update during and after a prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-proxy-'));
  const proxy = startProxy(dir);

  try {
    proxy.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'test', version: '0.0.1' },
      },
    });
    const init = await proxy.waitFor((message) => message.id === 1);
    assert.equal(init.result.protocolVersion, 1);

    proxy.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: dir, mcpServers: [] },
    });
    const newSession = await proxy.waitFor((message) => message.id === 2);
    assert.equal(newSession.result.sessionId, SESSION_ID);

    const initialUsage = await proxy.waitFor(
      (message) =>
        message.method === 'session/update' &&
        message.params?.sessionId === SESSION_ID &&
        message.params?.update?.sessionUpdate === 'usage_update' &&
        message.params?.update?.used === 100,
    );
    assert.equal(initialUsage.params.update.size, 1000);

    proxy.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: SESSION_ID,
        prompt: [{ type: 'text', text: 'hello' }],
      },
    });

    const interimUsage = await proxy.waitFor(
      (message) =>
        message.method === 'session/update' &&
        message.params?.sessionId === SESSION_ID &&
        message.params?.update?.sessionUpdate === 'usage_update' &&
        message.params?.update?.used === 150,
    );
    assert.equal(interimUsage.params.update.size, 1000);

    proxy.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'fake/complete',
      params: {},
    });

    const promptResponse = await proxy.waitFor((message) => message.id === 3);
    assert.equal(promptResponse.result.stopReason, 'end_turn');

    const finalUsage = await proxy.waitFor(
      (message) =>
        message.method === 'session/update' &&
        message.params?.sessionId === SESSION_ID &&
        message.params?.update?.sessionUpdate === 'usage_update' &&
        message.params?.update?.used === 250,
    );
    assert.equal(finalUsage.params.update.size, 1000);

    const responseIndex = proxy.messages.indexOf(promptResponse);
    const finalUsageIndex = proxy.messages.indexOf(finalUsage);
    assert.ok(
      responseIndex < finalUsageIndex,
      'usage_update should follow the session/prompt response',
    );
  } finally {
    await stopProxy(proxy);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy reports usage after session/load even though the response has no sessionId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-load-'));
  const first = startProxy(dir);

  try {
    first.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await first.waitFor((message) => message.id === 1);
    first.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: dir, mcpServers: [] },
    });
    await first.waitFor((message) => message.id === 2);
    first.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: SESSION_ID, prompt: [{ type: 'text', text: 'hi' }] },
    });
    await first.waitFor(
      (message) =>
        message.method === 'session/update' &&
        message.params?.sessionId === SESSION_ID &&
        message.params?.update?.sessionUpdate === 'usage_update' &&
        message.params?.update?.used === 150,
    );
    first.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'fake/complete',
      params: {},
    });
    await first.waitFor((message) => message.id === 3);
  } finally {
    await stopProxy(first);
  }

  const second = startProxy(dir);
  try {
    second.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await second.waitFor((message) => message.id === 1);
    second.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId: SESSION_ID, cwd: dir, mcpServers: [] },
    });
    const loadResponse = await second.waitFor((message) => message.id === 2);
    assert.equal(loadResponse.result.models.currentModelId, 'fake-model');

    const usage = await second.waitFor(
      (message) =>
        message.method === 'session/update' &&
        message.params?.sessionId === SESSION_ID &&
        message.params?.update?.sessionUpdate === 'usage_update' &&
        message.params?.update?.used === 250,
    );
    assert.equal(usage.params.update.size, 1000);

    assert.ok(
      second.messages.indexOf(loadResponse) < second.messages.indexOf(usage),
      'usage_update should follow the session/load response',
    );
  } finally {
    await stopProxy(second);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy injects parameterizedModelPicker for Zed initialize', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-picker-'));
  const proxy = startProxy(dir);

  try {
    proxy.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { _meta: { terminal_output: true } },
        clientInfo: { name: 'zed', version: '1.0.0' },
      },
    });
    await proxy.waitFor((message) => message.id === 1);

    proxy.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'fake/probe',
      params: {},
    });
    const probe = await proxy.waitFor((message) => message.id === 2);

    assert.equal(probe.result.capabilities._meta.parameterizedModelPicker, true);
    assert.equal(probe.result.capabilities._meta.terminal_output, true);
  } finally {
    await stopProxy(proxy);
    rmSync(dir, { recursive: true, force: true });
  }
});
