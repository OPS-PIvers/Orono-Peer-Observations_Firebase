/**
 * Response shapes of Cloud Functions callables, shared by the function that
 * returns them and the web client that reads them. Inputs live beside their
 * Zod schemas (e.g. `bookObservationSlotInput`); results have no runtime
 * validation, so they are plain types. Annotate each handler's return type
 * with its result here so a server change fails the web typecheck.
 */

/** Any callable that only reports success. */
export interface OkResult {
  ok: true;
}

/** The custom claims every rule and callable reads; `syncMyClaims` returns them. */
export interface StaffClaims {
  role: string | null;
  hasSpecialAccess: boolean;
  /** True for Administrator/Full Access roles and any staff with hasAdminAccess flag. */
  isAdmin: boolean;
}

/** `finalizeObservation` and `regenerateObservationPdf`: the fresh PDF's Drive ids. */
export interface ObservationPdfResult {
  pdfDriveFileId: string;
  driveFolderId: string;
  pdfWebViewLink: string;
}

/** `bookObservationSlot`. */
export interface BookObservationSlotResult {
  observationId: string;
  /** True when the admin conflict policy is 'warn' and the chosen time
   *  overlaps an event on the observer's real Google Calendar. */
  calendarConflictWarning?: boolean;
}

/** `rescheduleBooking`: `observationId` is null when the old slot had no
 *  observation to move. */
export type RescheduleBookingResult = Omit<BookObservationSlotResult, 'observationId'> & {
  observationId: string | null;
};

/** `assignObservationFromPreference`. */
export interface AssignObservationFromPreferenceResult {
  observationId: string;
}

/** `migrateRolesToSlugs`. */
export interface MigrateRolesToSlugsResult {
  staffMigrated: number;
  staffAlreadySlug: number;
  staffUnmatched: { email: string; rawRole: string }[];
  observationsMigrated: number;
  observationsAlreadySlug: number;
  observationsUnmatched: { observationId: string; rawRole: string }[];
}

/** `backfillScriptTagColors`. */
export interface BackfillScriptTagColorsResult {
  observationsScanned: number;
  observationsUpdated: number;
  spansUpdated: number;
  observationsSkipped: number;
}

/** `sendBulkManualEmail`. */
export interface SendBulkManualEmailResult {
  /** Deduplicated, valid recipients the request targeted. */
  requested: number;
  /** Recipients an email was actually queued for. */
  sent: number;
  /** Recipients dropped because they opted out of manual messages. */
  suppressed: string[];
}
