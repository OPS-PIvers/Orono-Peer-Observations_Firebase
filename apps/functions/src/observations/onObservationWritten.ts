import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { defineString } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { Timestamp } from 'firebase-admin/firestore';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  OBSERVATION_TYPES,
  displayYear,
  observationWasFinalized,
  type EmailTriggerType,
} from '@ops/shared';
import { getSheetsClient } from '../lib/sheets.js';
import {
  DRIVE_SECRETS,
  DRIVE_SERVICE_ACCOUNT,
  assertObservationFolder,
  deleteObservationFolder,
  removeReaderFromFile,
  shareObservationFolderWithObservers,
} from '../lib/drive.js';
import { APP_URL, formatDate, observerNameOf, sendTemplatedEmail } from '../lib/emailUtils.js';
import { isStaffBackedEmail } from '../lib/observee.js';
import { GOOGLEAPIS_MEMORY } from '../lib/memory.js';

if (getApps().length === 0) initializeApp();

/**
 * Google Sheet ID of the "Observation Master Log" — admins create this
 * sheet, share with the SA as Editor, and set this env var. When unset
 * (e.g., before Phase 0h ops setup) the trigger no-ops gracefully.
 */
const MASTER_LOG_SHEET_ID = defineString('MASTER_LOG_SHEET_ID');
const PARENT_FOLDER_ID = defineString('DRIVE_PARENT_FOLDER_ID');

const HEADER_ROW = [
  'Observation ID',
  'Observer Email',
  'Observed Email',
  'Observed Name',
  'Role',
  'Year',
  'Type',
  'Status',
  'Created',
  'Finalized',
  'Observation Name',
  'Observation Date',
  'Drive Folder',
  'PDF',
];

/** Fields that, when changed, warrant a Sheet sync. Component notes,
 *  per-question proficiency, evidence links, etc. don't move the sheet —
 *  the sheet is for admin-level metadata browsing. */
const MEANINGFUL_FIELDS = [
  'status',
  'observationName',
  'observationDate',
  'finalizedAt',
  'pdfDriveFileId',
  'driveFolderId',
  'observerEmail',
  'observedEmail',
  'observedName',
  'observedRole',
  'observedYear',
  'type',
] as const;

type ObsLike = Record<string, unknown>;

/**
 * Mirror observation metadata into a Google Sheet so admins can browse
 * outside the app (filter by status, sort by date, etc.).
 *
 * Triggered on every /observations write but bails when no
 * admin-relevant field changed — this keeps the autosave-heavy Draft
 * editing flow from spamming the Sheets API.
 */
export const onObservationWritten = onDocumentWritten(
  {
    document: 'observations/{observationId}',
    region: 'us-central1',
    serviceAccount: DRIVE_SERVICE_ACCOUNT,
    secrets: DRIVE_SECRETS,
    memory: GOOGLEAPIS_MEMORY,
    // Serialize: each invocation does 2 Sheet reads + 1 write, and the
    // free Sheets API quota is 60 read + 60 write per minute. Allowing
    // 20 parallel instances during a bulk import (or any burst) trips
    // the quota, drops rows, and surfaces as 429s in the function logs.
    // One instance at a time keeps everything orderly; the trigger work
    // is fast enough that serialization isn't a UX concern.
    maxInstances: 1,
    concurrency: 1,
  },
  async (event) => {
    const sheetId = MASTER_LOG_SHEET_ID.value();

    const beforeData = event.data?.before.exists
      ? (event.data.before.data() as ObsLike | undefined)
      : null;
    const afterData = event.data?.after.exists
      ? (event.data.after.data() as ObsLike | undefined)
      : null;

    if (!afterData) {
      // Deletion — clean up Drive (Drafts only) and mark the Sheet row.
      await handleDeletion(sheetId, event.params.observationId, beforeData);
      return;
    }

    // Detect creation: before didn't exist, after does
    const isNewObservation = !beforeData && !!afterData;
    if (isNewObservation && afterData['observedEmail']) {
      await sendCreatedEmail(event.params.observationId, afterData);
    }

    // Acknowledged: tell the observer the staff member confirmed receipt.
    if (beforeData && isNewlyAcknowledged(beforeData, afterData)) {
      await sendAcknowledgedEmail(event.params.observationId, afterData);
    }

    // Co-observers added or removed after the Drive folder exists: grant or
    // revoke their folder Reader so Drive links match who the app lets in.
    if (beforeData) {
      await syncCoObserverFolderAccess(event.params.observationId, beforeData, afterData);
    }

    // Sheet sync (only when MASTER_LOG_SHEET_ID is configured)
    if (!sheetId) {
      logger.info('onObservationWritten: MASTER_LOG_SHEET_ID unset, skipping sheet sync');
      return;
    }
    if (beforeData && !hasMeaningfulChange(beforeData, afterData)) {
      return;
    }

    try {
      await syncRow(sheetId, event.params.observationId, afterData);
    } catch (err) {
      // Don't let Sheet sync failures cascade — log and move on. Admins
      // get out-of-sync rows in the worst case.
      logger.error('onObservationWritten: sync failed', err);
    }
  },
);

/**
 * Which co-observers this write added and removed. Emails are compared
 * lowercased. A removed co-observer who is still the observer or the
 * observed staff member keeps folder access, so they are not reported as
 * removed. Pure + exported for unit tests.
 */
export function coObserverChanges(
  before: ObsLike,
  after: ObsLike,
): { added: string[]; removed: string[] } {
  const emails = (data: ObsLike): Set<string> => {
    const raw: unknown = data['coObserverEmails'];
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw.filter((e): e is string => typeof e === 'string' && e !== '').map((e) => e.toLowerCase()),
    );
  };
  const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '');
  const prev = emails(before);
  const next = emails(after);
  const keep = new Set([lower(after['observerEmail']), lower(after['observedEmail'])]);
  return {
    added: [...next].filter((e) => !prev.has(e)),
    removed: [...prev].filter((e) => !next.has(e) && !keep.has(e)),
  };
}

async function syncCoObserverFolderAccess(
  observationId: string,
  before: ObsLike,
  after: ObsLike,
): Promise<void> {
  const folderId = after['driveFolderId'];
  // No folder yet: the first audio/evidence upload creates it and shares it
  // with every observer, co-observers included.
  if (typeof folderId !== 'string' || !folderId) return;
  const { added, removed } = coObserverChanges(before, after);
  if (added.length > 0) {
    // Share only the observation's own folder, never whatever driveFolderId
    // happens to name. Revoking (below) is safe on any folder.
    let shareable = true;
    try {
      await assertObservationFolder({
        folderId,
        parentFolderId: PARENT_FOLDER_ID.value(),
        observationId,
      });
    } catch (err) {
      shareable = false;
      logger.error('onObservationWritten: co-observer folder share refused', {
        observationId,
        folderId,
        err,
      });
    }
    if (shareable) {
      await shareObservationFolderWithObservers({
        folderId,
        observerEmail: typeof after['observerEmail'] === 'string' ? after['observerEmail'] : '',
        coObserverEmails: added,
      });
    }
  }
  for (const email of removed) {
    try {
      await removeReaderFromFile({ fileId: folderId, email });
    } catch (err) {
      logger.warn('onObservationWritten: co-observer unshare failed (non-fatal)', {
        observationId,
        email,
        err,
      });
    }
  }
}

/** True when this write is the staff member acknowledging the observation
 *  (acknowledgedAt went from unset to set). A reopen clears it, so a
 *  re-finalized observation can be acknowledged — and notified — again. */
export function isNewlyAcknowledged(before: ObsLike, after: ObsLike): boolean {
  return before['acknowledgedAt'] == null && after['acknowledgedAt'] != null;
}

/** The observation.created.* email to the observed staff member. */
async function sendCreatedEmail(observationId: string, data: ObsLike): Promise<void> {
  const obsType = data['type'] as string | undefined;
  const triggerType: EmailTriggerType =
    obsType === OBSERVATION_TYPES.workProduct
      ? 'observation.created.workProduct'
      : obsType === OBSERVATION_TYPES.instructionalRound
        ? 'observation.created.instructionalRound'
        : 'observation.created.standard';

  try {
    const db = getFirestore();
    const observedEmail = data['observedEmail'] as string;
    // The create rule requires a staff-backed observedEmail; re-check before
    // mailing so no other write path can relay to an outside inbox.
    if (!(await isStaffBackedEmail(db, observedEmail))) {
      logger.warn('onObservationWritten: observedEmail has no staff record, no creation email', {
        observationId,
        observedEmail,
      });
      return;
    }
    const observedName = data['observedName'] as string;
    const observerEmail = (data['observerEmail'] as string | undefined) ?? '';
    const observedRole = data['observedRole'] as string;
    const observedYear = String((data['observedYear'] as number | string | undefined) ?? '');
    const obsDate = formatDate(data['observationDate']);
    const obsName = (data['observationName'] as string | undefined) ?? '';

    await sendTemplatedEmail({
      db,
      triggerType,
      to: observedEmail,
      vars: {
        observerName: observerNameOf(data),
        observerEmail,
        observedName,
        observedEmail,
        observedRole,
        observedYear,
        observationDate: obsDate,
        observationName: obsName,
        observationType: obsType ?? '',
      },
      mailDocId: `created-${observationId}`,
      auditDetails: { observationId, triggerType },
    });
  } catch (emailErr) {
    logger.error('onObservationWritten: creation email failed (non-fatal)', emailErr);
  }
}

async function sendAcknowledgedEmail(observationId: string, data: ObsLike): Promise<void> {
  const observerEmail = (data['observerEmail'] as string | undefined) ?? '';
  if (!observerEmail) return;
  try {
    await sendTemplatedEmail({
      db: getFirestore(),
      triggerType: 'observation.acknowledged',
      to: observerEmail,
      vars: {
        observerName: observerNameOf(data),
        observerEmail,
        observedName: (data['observedName'] as string | undefined) ?? '',
        observedEmail: (data['observedEmail'] as string | undefined) ?? '',
        observationDate: formatDate(data['observationDate']),
        observationName: (data['observationName'] as string | undefined) ?? '',
        observationType: (data['type'] as string | undefined) ?? '',
        acknowledgedDate: formatDate(data['acknowledgedAt']),
        observationLink: `${APP_URL}/observations/${encodeURIComponent(observationId)}`,
      },
      // One notice per finalize cycle: keyed on finalizedAt so a reopened and
      // re-finalized observation's second acknowledgment gets its own send.
      mailDocId: `acknowledged-${observationId}-${timestampKey(data['finalizedAt'])}`,
      auditDetails: { observationId, triggerType: 'observation.acknowledged' },
    });
  } catch (err) {
    logger.error('onObservationWritten: acknowledged email failed (non-fatal)', err);
  }
}

/** Millisecond key for a Firestore Timestamp/Date, or 'none'. */
function timestampKey(value: unknown): string {
  if (value instanceof Timestamp) return String(value.toMillis());
  if (value instanceof Date) return String(value.getTime());
  return 'none';
}

function hasMeaningfulChange(before: ObsLike, after: ObsLike): boolean {
  for (const field of MEANINGFUL_FIELDS) {
    const a = JSON.stringify(stableValue(before[field]));
    const b = JSON.stringify(stableValue(after[field]));
    if (a !== b) return true;
  }
  return false;
}

/** Normalize Firestore Timestamps + Date-likes for stable JSON compare. */
function stableValue(value: unknown): unknown {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return value;
}

async function syncRow(sheetId: string, observationId: string, data: ObsLike): Promise<void> {
  const sheets = await getSheetsClient();

  // Ensure header is present (idempotent — only writes if A1 is empty).
  const head = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: 'A1:N1',
  });
  if (!head.data.values || head.data.values.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: 'A1:N1',
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [HEADER_ROW] },
    });
  }

  // Find existing row by observationId in column A (never the header row).
  const rowNumber = await findObservationRow(sheets, sheetId, observationId);

  const row = buildRow(observationId, data);

  if (rowNumber === null) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: 'A1:N1',
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });
  } else {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `A${String(rowNumber)}:N${String(rowNumber)}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [row] },
    });
  }
}

/**
 * 1-based sheet row holding this observation, or null when it has none.
 * Observation ids are client-chosen document ids, so the lookup must not
 * let one resolve to the header: row 1 is never searched, and an id equal
 * to a header cell (e.g. "Observation ID") just gets its own row. Cells are
 * read as stored (UNFORMATTED_VALUE), not as displayed, and compared as
 * text; `idCell` writes the id as text so what is stored is what we compare.
 */
export async function findObservationRow(
  sheets: Awaited<ReturnType<typeof getSheetsClient>>,
  sheetId: string,
  observationId: string,
): Promise<number | null> {
  const colA = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: 'A:A',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const cells = colA.data.values ?? [];
  // Index 0 is the header row.
  for (let i = 1; i < cells.length; i++) {
    const cell: unknown = cells[i]?.[0];
    if (typeof cell === 'string' && cell === observationId) return i + 1;
  }
  return null;
}

/** The id cell, forced to plain text. The rows are written USER_ENTERED, so
 *  an id Sheets would reformat ("00123" -> 123, "1e3" -> 1000, a leading
 *  apostrophe dropped) would never match its own row again and every later
 *  change would append a duplicate. A leading apostrophe makes Sheets store
 *  the rest verbatim as text, formula characters included. Lookups read the
 *  stored value, which does not include the apostrophe. */
function idCell(observationId: string): string {
  return `'${observationId}`;
}

/** The Master Log row for an observation. Every cell goes through
 *  `sheetText` (the id through `idCell`) because the rows are written
 *  USER_ENTERED. */
export function buildRow(observationId: string, data: ObsLike): string[] {
  const row = [
    idCell(observationId),
    asString(data['observerEmail']),
    asString(data['observedEmail']),
    asString(data['observedName']),
    asString(data['observedRole']),
    formatYear(data['observedYear']),
    asString(data['type']),
    asString(data['status']),
    formatTimestamp(data['createdAt']),
    formatTimestamp(data['finalizedAt']),
    asString(data['observationName']),
    formatTimestamp(data['observationDate']),
    driveFolderUrl(data['driveFolderId']),
    pdfUrl(data['pdfDriveFileId']),
  ];
  // The id cell is already text-forced; sheetText leaves a leading apostrophe alone.
  return row.map(sheetText);
}

/** The row left behind for a deleted observation: the id and who was
 *  involved, everything else cleared, status stamped [DELETED]. */
export function buildDeletedRow(
  observationId: string,
  beforeData: ObsLike | null | undefined,
): string[] {
  return [
    idCell(observationId),
    asString(beforeData?.['observerEmail']),
    asString(beforeData?.['observedEmail']),
    asString(beforeData?.['observedName']),
    '',
    '',
    asString(beforeData?.['type']),
    '[DELETED]',
    '',
    '',
    '',
    '',
    '',
    '',
  ].map(sheetText);
}

/** Keeps a cell from being read as a formula. The rows are written
 *  USER_ENTERED so the Drive links stay clickable, which means Sheets parses
 *  each cell as if someone typed it. Names, types, roles and the document id
 *  are all client-chosen strings, so one starting with `=`, `+`, `-`, `@`
 *  (or a tab or line break before one) could plant a live formula in the
 *  district log. A leading apostrophe makes Sheets store the rest as plain
 *  text and is not shown in the cell. */
export function sheetText(value: string): string {
  return /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function formatYear(value: unknown): string {
  if (typeof value !== 'number') return '';
  return `Year ${String(displayYear(value))}`;
}

function formatTimestamp(value: unknown): string {
  if (!value) return '';
  let ms: number | null = null;
  if (value instanceof Timestamp) ms = value.toMillis();
  else if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'number') ms = value;
  else if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) ms = parsed;
  }
  if (ms === null) return '';
  return new Date(ms).toISOString();
}

function driveFolderUrl(folderId: unknown): string {
  if (typeof folderId !== 'string' || folderId.length === 0) return '';
  return `https://drive.google.com/drive/folders/${folderId}`;
}

function pdfUrl(fileId: unknown): string {
  if (typeof fileId !== 'string' || fileId.length === 0) return '';
  return `https://drive.google.com/file/d/${fileId}/view`;
}

/** The Drive folder to remove with a deleted observation: only a Draft that
 *  was never finalized. A reopened Draft's folder holds the PDF the teacher
 *  was already sent. */
export function draftFolderToDelete(beforeData: ObsLike | null | undefined): string | null {
  if (beforeData?.['status'] !== 'Draft' || observationWasFinalized(beforeData)) return null;
  const folderId = beforeData['driveFolderId'];
  return typeof folderId === 'string' && folderId !== '' ? folderId : null;
}

async function handleDeletion(
  sheetId: string,
  observationId: string,
  beforeData: ObsLike | null | undefined,
): Promise<void> {
  // 1. Delete the Drive folder for never-finalized Drafts only. Finalized
  //    observations have their folder shared with the observed staff member —
  //    deleting it would revoke their access to audio, evidence, and the PDF.
  //    A reopened observation is a Draft again but its folder still holds
  //    the PDF the teacher was sent, so it is kept too.
  const folderToDelete = draftFolderToDelete(beforeData);
  if (folderToDelete) {
    try {
      // Refuses (and logs) anything that isn't a direct child of the parent
      // folder, so a bad driveFolderId can't empty someone else's folder.
      await deleteObservationFolder({
        folderId: folderToDelete,
        parentFolderId: PARENT_FOLDER_ID.value(),
      });
    } catch (err) {
      logger.warn('onObservationWritten: Drive folder cleanup failed', { observationId, err });
    }
  }

  // 2. Mark the Sheet row as [DELETED] so the admin log stays accurate.
  if (!sheetId) return;
  try {
    const sheets = await getSheetsClient();
    const rowNumber = await findObservationRow(sheets, sheetId, observationId);
    if (rowNumber === null) return;
    // Preserve the observation ID in column A so the row remains identifiable,
    // clear all other metadata, and stamp status as [DELETED].
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `A${String(rowNumber)}:N${String(rowNumber)}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [buildDeletedRow(observationId, beforeData)] },
    });
  } catch (err) {
    logger.error('onObservationWritten: Sheet row cleanup failed', err);
  }
}
