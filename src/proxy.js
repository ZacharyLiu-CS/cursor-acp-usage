import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { readSessionUsageSnapshot } from './usage-store.js';

const LOAD_METHODS = new Set([
  'session/load',
  'session/resume',
  'unstable_resumeSession',
  'session/new',
  'session/fork',
  'unstable_forkSession',
]);
const PARAMETERIZED_MODEL_PICKER_META_KEY = 'parameterizedModelPicker';

function normalizeParameterizedModelPickerMode(mode) {
  if (mode === true) return 'always';
  if (mode === false) return 'never';

  const value = String(mode ?? 'auto')
    .trim()
    .toLowerCase();
  if (['always', 'true', '1', 'yes', 'on'].includes(value)) return 'always';
  if (['never', 'false', '0', 'no', 'off'].includes(value)) return 'never';
  return 'auto';
}

/**
 * Cursor ACP hides per-model parameters (context, effort, fast, ...) unless the
 * client advertises `_meta.parameterizedModelPicker = true`. Zed only sends
 * that capability for the built-in agent id `cursor`, not for custom agents
 * such as `cursor-usage`, so add it on behalf of Zed when it is missing.
 *
 * @param {unknown} message
 * @param {'auto' | 'always' | 'never' | boolean} [mode]
 * @returns {unknown}
 */
export function injectParameterizedModelPicker(message, mode = 'auto') {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  if (message.method !== 'initialize') return message;

  const pickerMode = normalizeParameterizedModelPickerMode(mode);
  if (pickerMode === 'never') return message;

  const params = message.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return message;

  const capabilities =
    params.clientCapabilities &&
    typeof params.clientCapabilities === 'object' &&
    !Array.isArray(params.clientCapabilities)
      ? params.clientCapabilities
      : {};
  const meta =
    capabilities._meta &&
    typeof capabilities._meta === 'object' &&
    !Array.isArray(capabilities._meta)
      ? capabilities._meta
      : {};

  // Respect an explicit value from the client, whether true or false.
  if (Object.prototype.hasOwnProperty.call(meta, PARAMETERIZED_MODEL_PICKER_META_KEY)) {
    return message;
  }

  if (pickerMode === 'auto') {
    const clientName =
      typeof params.clientInfo?.name === 'string'
        ? params.clientInfo.name.trim().toLowerCase()
        : '';
    if (clientName !== 'zed') return message;
  }

  return {
    ...message,
    params: {
      ...params,
      clientCapabilities: {
        ...capabilities,
        _meta: {
          ...meta,
          [PARAMETERIZED_MODEL_PICKER_META_KEY]: true,
        },
      },
    },
  };
}

function createLineReader(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const emit = (line) => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized.trim().length > 0) onLine(normalized);
  };

  return {
    push(chunk) {
      buffer += decoder.write(chunk);
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        emit(line);
      }
    },
    flush() {
      buffer += decoder.end();
      if (buffer.length > 0) {
        emit(buffer);
        buffer = '';
      }
    },
  };
}

function requestKey(id) {
  return JSON.stringify(id);
}

function quoteWindowsArgument(value) {
  if (value === '') return '""';
  let escaped = value.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * On Windows, Node cannot spawn .cmd/.bat files directly, so run them through
 * cmd.exe the same way cross-spawn does.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 * @returns {{ command: string, args: string[], windowsVerbatimArguments: boolean }}
 */
export function buildSpawnSpec(
  command,
  args,
  { env = process.env, platform = process.platform } = {},
) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    const commandLine = [quoteWindowsArgument(command), ...args.map(quoteWindowsArgument)].join(
      ' ',
    );
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command, args, windowsVerbatimArguments: false };
}

/**
 * Run a transparent ACP stdio proxy around `cursor-agent acp` and inject
 * `usage_update` notifications read from Cursor's local session store.
 *
 * @param {{
 *   cursorBin?: string,
 *   extraArgs?: string[],
 *   pollMs?: number,
 *   debug?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   errorOutput?: NodeJS.WritableStream,
 *   spawnFn?: typeof spawn,
 *   platform?: NodeJS.Platform,
 *   parameterizedModelPicker?: 'auto' | 'always' | 'never' | boolean,
 * }} [options]
 */
export function startProxy({
  cursorBin = 'cursor-agent',
  extraArgs = [],
  pollMs = 500,
  debug = false,
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  spawnFn = spawn,
  platform = process.platform,
  parameterizedModelPicker = 'auto',
} = {}) {
  const spawnSpec = buildSpawnSpec(cursorBin, ['acp', ...extraArgs], { env, platform });
  const child = spawnFn(spawnSpec.command, spawnSpec.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
  });

  /** @type {Map<string, { blobId: string | null, lastEmitted: string | null, promptCount: number, timer: NodeJS.Timeout | null }>} */
  const sessions = new Map();
  /** @type {Map<string, { method: string, sessionId: string | undefined }>} */
  const pending = new Map();

  const log = (...parts) => {
    if (!debug) return;
    errorOutput.write(`[cursor-acp-usage] ${parts.join(' ')}\n`);
  };

  function getSession(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { blobId: null, lastEmitted: null, promptCount: 0, timer: null };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function writeClientRaw(line) {
    output.write(`${line}\n`);
  }

  function writeClientJson(message) {
    output.write(`${JSON.stringify(message)}\n`);
  }

  function writeAgentRaw(line) {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${line}\n`);
    }
  }

  function refreshUsage(sessionId, { force = false } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return;

    const snapshot = readSessionUsageSnapshot(sessionId, env);
    if (!snapshot) return;

    const state = getSession(sessionId);
    if (!force && snapshot.blobId === state.blobId) return;
    state.blobId = snapshot.blobId;

    const usage = snapshot.usage;
    if (!usage) return;

    const key = `${usage.used}:${usage.size}`;
    if (state.lastEmitted === key) return;
    state.lastEmitted = key;

    log(`session ${sessionId}: usage used=${usage.used} size=${usage.size}`);
    writeClientJson({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: usage.used,
          size: usage.size,
        },
      },
    });
  }

  function startPrompt(sessionId) {
    const state = getSession(sessionId);
    state.promptCount += 1;
    if (pollMs > 0 && !state.timer) {
      state.timer = setInterval(() => refreshUsage(sessionId), pollMs);
      state.timer.unref?.();
    }
  }

  function finishPrompt(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return;
    state.promptCount = Math.max(0, state.promptCount - 1);
    if (state.promptCount === 0 && state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function handleClientLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      writeAgentRaw(line);
      return;
    }

    if (message && typeof message === 'object' && !Array.isArray(message)) {
      const { id, method, params } = message;
      const sessionId =
        params && typeof params.sessionId === 'string' && params.sessionId
          ? params.sessionId
          : undefined;

      if (typeof method === 'string') {
        if (sessionId) getSession(sessionId);
        if (id !== undefined) pending.set(requestKey(id), { method, sessionId });
        if (method === 'session/prompt' && sessionId) startPrompt(sessionId);
      }
    }

    let outgoingLine = line;
    if (
      message &&
      typeof message === 'object' &&
      !Array.isArray(message) &&
      message.method === 'initialize'
    ) {
      const patched = injectParameterizedModelPicker(message, parameterizedModelPicker);
      if (patched !== message) {
        outgoingLine = JSON.stringify(patched);
        log('injected clientCapabilities._meta.parameterizedModelPicker=true into initialize');
      }
    }

    writeAgentRaw(outgoingLine);
  }

  function handleAgentLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      writeClientRaw(line);
      return;
    }

    let pendingRequest;
    let resolvedSessionId;

    if (message && typeof message === 'object' && !Array.isArray(message)) {
      if (typeof message.method === 'string') {
        // If Cursor starts emitting usage_update itself, remember it so this
        // proxy does not send a duplicate notification.
        if (
          message.method === 'session/update' &&
          message.params?.update?.sessionUpdate === 'usage_update'
        ) {
          const sessionId = message.params.sessionId;
          const update = message.params.update;
          if (
            typeof sessionId === 'string' &&
            Number.isFinite(update.used) &&
            Number.isFinite(update.size)
          ) {
            getSession(sessionId).lastEmitted = `${update.used}:${update.size}`;
          }
        }
      } else if (message.id !== undefined) {
        const key = requestKey(message.id);
        pendingRequest = pending.get(key);
        if (pendingRequest) {
          pending.delete(key);
          const resultSessionId = message.result?.sessionId;
          if (typeof resultSessionId === 'string' && resultSessionId) {
            pendingRequest.sessionId = resultSessionId;
            getSession(resultSessionId);
          }
          resolvedSessionId = pendingRequest.sessionId;
        }
      }
    }

    // Forward the original line first, then add the synthetic notification.
    writeClientRaw(line);

    if (!pendingRequest || !resolvedSessionId) return;

    const method = pendingRequest.method;
    if (method === 'session/prompt') {
      finishPrompt(resolvedSessionId);
      refreshUsage(resolvedSessionId, { force: true });
    } else if (LOAD_METHODS.has(method)) {
      refreshUsage(resolvedSessionId, { force: true });
    }
  }

  const clientReader = createLineReader(handleClientLine);
  const agentReader = createLineReader(handleAgentLine);
  let shutdownTimer = null;
  let forceKillTimer = null;

  function clearShutdownTimers() {
    if (shutdownTimer) clearTimeout(shutdownTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    shutdownTimer = null;
    forceKillTimer = null;
  }

  function scheduleTerminate(delayMs, reason) {
    if (shutdownTimer) return;
    shutdownTimer = setTimeout(() => {
      shutdownTimer = null;
      if (child.exitCode !== null || child.signalCode !== null) return;

      log(`cursor-agent still running ${reason}; sending SIGTERM`);
      try {
        child.kill('SIGTERM');
      } catch {
        // Child may already be gone.
      }

      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (child.exitCode !== null || child.signalCode !== null) return;
          log('cursor-agent did not exit after SIGTERM; sending SIGKILL');
          try {
            child.kill('SIGKILL');
          } catch {
            // Child may already be gone.
          }
        }, 2000);
        forceKillTimer.unref?.();
      }
    }, delayMs);
    shutdownTimer.unref?.();
  }

  input.on('data', (chunk) => clientReader.push(chunk));
  input.on('end', () => {
    clientReader.flush();
    if (!child.stdin.destroyed) child.stdin.end();
    scheduleTerminate(5000, 'after stdin closed');
  });
  input.on('error', () => {});

  child.stdout.on('data', (chunk) => agentReader.push(chunk));
  child.stdout.on('end', () => {
    agentReader.flush();
    try {
      output.end();
    } catch {
      // Ignore stream close errors.
    }
  });
  child.stderr.on('data', (chunk) => errorOutput.write(chunk));
  child.stdin.on('error', () => {});

  function cleanup() {
    for (const state of sessions.values()) {
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
    }
    clearShutdownTimers();
    input.pause();
    input.removeAllListeners('data');
    input.removeAllListeners('end');
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  const onSignal = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // Child may already be gone.
    }
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        if (child.exitCode !== null || child.signalCode !== null) return;
        log(`cursor-agent did not exit after ${signal}; sending SIGKILL`);
        try {
          child.kill('SIGKILL');
        } catch {
          // Child may already be gone.
        }
      }, 5000);
      forceKillTimer.unref?.();
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  child.on('error', (error) => {
    errorOutput.write(
      `[cursor-acp-usage] Failed to start "${cursorBin}": ${error.message}\n`,
    );
    cleanup();
    process.exitCode = 1;
  });

  child.on('exit', (code, signal) => {
    log(`cursor-agent exited code=${code} signal=${signal}`);
    cleanup();
    if (typeof code === 'number') {
      process.exitCode = code;
    } else if (signal) {
      process.exitCode = 1;
    }
  });

  return { child };
}
