import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function isExecutableFile(filePath, platform) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableExtensions(env, platform) {
  if (platform !== 'win32') return [''];
  const pathExt = env.PATHEXT?.trim() || '.EXE;.CMD;.BAT;.COM';
  return pathExt
    .split(';')
    .map((extension) => extension.trim())
    .filter(Boolean);
}

function compareVersions(left, right) {
  const leftParts = String(left)
    .split(/[._-]/)
    .map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = String(right)
    .split(/[._-]/)
    .map((part) => Number.parseInt(part, 10) || 0);

  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) return leftPart - rightPart;
  }
  return 0;
}

/**
 * Find a command in PATH without spawning a shell.
 *
 * @param {string} command
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string | null}
 */
export function findOnPath(command, env = process.env, platform = process.platform) {
  const pathValue =
    platform === 'win32'
      ? (env.PATH ?? env.Path ?? env.path ?? '')
      : (env.PATH ?? '');
  const separator = platform === 'win32' ? ';' : ':';
  const extensions = executableExtensions(env, platform);

  for (const rawDirectory of pathValue.split(separator)) {
    const directory = rawDirectory.trim().replace(/^"|"$/g, '');
    if (!directory) continue;

    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }

  return null;
}

/**
 * Directories where Zed stores downloaded registry agents.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [options]
 * @returns {string[]}
 */
export function zedDataDirs({
  env = process.env,
  platform = process.platform,
  home = env.HOME || homedir(),
} = {}) {
  const dirs = [];
  const add = (dir) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };

  if (platform === 'darwin') {
    add(join(home, 'Library', 'Application Support', 'Zed'));
    add(join(home, 'Library', 'Application Support', 'Zed Preview'));
    return dirs;
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    add(join(localAppData, 'Zed'));
    add(join(localAppData, 'Zed Preview'));
    return dirs;
  }

  const flatpak = env.FLATPAK_XDG_DATA_HOME?.trim();
  if (flatpak) add(join(flatpak, 'zed'));

  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) add(join(xdg, 'zed'));
  add(join(home, '.local', 'share', 'zed'));

  return dirs;
}

/**
 * Find the newest Cursor binary installed by Zed's ACP Registry.
 *
 * Zed extracts registry binaries under:
 *   <data_dir>/external_agents/registry/cursor/v_<version>_<hash>/dist-package
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [options]
 * @returns {{ path: string, version: string, mtimeMs: number, directory: string } | null}
 */
export function findZedRegistryCursor({
  env = process.env,
  platform = process.platform,
  home = env.HOME || homedir(),
} = {}) {
  const binaryNames =
    platform === 'win32'
      ? ['cursor-agent.cmd', 'cursor-agent.exe', 'cursor-agent']
      : ['cursor-agent'];
  const candidates = [];

  for (const dataDir of zedDataDirs({ env, platform, home })) {
    const registryDir = join(dataDir, 'external_agents', 'registry', 'cursor');
    let entries;
    try {
      entries = readdirSync(registryDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('v_')) continue;

      const versionMatch = entry.name.match(/^v_(\d{4}\.\d{2}\.\d{2})/);
      const version = versionMatch ? versionMatch[1] : entry.name.slice(2);
      const packageDir = join(registryDir, entry.name, 'dist-package');

      for (const binaryName of binaryNames) {
        const binaryPath = join(packageDir, binaryName);
        if (!isExecutableFile(binaryPath, platform)) continue;

        let mtimeMs = 0;
        try {
          mtimeMs = statSync(binaryPath).mtimeMs;
        } catch {
          // Keep mtime=0; version ordering still applies.
        }

        candidates.push({
          path: binaryPath,
          version,
          mtimeMs,
          directory: join(registryDir, entry.name),
        });
        break;
      }
    }
  }

  candidates.sort(
    (left, right) =>
      compareVersions(right.version, left.version) || right.mtimeMs - left.mtimeMs,
  );
  return candidates[0] ?? null;
}

/**
 * Resolve the Cursor CLI used by the proxy.
 *
 * Precedence:
 *   1. CURSOR_AGENT_BIN
 *   2. agent on PATH (Cursor CLI primary command)
 *   3. cursor-agent on PATH (legacy command name)
 *   4. ~/.local/bin/agent (Cursor installer default)
 *   5. ~/.local/bin/cursor-agent (legacy command name)
 *   6. newest Cursor binary downloaded by Zed's ACP Registry
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [options]
 * @returns {{ path: string, source: string } | null}
 */
export function discoverCursorBinary({
  env = process.env,
  platform = process.platform,
  home = env.HOME || homedir(),
} = {}) {
  const explicit = env.CURSOR_AGENT_BIN?.trim();
  if (explicit) return { path: explicit, source: 'CURSOR_AGENT_BIN' };

  for (const command of ['agent', 'cursor-agent']) {
    const fromPath = findOnPath(command, env, platform);
    if (fromPath) return { path: fromPath, source: 'PATH' };
  }

  const localBinNames =
    platform === 'win32'
      ? [
          'agent.cmd',
          'agent.exe',
          'agent',
          'cursor-agent.cmd',
          'cursor-agent.exe',
          'cursor-agent',
        ]
      : ['agent', 'cursor-agent'];
  for (const binaryName of localBinNames) {
    const localBin = join(home, '.local', 'bin', binaryName);
    if (isExecutableFile(localBin, platform)) {
      return { path: localBin, source: '~/.local/bin' };
    }
  }

  const registry = findZedRegistryCursor({ env, platform, home });
  if (registry) {
    return {
      path: registry.path,
      source: `Zed ACP Registry ${registry.version}`,
    };
  }

  return null;
}
