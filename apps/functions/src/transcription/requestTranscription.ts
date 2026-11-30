import { HttpsError } from 'firebase-functions/v2/https';
import { onCall } from '../lib/callable.js';
import { logger } from 'firebase-functions';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  APP_SETTINGS_DOC_ID,
  COLLECTIONS,
  canUseGeminiFeature,
  resolveGeminiFeature,
} from '@ops/shared';
import { RATE_LIMIT_KEYS, checkRateLimit, rateLimitsFromSettings } from '../lib/rateLimit.js';
import { isObservationDocId, observationAccessFor } from '@ops/shared';
import { assertDemoEditTarget } from '../lib/callable.js';

if (getApps().length === 0) initializeApp();

/** One day, in milliseconds — the transcriptionRequestsPerDay window. */
const DAY_MS = 24 * 60 * 60 * 1000;

interface RequestData {
  observationId?: string;
  audioFileId?: string;
}

/**
 * Callable function the client invokes when the user clicks "Transcribe"
 * on a recorded audio. Creates a `/transcriptionJobs/{jobId}` doc with
 * status='Pending'; the Firestore-triggered worker picks it up and runs
 * the Gemini call asynchronously. Returns the job ID so the client can
 * subscribe with `onSnapshot` for live progress.
 *
 * Idempotency: if a Pending or Running job already exists for this
 * (observationId, audioFileId) the existing jobId is returned instead of
 * creating a duplicate. Completed jobs do NOT block re-requesting — the
 * user might want to re-transcribe after editing.
 */
export const requestTranscription = onCall(
  {
    // Demo-edit sessions allowed; confined to demo staff below.
    allowDemoEdit: true,
    region: 'us-central1',
    memory: '256MiB',
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in required');
    }
    const userEmail = request.auth.token.email?.toLowerCase();
    if (!userEmail) {
      throw new HttpsError('unauthenticated', 'Token has no email');
    }

    const data = (request.data ?? {}) as RequestData;
    const { observationId, audioFileId } = data;
    if (!isObservationDocId(observationId) || !audioFileId) {
      throw new HttpsError('invalid-argument', 'observationId and audioFileId required');
    }

    const db = getFirestore();
    const settingsSnap = await db.doc(`${COLLECTIONS.appSettings}/${APP_SETTINGS_DOC_ID}`).get();
    // Firestore reads return raw doc data; the Zod defaults in AppSettings
    // are only applied during parse. Treat the whole tree as optional so a
    // partially-populated doc doesn't crash this guard.
    const settings = settingsSnap.exists
      ? (settingsSnap.data() as {
          gemini?: { audioTranscription?: unknown };
          rateLimits?: unknown;
        })
      : null;
    const feature = resolveGeminiFeature(settings?.gemini?.audioTranscription);
    if (!canUseGeminiFeature(feature, userEmail)) {
      throw new HttpsError(
        'failed-precondition',
        'Audio transcription is not available for your account.',
      );
    }

    const obsRef = db.doc(`${COLLECTIONS.observations}/${observationId}`);
    const obsSnap = await obsRef.get();
    if (!obsSnap.exists) {
      throw new HttpsError('not-found', 'Observation not found');
    }
    const obs = obsSnap.data() as {
      observerEmail: string;
      observedEmail: string;
      coObserverEmails?: string[];
      audioDriveFileIds: string[];
    };
    await assertDemoEditTarget(db, request.auth, obs.observedEmail);
    const access = observationAccessFor(obs, userEmail, false);
    if (access !== 'owner' && access !== 'coObserver') {
      throw new HttpsError('permission-denied', 'Not your observation');
    }
    if (!obs.audioDriveFileIds.includes(audioFileId)) {
      throw new HttpsError('not-found', 'Audio file is not part of this observation');
    }

    // Look for an in-flight job for the same audio.
    const inflight = await db
      .collection(COLLECTIONS.transcriptionJobs)
      .where('observationId', '==', observationId)
      .where('audioDriveFileId', '==', audioFileId)
      .where('status', 'in', ['Pending', 'Running'])
      .limit(1)
      .get();
    if (!inflight.empty) {
      const existing = inflight.docs[0];
      logger.info('requestTranscription: returning existing in-flight job', {
        jobId: existing?.id,
      });
      return { jobId: existing?.id };
    }

    // Per-user daily rate limit on genuinely new transcription jobs. The reuse
    // short-circuit above runs first, so a rapid double-click that returns an
    // in-flight job costs no slot; only creating a new job counts.
    const limits = rateLimitsFromSettings(settings?.rateLimits);
    const decision = await checkRateLimit(db, {
      userEmail,
      key: RATE_LIMIT_KEYS.transcription,
      max: limits.transcriptionRequestsPerDay,
      windowMs: DAY_MS,
    });
    if (!decision.allowed) {
      throw new HttpsError(
        'resource-exhausted',
        `Daily transcription limit reached (${String(limits.transcriptionRequestsPerDay)}/day). Try again tomorrow.`,
      );
    }

    const jobRef = db.collection(COLLECTIONS.transcriptionJobs).doc();
    await jobRef.set({
      jobId: jobRef.id,
      observationId,
      audioDriveFileId: audioFileId,
      requestedBy: userEmail,
      status: 'Pending',
      startedAt: null,
      completedAt: null,
      error: null,
      transcriptPreview: null,
      geminiFileUri: null,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { jobId: jobRef.id };
  },
);
