/** Agy 1.5.29 uses protobuf messages inside SQLite blobs. Decode only requested fields, never arbitrary subtrees. */
function* values(bytes: Uint8Array | undefined, field: number): Generator<number | Uint8Array, undefined> {
  if (!bytes) return;
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    return NaN;
  };

  while (offset < bytes.length) {
    const tag = varint();
    const matches = Math.floor(tag / 8) === field;
    switch (tag % 8) {
      case 0: {
        const value = varint();
        if (matches && Number.isSafeInteger(value)) yield value;
        break;
      }
      case 1: offset += 8; break;
      case 5: offset += 4; break;
      case 2: {
        const length = varint();
        const end = offset + length;
        if (!(end <= bytes.length)) return;
        if (matches) yield bytes.subarray(offset, end);
        offset = end;
        break;
      }
      default: return;
    }
  }
}

export function* messages(bytes: Uint8Array | undefined, field: number): Generator<Uint8Array, undefined> {
  for (const value of values(bytes, field)) {
    if (value instanceof Uint8Array) yield value;
  }
}

export function message(bytes: Uint8Array | undefined, field: number): Uint8Array | undefined {
  return messages(bytes, field).next().value;
}

export function integer(bytes: Uint8Array | undefined, field: number): number | undefined {
  const value = values(bytes, field).next().value;
  return typeof value === 'number' ? value : undefined;
}

export function stringField(bytes: Uint8Array | undefined, field: number): string | undefined {
  const data = message(bytes, field);
  return data?.length ? Buffer.from(data).toString('utf8') : undefined;
}

export function timestamp(metadata: Uint8Array, field: 1 | 6 | 8): number | undefined {
  const data = message(metadata, field);
  const seconds = integer(data, 1);
  const nanos = integer(data, 2) ?? 0;
  if (seconds === undefined || nanos >= 1_000_000_000) return undefined;
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}
