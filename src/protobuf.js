const MAX_VARINT_BYTES = 10;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Decode an unsigned protobuf varint starting at `offset`.
 *
 * @param {Uint8Array} buffer
 * @param {number} offset
 * @returns {{ value: bigint, next: number } | null}
 */
export function decodeVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  let index = offset;

  for (let count = 0; count < MAX_VARINT_BYTES; count += 1) {
    if (index >= buffer.length) return null;
    const byte = buffer[index];
    index += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: index };
    shift += 7n;
  }

  return null;
}

/**
 * Decode one protobuf message layer into a flat list of fields.
 *
 * @param {Uint8Array} buffer
 * @returns {Array<{ fieldNumber: number, wireType: number, value: bigint | Uint8Array }> | null}
 */
export function decodeFields(buffer) {
  const fields = [];
  let index = 0;

  while (index < buffer.length) {
    const key = decodeVarint(buffer, index);
    if (!key) return null;
    index = key.next;

    const fieldNumber = Number(key.value >> 3n);
    const wireType = Number(key.value & 0x7n);
    if (fieldNumber === 0) return null;

    if (wireType === 0) {
      const field = decodeVarint(buffer, index);
      if (!field) return null;
      index = field.next;
      fields.push({ fieldNumber, wireType, value: field.value });
    } else if (wireType === 1) {
      if (index + 8 > buffer.length) return null;
      fields.push({ fieldNumber, wireType, value: buffer.subarray(index, index + 8) });
      index += 8;
    } else if (wireType === 2) {
      const lengthField = decodeVarint(buffer, index);
      if (!lengthField) return null;
      if (lengthField.value > MAX_SAFE_BIGINT) return null;
      const length = Number(lengthField.value);
      index = lengthField.next;
      if (index + length > buffer.length) return null;
      fields.push({ fieldNumber, wireType, value: buffer.subarray(index, index + length) });
      index += length;
    } else if (wireType === 5) {
      if (index + 4 > buffer.length) return null;
      fields.push({ fieldNumber, wireType, value: buffer.subarray(index, index + 4) });
      index += 4;
    } else {
      // Wire types 3 and 4 are deprecated protobuf groups. The schema we read
      // does not use them, so treat them as an unsupported format.
      return null;
    }
  }

  return fields;
}

/**
 * Extract `used_tokens` / `max_tokens` from a serialized
 * `ConversationStateStructure` root blob written by Cursor CLI.
 *
 * Field layout (Cursor CLI 2026.12.x):
 *   message ConversationStateStructure {
 *     ...
 *     ConversationTokenDetails token_details = 5;
 *   }
 *   message ConversationTokenDetails {
 *     uint64 used_tokens = 1;
 *     uint64 max_tokens = 2;
 *     ...
 *   }
 *
 * @param {Uint8Array} blob
 * @returns {{ used: number, size: number } | null}
 */
export function decodeTokenDetails(blob) {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return null;

  const rootFields = decodeFields(blob);
  if (!rootFields) return null;

  let used = null;
  let size = null;

  for (const field of rootFields) {
    if (field.fieldNumber !== 5 || field.wireType !== 2) continue;
    const details = decodeFields(field.value);
    if (!details) continue;

    for (const detail of details) {
      if (detail.wireType !== 0) continue;
      if (detail.fieldNumber === 1) {
        used = detail.value <= MAX_SAFE_BIGINT ? Number(detail.value) : null;
      } else if (detail.fieldNumber === 2) {
        size = detail.value <= MAX_SAFE_BIGINT ? Number(detail.value) : null;
      }
    }
  }

  if (used === null || size === null || used < 0 || size <= 0) return null;
  return { used, size };
}
