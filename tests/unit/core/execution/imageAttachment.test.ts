import { estimateBase64ByteLength } from '@/core/execution/imageAttachment';

describe('estimateBase64ByteLength', () => {
  it.each([
    ['padded', 'aGVsbG8=', 5],
    ['unpadded', 'aGVsbG8', 5],
    ['doubly padded', 'aA==', 1],
    ['doubly unpadded', 'aA', 1],
    ['unpadded at a group boundary', 'aGVsbG8gd29y', 9],
    ['line-wrapped', 'aGVs\nbG8g\r\nd29y bGQ=', 11],
    ['empty', '', 0],
  ])('sizes %s data as the bytes it decodes to', (_name, data, bytes) => {
    expect(estimateBase64ByteLength(data)).toBe(bytes);
  });
});
