import { HttpsError } from 'firebase-functions/v2/https';
import { onCall } from '../lib/callable.js';
import { defineString } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import {
  canEditObservationContent,
  COLLECTIONS,
  isObservationDocId,
  type Observation,
  observation as observationSchema,
} from '@ops/shared';
import {
  DRIVE_SECRETS,
  DRIVE_SERVICE_ACCOUNT,
  deleteObservationFolder,
  ensureObservationFolder,
  getDriveClient,
  shareObservationFolderWithObservers,
  uploadFileToFolder,
  withdrawObservedFolderAccess,
} from '../lib/drive.js';
import { callerObservationAccess } from '../lib/observationAccess.js';
import { storedDoc } from '../lib/storedDoc.js';

if (getApps().length === 0) initializeApp();

const PARENT_FOLDER_ID = defineString('DRIVE_PARENT_FOLDER_ID');

interface UploadEvidenceRequest {
  observationId?: string;
  componentId?: string;
  fileName?: string;
  mimeType?: string;
  base64Data?: string;
}

/**
 * MIME types accepted as observation evidence. Restricted to formats
 * teachers and admins are likely to need so a malicious uploader can't
 * stage executables or scripts in the observed staff member's Drive
 * folder.
 */
const ALLOWED_MIME_TYPES: ReadonlySet<string> = new Set([
  // Documents
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Plain text / data
  'text/plain',
  'text/csv',
  // Images
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/heic',
  // Audio (links to audio recording flow)
  'audio/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  // Video
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);

export const uploadEvidenceFile = onCall(
  {
    // Demo-edit sessions allowed; confined to demo staff below.
    allowDemoEdit: true,
    region: 'us-central1',
    serviceAccount: DRIVE_SERVICE_ACCOUNT,
    secrets: DRIVE_SECRETS,
    memory: '512MiB',
    timeoutSeconds: 120,
  },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in required');
    const userEmail = request.auth.token.email?.toLowerCase();
    if (!userEmail) throw new HttpsError('unauthenticated', 'Token has no email');

    const { observationId, componentId, fileName, mimeType, base64Data } = (request.data ??
      {}) as UploadEvidenceRequest;

    if (
      !isObservationDocId(observationId) ||
      !componentId ||
      !fileName ||
      !mimeType ||
      !base64Data
    ) {
      throw new HttpsError('invalid-argument', 'Missing required fields');
    }

    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      throw new HttpsError('invalid-argument', `Unsupported file type: ${mimeType}`);
    }

    const db = getFirestore();
    const obsRef = db.doc(`${COLLECTIONS.observations}/${observationId}`);
    const obsSnap = await obsRef.get();
    if (!obsSnap.exists) throw new HttpsError('not-found', 'Observation not found');

    const obs = storedDoc(observationSchema, obsSnap.data());

    // Owner, co-observer, or oversight. Oversight is derived from the live
    // staff doc rather than the cached ID token (tokens live ~1 hour).
    const access = await callerObservationAccess(db, obs, {
      email: userEmail,
      tokenRole: request.auth.token['role'] as string | undefined,
      auth: request.auth,
    });
    if (!canEditObservationContent(access)) {
      throw new HttpsError('permission-denied', 'Only the observers can upload evidence');
    }
    if (obs.status !== 'Draft') {
      throw new HttpsError(
        'failed-precondition',
        'Cannot upload evidence to a finalized observation',
      );
    }

    // Validate file size (base64 → ~75% of byte count; limit 20 MB raw)
    const estimatedBytes = Math.ceil((base64Data.length * 3) / 4);
    if (estimatedBytes > 20 * 1024 * 1024) {
      throw new HttpsError('invalid-argument', 'File exceeds 20 MB limit');
    }

    // Ensure the Drive folder exists (may be first evidence upload for this obs).
    // Two concurrent calls with no existing folder can both create one here —
    // there's no compare-and-set at the Drive API level — so the transaction
    // below claims a single winner and the loser's newly-created folder is
    // deleted before it's ever used.
    let folderId = await ensureObservationFolder({
      observationId,
      observedName: obs.observedName,
      parentFolderId: PARENT_FOLDER_ID.value(),
      existingFolderId: obs.driveFolderId,
    });

    if (folderId !== obs.driveFolderId) {
      const winningFolderId = await db.runTransaction(async (tx) => {
        const snap = await tx.get(obsRef);
        const current = (snap.data() as Observation | undefined)?.driveFolderId ?? null;
        // Another call already repointed the observation: use its folder.
        // A folder ensureObservationFolder just replaced (trashed, or not
        // under the parent) is overwritten, never reused.
        if (current && current !== obs.driveFolderId) return current;
        tx.update(obsRef, {
          driveFolderId: folderId,
          lastModifiedAt: FieldValue.serverTimestamp(),
        });
        return folderId;
      });

      if (winningFolderId !== folderId) {
        // Another concurrent call already claimed the observation's Drive
        // folder; best-effort delete the duplicate we just created.
        try {
          await deleteObservationFolder({ folderId, parentFolderId: PARENT_FOLDER_ID.value() });
        } catch (err) {
          logger.warn('uploadEvidenceFile: duplicate folder cleanup failed', { folderId, err });
        }
        folderId = winningFolderId;
      }
    }

    // Evidence links in the app point at this folder, so the observers need
    // Reader on it (best-effort; never fails the upload).
    await shareObservationFolderWithObservers({
      folderId,
      observerEmail: obs.observerEmail,
      coObserverEmails: obs.coObserverEmails,
    });

    // A reopened observation: make sure the observed staff member's
    // finalize-time folder grant is gone before adding a Draft file it would
    // cover. Throws (no upload) if Drive can't confirm that.
    if (obs.pdfDriveFileId) {
      await withdrawObservedFolderAccess({
        folderId,
        parentFolderId: PARENT_FOLDER_ID.value(),
        observedEmail: obs.observedEmail,
        pdfDriveFileId: obs.pdfDriveFileId,
        observationId,
      });
    }

    // Upload file to Drive
    const buffer = Buffer.from(base64Data, 'base64');
    const { fileId } = await uploadFileToFolder({
      folderId,
      filename: fileName,
      mimeType,
      body: buffer,
    });

    // Build driveFileRef. `uploadedAt` is a client-side Date because
    // Firestore doesn't allow `serverTimestamp()` inside arrayUnion
    // operands; the surrounding `lastModifiedAt` field captures the
    // authoritative server time.
    const fileRef = {
      driveFileId: fileId,
      name: fileName,
      mimeType,
      uploadedAt: new Date(),
      uploadedBy: userEmail,
    };

    // Append to evidenceLinks[componentId] atomically. If this fails
    // after the Drive upload succeeded, best-effort delete the orphan
    // so it doesn't pile up in the parent folder.
    try {
      await obsRef.update({
        [`evidenceLinks.${componentId}`]: FieldValue.arrayUnion(fileRef),
        lastModifiedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      try {
        const drive = await getDriveClient();
        await drive.files.delete({ fileId, supportsAllDrives: true });
      } catch (cleanupErr) {
        logger.warn('uploadEvidenceFile: orphan cleanup failed', { fileId, cleanupErr });
      }
      throw err;
    }

    return { driveFileId: fileId, name: fileName };
  },
);
