import { describe, expect, it } from 'vitest';
import { isObservationDocId } from './observation.js';

describe('isObservationDocId', () => {
  it('accepts single-segment document ids', () => {
    expect(isObservationDocId('aB3-xY_9')).toBe(true);
    expect(isObservationDocId('x'.repeat(20))).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['a nested path', 'a/items/b'],
    ['a leading slash', '/a'],
    ['a trailing slash', 'a/'],
    ['dot', '.'],
    ['dot-dot', '..'],
    ['a reserved __id__', '__name__'],
    ['a control character', 'a\nb'],
    ['too long', 'x'.repeat(1501)],
    ['a non-string', 42],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    expect(isObservationDocId(value)).toBe(false);
  });
});
