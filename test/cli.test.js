import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const binPath = join(repoRoot, 'bin', 'cursor-acp-usage.js');

test('--help prints usage', () => {
  const result = spawnSync(process.execPath, [binPath, '--help'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /cursor-acp-usage/);
  assert.match(result.stdout, /--cursor-bin/);
});

test('--version prints package version', () => {
  const result = spawnSync(process.execPath, [binPath, '--version'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('unknown options fail with exit code 2', () => {
  const result = spawnSync(process.execPath, [binPath, '--nope'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option/);
});

test('missing cursor binary reports a spawn error', () => {
  const result = spawnSync(
    process.execPath,
    [binPath, '--cursor-bin', '/nonexistent/cursor-agent-for-test'],
    { encoding: 'utf8', input: '' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to start/);
});

test('no discoverable cursor binary explains how to install Cursor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-no-binary-'));
  try {
    const result = spawnSync(process.execPath, [binPath], {
      encoding: 'utf8',
      input: '',
      env: {
        PATH: join(dir, 'empty-path'),
        HOME: join(dir, 'empty-home'),
        XDG_DATA_HOME: join(dir, 'empty-xdg'),
      },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Could not find Cursor CLI/);
    assert.match(result.stderr, /External Agents/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
