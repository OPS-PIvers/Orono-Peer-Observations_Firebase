import type { z } from 'zod';
import { applySchemaDefaults } from '@ops/shared';

/**
 * Read a stored Firestore document as its schema type, with the schema's
 * defaults filled in for any field the document is missing.
 *
 * `z.infer` folds `.default()` into the type, so `ObservationSlot` says
 * `observationId` is always `string | null`. A doc written before the field
 * existed leaves it out, and a bare `snap.data() as ObservationSlot` hands
 * back `undefined` there. Writing that value back throws, because the Admin
 * SDK rejects `undefined`. This fills the same defaults the web app's read
 * hooks do (`hydrateFirestoreDoc`), so the runtime data matches the type and
 * call sites don't need `?? null` guards the type says are impossible.
 *
 * It does not validate: a Firestore `Timestamp` is not a `z.date()`, and
 * present values are never overwritten.
 */
export function storedDoc<S extends z.ZodObject>(schema: S, raw: unknown): z.infer<S> {
  return applySchemaDefaults<z.infer<S>>(schema, raw);
}
