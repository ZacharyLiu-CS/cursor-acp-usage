import { readFileSync } from 'node:fs';
import { startProxy } from './proxy.js';

const HELP = `cursor-acp-usage

Transparent ACP proxy around "cursor-agent acp" that reports Cursor context
usage to clients such as Zed.

Usage:
  cursor-acp-usage [options] [-- <extra cursor-agent args>]

Options:
  --cursor-bin <path>   Cursor CLI binary (default: $CURSOR_AGENT_BIN or cursor-agent)
  --poll-ms <ms>        Poll interval while a prompt runs, 0 disables polling (default: 500)
  --debug               Write diagnostic logs to stderr
  -h, --help            Show this help
  -v, --version         Show version

Environment:
  CURSOR_AGENT_BIN             Override the Cursor CLI binary
  CURSOR_ACP_USAGE_POLL_MS     Override the poll interval
  CURSOR_ACP_USAGE_DEBUG       Set to 1/true to enable debug logs
  CURSOR_CONFIG_DIR            Cursor config directory (store location)
  XDG_CONFIG_HOME              Fallback config root used by Cursor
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
    cursorBin: env.CURSOR_AGENT_BIN?.trim() || 'cursor-agent',
    extraArgs: [],
    pollMs: parsePollMs(env.CURSOR_ACP_USAGE_POLL_MS, 500),
    debug: isTruthy(env.CURSOR_ACP_USAGE_DEBUG),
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
      options.cursorBin = takeValue(argv, i, '--cursor-bin');
      i += 1;
      continue;
    }
    if (arg.startsWith('--cursor-bin=')) {
      options.cursorBin = arg.slice('--cursor-bin='.length);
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

  if (!options.cursorBin) {
    throw new Error('Cursor CLI binary must not be empty');
  }

  startProxy({ ...options, env });
}
