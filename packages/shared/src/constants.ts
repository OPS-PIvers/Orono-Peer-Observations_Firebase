/**
 * Cross-cutting constants used by web, functions, and pdf-renderer.
 *
 * Anything that's "policy" (role list, default settings) lives here.
 * Anything that's "configuration" (rate limits, app name, branding overrides)
 * lives in Firestore /appSettings/global so admins can edit it.
 */

/** The only email domain allowed to authenticate. */
export const ALLOWED_EMAIL_DOMAIN = 'orono.k12.mn.us';

/**
 * A string that passed isCanonicalStaffEmail. Branded so the check narrows
 * only one way: a plain `string` that fails it stays a `string` (with a bare
 * `value is string` predicate TypeScript narrowed it to `never`).
 */
export type CanonicalStaffEmail = string & { readonly __brand: 'CanonicalStaffEmail' };

/**
 * True when `value` is a canonical staff address: lowercase, no surrounding
 * whitespace or '/', on the district domain. Staff docs are keyed by this form, and
 * Firestore ids are case-sensitive, so anything else names a different doc
 * from the person it spells. Mirrors isCanonicalStaffEmail in firestore.rules.
 */
export function isCanonicalStaffEmail(value: unknown): value is CanonicalStaffEmail {
  return (
    typeof value === 'string' &&
    value === value.toLowerCase() &&
    /^[^@\s/]+@/.test(value) &&
    value.endsWith(`@${ALLOWED_EMAIL_DOMAIN}`) &&
    value.indexOf('@') === value.lastIndexOf('@')
  );
}

/** Firestore collection paths — single source of truth. */
export const COLLECTIONS = {
  staff: 'staff',
  roles: 'roles',
  modules: 'modules',
  buildings: 'buildings',
  rubrics: 'rubrics',
  roleYearMappings: 'roleYearMappings',
  observations: 'observations',
  /** Server-written, teacher-safe projection of each observation; see
   *  schema/teacherView.ts. */
  teacherViews: 'teacherViews',
  workProductQuestions: 'workProductQuestions',
  emailTemplates: 'emailTemplates',
  appSettings: 'appSettings',
  auditLog: 'auditLog',
  transcriptionJobs: 'transcriptionJobs',
  aiUsageDaily: 'aiUsageDaily',
  aiUsageEvents: 'aiUsageEvents',
  mail: 'mail',
  dashboardQuickMaterials: 'dashboardQuickMaterials',
  buildingSchedules: 'buildingSchedules',
  signupFields: 'signupFields',
  observationWindows: 'observationWindows',
  /** Server-written, per-invitee projection of each window; see
   *  schema/windowInviteView.ts. */
  windowInviteViews: 'windowInviteViews',
  userCalendarTokens: 'userCalendarTokens',
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

/** Subcollections under /observationWindows/{windowId}. */
export const WINDOW_SUBCOLLECTIONS = {
  slots: 'slots',
  preferences: 'preferences',
} as const;

/** Subcollections under /modules/{moduleId}. */
export const MODULE_SUBCOLLECTIONS = {
  items: 'items',
} as const;

/** Subcollections under /staff/{email}. */
export const STAFF_SUBCOLLECTIONS = {
  moduleProgress: 'moduleProgress',
  /** Evaluator check-offs for steps not tied to an observation. */
  stepChecks: 'stepChecks',
} as const;

/** Subcollections under /observations/{observationId}. */
export const OBSERVATION_SUBCOLLECTIONS = {
  /** Evaluator check-offs for steps tied to this observation. */
  stepChecks: 'stepChecks',
  /** The last script auto-tag result (server-only; see suggestScriptTags). */
  scriptAutoTagRuns: 'scriptAutoTagRuns',
} as const;

/** Subcollections under /buildingSchedules/{buildingId}. */
export const BUILDING_SCHEDULE_SUBCOLLECTIONS = {
  /** Archived year snapshots and the staged next-year draft. */
  versions: 'versions',
} as const;

/** Observation window lifecycle states. */
export const OBSERVATION_WINDOW_STATUS = {
  open: 'open',
  partiallyBooked: 'partially-booked',
  fullyBooked: 'fully-booked',
  cancelled: 'cancelled',
  expired: 'expired',
} as const;

export type ObservationWindowStatus =
  (typeof OBSERVATION_WINDOW_STATUS)[keyof typeof OBSERVATION_WINDOW_STATUS];

/** Slot states within a window. */
export const OBSERVATION_SLOT_STATUS = {
  available: 'available',
  booked: 'booked',
  blocked: 'blocked',
} as const;

export type ObservationSlotStatus =
  (typeof OBSERVATION_SLOT_STATUS)[keyof typeof OBSERVATION_SLOT_STATUS];

/** Why an otherwise-available slot is blocked. */
export const SLOT_BLOCKED_REASON = {
  noSchool: 'no-school',
  peConflict: 'pe-conflict',
  windowCancelled: 'window-cancelled',
} as const;

export type SlotBlockedReason = (typeof SLOT_BLOCKED_REASON)[keyof typeof SLOT_BLOCKED_REASON];

/** Observation lifecycle states. */
export const OBSERVATION_STATUS = {
  draft: 'Draft',
  finalized: 'Finalized',
} as const;

export type ObservationStatus = (typeof OBSERVATION_STATUS)[keyof typeof OBSERVATION_STATUS];

/** Observation types (carried over from GAS Constants.js). */
export const OBSERVATION_TYPES = {
  standard: 'Standard',
  workProduct: 'Work Product',
  instructionalRound: 'Instructional Round',
} as const;

export type ObservationType = (typeof OBSERVATION_TYPES)[keyof typeof OBSERVATION_TYPES];

/** Observation years 1-3 + probationary years 1-3. */
export const OBSERVATION_YEARS = [1, 2, 3, 4, 5, 6] as const;
export type ObservationYear = (typeof OBSERVATION_YEARS)[number];

/** Probationary year mapping (matches GAS Constants.js semantics). */
export const PROB_YEARS = { p1: 4, p2: 5, p3: 6 } as const;
