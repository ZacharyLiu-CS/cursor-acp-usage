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
} = {}) {
  const child = spawnFn(cursorBin, ['acp', ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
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

    writeAgentRaw(line);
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

  input.on('data', (chunk) => clientReader.push(chunk));
  input.on('end', () => {
    clientReader.flush();
    if (!child.stdin.destroyed) child.stdin.end();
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
