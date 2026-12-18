import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  discoverCursorBinary,
  findOnPath,
  findZedRegistryCursor,
  zedDataDirs,
} from '../src/cursor-binary.js';
import { buildSpawnSpec } from '../src/proxy.js';

function writeExecutable(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n');
  chmodSync(filePath, 0o755);
  return filePath;
}

function writeZedCursor(dataDir, version, binaryName = 'cursor-agent') {
  const binary = join(
    dataDir,
    'external_agents',
    'registry',
    'cursor',
    `v_${version}_0123456789abcdef`,
    'dist-package',
    binaryName,
  );
  return writeExecutable(binary);
}

test('findOnPath finds executable cursor-agent entries only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-path-'));
  try {
    const binDir = join(dir, 'bin');
    const executable = writeExecutable(join(binDir, 'cursor-agent'));

    const notExecutableDir = join(dir, 'not-executable');
    mkdirSync(notExecutableDir, { recursive: true });
    writeFileSync(join(notExecutableDir, 'cursor-agent'), 'not executable');

    assert.equal(
      findOnPath('cursor-agent', { PATH: notExecutableDir }, 'linux'),
      null,
    );
    assert.equal(
      findOnPath('cursor-agent', { PATH: `${notExecutableDir}:${binDir}` }, 'linux'),
      executable,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverCursorBinary prefers explicit override, then PATH, local bin, and Zed registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-discover-'));
  try {
    const home = join(dir, 'home');
    const pathDir = join(dir, 'path-bin');
    const pathBinary = writeExecutable(join(pathDir, 'cursor-agent'));
    const localBinary = writeExecutable(join(home, '.local', 'bin', 'cursor-agent'));
    const zedBinary = writeZedCursor(join(home, '.local', 'share', 'zed'), '2026.12.15');
    writeZedCursor(join(home, '.local', 'share', 'zed'), '2026.12.14');

    const env = { HOME: home, PATH: pathDir };
    assert.deepEqual(
      discoverCursorBinary({ env, platform: 'linux', home }),
      { path: pathBinary, source: 'PATH' },
    );

    assert.deepEqual(
      discoverCursorBinary({ env: { HOME: home, PATH: '' }, platform: 'linux', home }),
      { path: localBinary, source: '~/.local/bin' },
    );

    rmSync(join(home, '.local', 'bin'), { recursive: true, force: true });

    const registry = findZedRegistryCursor({ env: { HOME: home }, platform: 'linux', home });
    assert.equal(registry?.version, '2026.12.15');
    assert.equal(registry?.path, zedBinary);
    assert.deepEqual(
      discoverCursorBinary({ env: { HOME: home, PATH: '' }, platform: 'linux', home }),
      { path: zedBinary, source: 'Zed ACP Registry 2026.12.15' },
    );

    assert.deepEqual(
      discoverCursorBinary({
        env: { HOME: home, PATH: pathDir, CURSOR_AGENT_BIN: '/custom/cursor' },
        platform: 'linux',
        home,
      }),
      { path: '/custom/cursor', source: 'CURSOR_AGENT_BIN' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverCursorBinary supports both agent (primary) and cursor-agent (legacy)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-agent-name-'));
  try {
    const home = join(dir, 'home');
    const pathDir = join(dir, 'path-bin');
    const agentBinary = writeExecutable(join(pathDir, 'agent'));
    const legacyBinary = writeExecutable(join(pathDir, 'cursor-agent'));

    assert.deepEqual(
      discoverCursorBinary({
        env: { HOME: home, PATH: pathDir },
        platform: 'linux',
        home,
      }),
      { path: agentBinary, source: 'PATH' },
    );

    rmSync(agentBinary);
    assert.deepEqual(
      discoverCursorBinary({
        env: { HOME: home, PATH: pathDir },
        platform: 'linux',
        home,
      }),
      { path: legacyBinary, source: 'PATH' },
    );

    rmSync(pathDir, { recursive: true, force: true });
    const localAgent = writeExecutable(join(home, '.local', 'bin', 'agent'));
    const localLegacy = writeExecutable(
      join(home, '.local', 'bin', 'cursor-agent'),
    );

    assert.deepEqual(
      discoverCursorBinary({
        env: { HOME: home, PATH: '' },
        platform: 'linux',
        home,
      }),
      { path: localAgent, source: '~/.local/bin' },
    );

    rmSync(localAgent);
    assert.deepEqual(
      discoverCursorBinary({
        env: { HOME: home, PATH: '' },
        platform: 'linux',
        home,
      }),
      { path: localLegacy, source: '~/.local/bin' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findZedRegistryCursor supports XDG_DATA_HOME, macOS, and Windows layouts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-acp-usage-zed-paths-'));
  try {
    const xdgRoot = join(dir, 'xdg');
    const xdgBinary = writeZedCursor(join(xdgRoot, 'zed'), '2026.12.16');
    assert.equal(
      findZedRegistryCursor({
        env: { HOME: join(dir, 'empty-home'), XDG_DATA_HOME: xdgRoot },
        platform: 'linux',
        home: join(dir, 'empty-home'),
      })?.path,
      xdgBinary,
    );

    const macHome = join(dir, 'mac-home');
    const macDataDir = join(macHome, 'Library', 'Application Support', 'Zed');
    const macBinary = writeZedCursor(macDataDir, '2026.12.16');
    assert.equal(
      findZedRegistryCursor({ env: { HOME: macHome }, platform: 'darwin', home: macHome })?.path,
      macBinary,
    );

    const winLocalAppData = join(dir, 'AppData', 'Local');
    const winBinary = writeZedCursor(
      join(winLocalAppData, 'Zed'),
      '2026.12.16',
      'cursor-agent.cmd',
    );
    assert.equal(
      findZedRegistryCursor({
        env: { HOME: join(dir, 'win-home'), LOCALAPPDATA: winLocalAppData },
        platform: 'win32',
        home: join(dir, 'win-home'),
      })?.path,
      winBinary,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zedDataDirs deduplicates paths and supports Flatpak', () => {
  const home = '/home/example';
  const dirs = zedDataDirs({
    env: { XDG_DATA_HOME: join(home, '.local', 'share') },
    platform: 'linux',
    home,
  });
  assert.deepEqual(dirs, [join(home, '.local', 'share', 'zed')]);

  assert.deepEqual(
    zedDataDirs({
      env: { FLATPAK_XDG_DATA_HOME: '/var/flatpak/data' },
      platform: 'linux',
      home,
    }).slice(0, 1),
    [join('/var/flatpak/data', 'zed')],
  );
});

test('buildSpawnSpec runs .cmd files through cmd.exe on Windows', () => {
  const windowsSpec = buildSpawnSpec(
    'C:\\Users\\demo\\Zed\\cursor-agent.cmd',
    ['acp'],
    {
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      platform: 'win32',
    },
  );
  assert.equal(windowsSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(windowsSpec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(windowsSpec.args[3], /cursor-agent\.cmd/);
  assert.equal(windowsSpec.windowsVerbatimArguments, true);

  assert.deepEqual(
    buildSpawnSpec('/usr/bin/cursor-agent', ['acp'], { platform: 'linux' }),
    {
      command: '/usr/bin/cursor-agent',
      args: ['acp'],
      windowsVerbatimArguments: false,
    },
  );
});
