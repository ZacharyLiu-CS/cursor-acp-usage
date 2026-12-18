import assert from 'node:assert/strict';
import test from 'node:test';
import { injectParameterizedModelPicker } from '../src/proxy.js';

function initializeMessage({
  clientName = 'zed',
  capabilities = {},
} = {}) {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: capabilities,
      clientInfo: { name: clientName, version: '1.0.0' },
    },
  };
}

test('adds parameterizedModelPicker for Zed without mutating the input', () => {
  const original = initializeMessage({
    clientName: 'zed',
    capabilities: { _meta: { terminal_output: true }, fs: { readTextFile: true } },
  });
  const patched = injectParameterizedModelPicker(original, 'auto');

  assert.notEqual(patched, original);
  assert.equal(patched.params.clientCapabilities._meta.parameterizedModelPicker, true);
  assert.equal(patched.params.clientCapabilities._meta.terminal_output, true);
  assert.equal(patched.params.clientCapabilities.fs.readTextFile, true);
  assert.equal(
    original.params.clientCapabilities._meta.parameterizedModelPicker,
    undefined,
  );
});

test('adds clientCapabilities when the Zed request omitted it', () => {
  const original = initializeMessage({ clientName: 'Zed', capabilities: undefined });
  delete original.params.clientCapabilities;

  const patched = injectParameterizedModelPicker(original, 'auto');
  assert.deepEqual(patched.params.clientCapabilities, {
    _meta: { parameterizedModelPicker: true },
  });
});

test('does not override an explicit parameterizedModelPicker value', () => {
  const disabled = initializeMessage({
    capabilities: { _meta: { parameterizedModelPicker: false } },
  });
  assert.equal(injectParameterizedModelPicker(disabled, 'always'), disabled);

  const enabled = initializeMessage({
    capabilities: { _meta: { parameterizedModelPicker: true } },
  });
  assert.equal(injectParameterizedModelPicker(enabled, 'always'), enabled);
});

test('auto mode leaves non-Zed clients unchanged', () => {
  const original = initializeMessage({ clientName: 'other-client' });
  assert.equal(injectParameterizedModelPicker(original, 'auto'), original);
});

test('always mode injects for non-Zed clients', () => {
  const original = initializeMessage({ clientName: 'other-client' });
  const patched = injectParameterizedModelPicker(original, 'always');
  assert.equal(patched.params.clientCapabilities._meta.parameterizedModelPicker, true);
});

test('never mode disables injection for Zed', () => {
  const original = initializeMessage({ clientName: 'zed' });
  assert.equal(injectParameterizedModelPicker(original, 'never'), original);
});

test('leaves non-initialize messages unchanged', () => {
  const original = {
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: '/tmp', mcpServers: [] },
  };
  assert.equal(injectParameterizedModelPicker(original, 'always'), original);
});
