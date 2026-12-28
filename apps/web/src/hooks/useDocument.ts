import { useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { type DocumentReference, onSnapshot } from 'firebase/firestore';
import { hydrateFirestoreDoc, type WithId } from '@ops/shared';
import { reportDocRepair } from '@/lib/firestoreDiagnostics';

/**
 * Subscribe to a single Firestore document by reference. Like
 * `useFirestoreDoc` but takes a `DocumentReference` so the caller can
 * pass a typed ref (e.g. one built from `withConverter`). Documents are
 * hydrated with their schema defaults, as in `useFirestoreDoc`.
 *
 * Subscription lifecycle is tied to the component mount; the TanStack
 * Query cache is used to share the last-known snapshot across mounts so
 * remounts return data synchronously and don't flash `Loading…`.
 */
export function useDocument<T>(ref: DocumentReference | null): {
  data: WithId<T> | null;
  loading: boolean;
  error: Error | null;
} {
  const queryClient = useQueryClient();
  const path = ref?.path ?? '';
  const queryKey: QueryKey = ['firestore-doc-ref', path];

  const cached = queryClient.getQueryData<WithId<T> | null>(queryKey);
  const [data, setData] = useState<WithId<T> | null>(cached ?? null);
  const [loading, setLoading] = useState(!!ref && cached === undefined);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!ref) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    const cachedNow = queryClient.getQueryData<WithId<T> | null>(queryKey);
    if (cachedNow !== undefined) {
      setData(cachedNow);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);

    const unsubscribe = onSnapshot(
      ref,
      (snap) => {
        const next = snap.exists()
          ? hydrateFirestoreDoc<T>(snap.ref.path, snap.data(), snap.id, reportDocRepair)
          : null;
        queryClient.setQueryData(queryKey, next);
        setData(next);
        setLoading(false);
        setError(null);
      },
      (err) => {
        setError(err);
        setLoading(false);
      },
    );
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey is derived from path
  }, [path, queryClient]);

  return { data, loading, error };
}
