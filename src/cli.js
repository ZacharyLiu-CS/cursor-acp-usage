import { readFileSync } from 'node:fs';
import { discoverCursorBinary } from './cursor-binary.js';
import { startProxy } from './proxy.js';

const HELP = `cursor-acp-usage

Transparent ACP proxy around "cursor-agent acp" that reports Cursor context
usage to clients such as Zed.

Usage:
  cursor-acp-usage [options] [-- <extra cursor-agent args>]

Options:
  --cursor-bin <path>   Cursor CLI binary (default: auto-detect)
  --poll-ms <ms>        Poll interval while a prompt runs, 0 disables polling (default: 500)
  --debug               Write diagnostic logs to stderr
  -h, --help            Show this help
  -v, --version         Show version

Environment:
  CURSOR_AGENT_BIN             Override the Cursor CLI binary (default: auto-detect)
  CURSOR_ACP_USAGE_POLL_MS     Override the poll interval
  CURSOR_ACP_USAGE_DEBUG       Set to 1/true to enable debug logs
  CURSOR_ACP_USAGE_PARAMETERIZED_PICKER
                               auto (default), 1/always, or 0/never
  CURSOR_CONFIG_DIR            Cursor config directory (store location)
  XDG_CONFIG_HOME              Fallback config root used by Cursor

Auto-detection order:
  1. CURSOR_AGENT_BIN / --cursor-bin
  2. agent on PATH (Cursor CLI primary command)
  3. cursor-agent on PATH (legacy command name)
  4. ~/.local/bin/agent
  5. ~/.local/bin/cursor-agent
  6. newest Cursor binary downloaded by Zed's ACP Registry
`;

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function parsePollMs(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid poll interval: ${raw}`);
  }
  return Math.floor(value);
}

function parseParameterizedPicker(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'auto';
  const value = String(raw).trim().toLowerCase();
  if (value === 'auto') return 'auto';
  if (['1', 'true', 'yes', 'on', 'always'].includes(value)) return 'always';
  if (['0', 'false', 'no', 'off', 'never'].includes(value)) return 'never';
  throw new Error(`Invalid CURSOR_ACP_USAGE_PARAMETERIZED_PICKER: ${raw}`);
}

function readVersion() {
  const pkg = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  return pkg.version;
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const options = {
    cursorBin: null,
    extraArgs: [],
    pollMs: parsePollMs(env.CURSOR_ACP_USAGE_POLL_MS, 500),
    debug: isTruthy(env.CURSOR_ACP_USAGE_DEBUG),
    parameterizedModelPicker: parseParameterizedPicker(
      env.CURSOR_ACP_USAGE_PARAMETERIZED_PICKER,
    ),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '--') {
      options.extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HELP);
      return;
    }
    if (arg === '-v' || arg === '--version') {
      process.stdout.write(`${readVersion()}\n`);
      return;
    }
    if (arg === '--debug') {
      options.debug = true;
      continue;
    }
    if (arg === '--cursor-bin') {
      const value = takeValue(argv, i, '--cursor-bin');
      if (!value.trim()) throw new Error('Cursor CLI binary must not be empty');
      options.cursorBin = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--cursor-bin=')) {
      const value = arg.slice('--cursor-bin='.length);
      if (!value.trim()) throw new Error('Cursor CLI binary must not be empty');
      options.cursorBin = value;
      continue;
    }
    if (arg === '--poll-ms') {
      options.pollMs = parsePollMs(takeValue(argv, i, '--poll-ms'), 500);
      i += 1;
      continue;
    }
    if (arg.startsWith('--poll-ms=')) {
      options.pollMs = parsePollMs(arg.slice('--poll-ms='.length), 500);
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  let cursorSource = '--cursor-bin';
  if (!options.cursorBin) {
    const discovered = discoverCursorBinary({ env });
    if (!discovered) {
      throw new Error(
        [
          'Could not find Cursor CLI.',
          'Use one of:',
          '  1. Zed: Agent Settings -> External Agents -> Add Agent -> Install from Registry -> Cursor',
          '  2. Cursor CLI: curl https://cursor.com/install -fsS | bash && agent login',
          '  3. Set CURSOR_AGENT_BIN or pass --cursor-bin <path>',
        ].join('\n'),
      );
    }
    options.cursorBin = discovered.path;
    cursorSource = discovered.source;
  }

  if (options.debug) {
    process.stderr.write(
      `[cursor-acp-usage] using cursor binary: ${options.cursorBin} (${cursorSource})\n`,
    );
  }

  startProxy({ ...options, env });
}
