import { COLLECTIONS, OBSERVATION_STATUS, type Observation, type WithId } from '@ops/shared';
import { useAuth } from '@/auth/AuthProvider';
import { useDevMode } from '@/dev/DevModeContext';
import { useFirestoreDoc } from './useFirestoreDoc';

/**
 * Draft privacy. The observed teacher may not read a Draft observation
 * document (firestore.rules); they read `/teacherViews/{id}` instead, a
 * server-written copy holding only what the observer has shared
 * (packages/shared/src/schema/teacherView.ts). Finalized observations are
 * read from `/observations` as before.
 *
 * Only the observed teacher can read their views, so this is true only when
 * `observedEmail` is the signed-in user. Viewing as someone else keeps
 * reading `/observations` under the viewer's own access, as it always has.
 */
export function useReadsTeacherViews(observedEmail: string): boolean {
  const { viewAsEmail, effectiveEmail } = useDevMode();
  return viewAsEmail === null && !!observedEmail && observedEmail.toLowerCase() === effectiveEmail;
}

/**
 * True while viewing as someone else and looking at a Draft query about the
 * signed-in user themselves (say, as their observer, on their dashboard).
 * View As may not list the reader's own Drafts (firestore.rules), so such a
 * query is left unsubscribed: it would only be refused.
 */
export function useHidesOwnDrafts(observedEmail: string): boolean {
  const { viewAsEmail } = useDevMode();
  const readerEmail = useAuth().user?.email ?? null;
  return (
    viewAsEmail !== null &&
    !!observedEmail &&
    !!readerEmail &&
    observedEmail.toLowerCase() === readerEmail.toLowerCase()
  );
}

/**
 * A teacher view read as an observation. The view never carries
 * `lastModifiedAt`, which moves on every hidden autosave; its own
 * `updatedAt` (stamped each time the shared content changes) stands in, so
 * date-driven UI such as the dashboard's "Review the draft" card still has
 * a date without revealing hidden activity.
 */
const viewedCache = new WeakMap<object, unknown>();

export function asViewedObservation<T extends Observation>(view: T): T {
  // One result per snapshot object, so callers that depend on identity
  // (effects, memos) see a change only when a new snapshot arrives.
  const cached = viewedCache.get(view);
  if (cached) return cached as T;
  const result = viewedOf(view);
  viewedCache.set(view, result);
  return result;
}

function viewedOf<T extends Observation>(view: T): T {
  // Typed as required, but absent on a view read from Firestore.
  const stored: unknown = Reflect.get(view, 'lastModifiedAt');
  if (stored !== undefined) return view;
  // The view's own `updatedAt` is the same kind of stored timestamp.
  const updatedAt = Reflect.get(view, 'updatedAt') as T['lastModifiedAt'] | undefined;
  return updatedAt === undefined ? view : { ...view, lastModifiedAt: updatedAt };
}

export interface ViewerObservationResult {
  data: WithId<Observation> | null;
  loading: boolean;
  error: Error | null;
  /** Which document `data` came from; null until one has loaded. */
  source: 'teacherView' | 'observation' | null;
}

/**
 * One observation, from wherever the signed-in user may read it.
 *
 * The teacher view is tried first: rules let only the observed teacher read
 * it, so a readable view means the viewer is that teacher. While it says
 * Draft, the view is the answer. Once it says Finalized, or when it can't be
 * read (anyone else, a View As session, or a view not written yet), the
 * observation document is read as before.
 *
 * Neither read comes from the cache: the editor hydrates its draft once from
 * the first snapshot (see useFirestoreDoc's `cached` option).
 */
export function useViewerObservation(observationId: string | undefined): ViewerObservationResult {
  const { viewAsEmail } = useDevMode();
  const id = observationId ?? '';
  // A View As session reads under the viewer's own access, which never
  // includes someone else's teacher view.
  const viewPath = id && viewAsEmail === null ? `${COLLECTIONS.teacherViews}/${id}` : '';
  const view = useFirestoreDoc<Observation>(viewPath, { cached: false });

  // For the one render after the id changes, the hooks still hold the
  // previous observation's snapshot; never let it stand in for this one.
  const viewData = view.data?.id === id ? view.data : null;
  const viewSettled =
    !viewPath || (!view.loading && (view.error !== null || view.data === viewData));
  const viewIsDraft =
    viewSettled && view.error === null && viewData?.status === OBSERVATION_STATUS.draft;
  const obsPath = id && viewSettled && !viewIsDraft ? `${COLLECTIONS.observations}/${id}` : '';
  const obs = useFirestoreDoc<Observation>(obsPath, { cached: false });
  const obsData = obs.data?.id === id ? obs.data : null;

  if (viewIsDraft) {
    return {
      data: asViewedObservation(viewData),
      loading: false,
      error: null,
      source: 'teacherView',
    };
  }
  if (!obsPath || obs.loading || (obs.data !== null && obsData === null)) {
    return { data: null, loading: true, error: null, source: null };
  }
  return {
    data: obsData,
    loading: false,
    error: obs.error,
    source: obsData ? 'observation' : null,
  };
}
