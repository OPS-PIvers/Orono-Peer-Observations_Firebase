import { describe, expect, it } from 'vitest';
import { observationSlot } from '@ops/shared';
import { storedDoc } from './storedDoc.js';

describe('storedDoc', () => {
  it('fills defaults a legacy doc is missing, so no field reads as undefined', () => {
    const slot = storedDoc(observationSlot, { status: 'booked', bookedBy: 'a@orono.k12.mn.us' });
    expect(slot.observationId).toBeNull();
    expect(slot.bookedBy).toBe('a@orono.k12.mn.us');
  });

  it('never overwrites a stored value', () => {
    expect(storedDoc(observationSlot, { observationId: 'obs-1' }).observationId).toBe('obs-1');
  });
});
