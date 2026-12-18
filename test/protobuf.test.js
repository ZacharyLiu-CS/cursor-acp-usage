import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFields, decodeTokenDetails, decodeVarint } from '../src/protobuf.js';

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

function rootBlob({ used, size, includeDetails = true, extraFields = [] }) {
  const fields = [
    bytesField(1, Buffer.alloc(32, 0x11)),
    ...extraFields.map((field) => bytesField(field, Buffer.from('ignored'))),
  ];
  if (includeDetails) {
    const details = Buffer.concat([
      varintField(1, used),
      varintField(2, size),
      bytesField(3, Buffer.from('breakdown')),
    ]);
    fields.push(bytesField(5, details));
  }
  return Buffer.concat(fields);
}

test('decodeVarint handles multi-byte values', () => {
  const encoded = encodeVarint(500000);
  assert.deepEqual(decodeVarint(encoded, 0), {
    value: 500000n,
    next: encoded.length,
  });
});

test('decodeFields rejects truncated input', () => {
  assert.equal(decodeFields(Buffer.from([0x0a, 0x10, 0x01])), null);
});

test('decodeTokenDetails extracts used_tokens and max_tokens', () => {
  const blob = rootBlob({ used: 70223, size: 500000, extraFields: [8, 10] });
  assert.deepEqual(decodeTokenDetails(blob), { used: 70223, size: 500000 });
});

test('decodeTokenDetails handles 1M context windows', () => {
  const blob = rootBlob({ used: 517373, size: 1000000 });
  assert.deepEqual(decodeTokenDetails(blob), { used: 517373, size: 1000000 });
});

test('decodeTokenDetails returns null when token_details is absent', () => {
  const blob = rootBlob({ used: 0, size: 0, includeDetails: false });
  assert.equal(decodeTokenDetails(blob), null);
});

test('decodeTokenDetails returns null for zero or missing size', () => {
  assert.equal(decodeTokenDetails(rootBlob({ used: 10, size: 0 })), null);

  const detailsOnlyUsed = Buffer.concat([
    bytesField(5, Buffer.concat([varintField(1, 10)])),
  ]);
  assert.equal(decodeTokenDetails(detailsOnlyUsed), null);
});

test('decodeTokenDetails returns null for malformed data', () => {
  assert.equal(decodeTokenDetails(null), null);
  assert.equal(decodeTokenDetails(new Uint8Array()), null);
  assert.equal(decodeTokenDetails(Buffer.from([0xff, 0xff, 0xff])), null);
});
