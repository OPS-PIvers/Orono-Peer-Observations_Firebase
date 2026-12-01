import { z } from 'zod';
import { driveFileRef, email, isoDate, tiptapDoc } from './common.js';
import { staffYear } from './staff.js';
import { componentId, proficiencyLevel, rubricDomain } from './rubric.js';
import { signupFieldAnswer } from './signupField.js';
import { OBSERVATION_STATUS, OBSERVATION_TYPES } from '../constants.js';

/**
 * /observations/{observationId} — observation records.
 *
 * Lifecycle: Draft (mutable, only the observer + admins can read/write) →
 * Finalized (immutable; observed staff member gains read access; PDF +
 * Drive folder shared; email sent).
 *
 * Per-component state lives in three parallel maps keyed on componentId:
 *   - `observationData` — proficiency selection + look-fors selected
 *   - `componentNotes` — per-component rich-text notes (Tiptap JSON)
 *   - `evidenceLinks` — Drive file refs attached per component
 *
 * The "script" editor is a separate Tiptap doc with paragraph-level
 * componentTags linking script segments back to rubric components.
 *
 * Audio recordings live as Drive files; their ids accumulate in
 * `audioDriveFileIds`. When a transcription job completes, the resulting
 * text lands in `transcripts[audioFileId]`.
 */

/** Longest label an observer can give an audio recording. */
export const RECORDING_LABEL_MAX = 80;

/**
 * Largest audio file an observer can add, recorded in the app or uploaded
 * from Drive. Uploads go to `uploadAudio` in pieces (Cloud Functions reject
 * any single request over 32 MiB), so this is a sanity cap, not a platform
 * limit: over three hours of an iPhone Voice Memo (about 1 MB a minute),
 * and small enough for the transcription worker to hold in memory.
 */
export const MAX_AUDIO_UPLOAD_BYTES = 200 * 1024 * 1024;

/**
 * Size of each piece the browser sends to `uploadAudio`. Drive's resumable
 * upload needs every piece but the last to be a multiple of 256 KiB, and the
 * request has to stay under the 32 MiB Cloud Functions limit.
 */
export const AUDIO_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export const observationStatus = z.enum([OBSERVATION_STATUS.draft, OBSERVATION_STATUS.finalized]);
export const observationType = z.enum([
  OBSERVATION_TYPES.standard,
  OBSERVATION_TYPES.workProduct,
  OBSERVATION_TYPES.instructionalRound,
]);

/** State stored per rubric component. */
export const observationComponentEntry = z.object({
  proficiency: proficiencyLevel.nullable().default(null),
  selectedLookForIds: z.array(z.string()).default([]),
  /** Free-text scratch notes (separate from the rich-text componentNotes
   *  map below — that one is for formatted long-form prose). */
  scratchNotes: z.string().default(''),
});
export type ObservationComponentEntry = z.infer<typeof observationComponentEntry>;

/** componentTag — links a Tiptap script paragraph to a rubric component.
 *  Stored alongside the script doc so the editor can render highlights. */
export const componentTag = z.object({
  /** Stable ID assigned by the editor when the tag is created. */
  id: z.string().min(1),
  componentId,
  /** Tiptap document position (start, end) — opaque to consumers. */
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
});
export type ComponentTag = z.infer<typeof componentTag>;

/** Work product answers (replaces the deprecated WorkProductAnswers sheet).
 *  `answer` is a Tiptap JSON document for anything answered through the
 *  current rich-text form; it stays a plain string for legacy answers saved
 *  before the Tiptap upgrade so older observations keep parsing/rendering
 *  without a data migration. */
export const workProductAnswer = z.object({
  questionId: z.string().min(1),
  /** The question's text when this answer was saved, so editing or deleting
   *  the question later never changes or orphans a past response. Absent on
   *  answers saved before it was captured. */
  questionText: z.string().optional(),
  /** The question's Planning ('pre') / Reflection ('post') phase, kept for
   *  the same reason. */
  questionPhase: z.enum(['pre', 'post']).optional(),
  answer: z.union([z.string(), tiptapDoc]).default(''),
  updatedAt: isoDate,
});
export type WorkProductAnswer = z.infer<typeof workProductAnswer>;

/** True iff a work product answer has non-empty content, whether stored as
 *  a legacy plain string or a Tiptap JSON document. Accepts `unknown` so
 *  callers reading raw (unvalidated) Firestore data can use it directly. */
export function workProductAnswerHasText(answer: unknown): boolean {
  if (answer == null) return false;
  if (typeof answer === 'string') return answer.trim() !== '';
  return tiptapNodeHasText(answer);
}

function tiptapNodeHasText(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const n = node as { type?: unknown; text?: unknown; content?: unknown };
  if (n.type === 'text' && typeof n.text === 'string' && n.text.trim() !== '') return true;
  if (Array.isArray(n.content)) return n.content.some(tiptapNodeHasText);
  return false;
}

/** True once an observation has been finalized at least once: it has a PDF
 *  the observed staff member was sent. A reopened observation is a Draft
 *  again but keeps its `pdfDriveFileId` (see reopenObservation). */
export function observationWasFinalized(obs: { readonly pdfDriveFileId?: unknown }): boolean {
  const pdf = obs.pdfDriveFileId;
  return typeof pdf === 'string' && pdf !== '';
}

/** True if anyone has recorded anything on the observation: ratings,
 *  notes, script, tags, evidence, audio, meeting notes or dates, the
 *  teacher's answers, or a finalized PDF. Accepts raw (unvalidated)
 *  Firestore data, so absent fields and legacy shapes are fine. */
export function observationHasRecordedContent(obs: Record<string, unknown>): boolean {
  if (observationWasFinalized(obs)) return true;
  const nonEmptyArray = (v: unknown) => Array.isArray(v) && v.length > 0;
  const entries = (v: unknown): unknown[] =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.values(v) : [];

  const rated = entries(obs['observationData']).some((e) => {
    if (!e || typeof e !== 'object') return false;
    const entry = e as {
      proficiency?: unknown;
      selectedLookForIds?: unknown;
      scratchNotes?: unknown;
    };
    return (
      entry.proficiency != null ||
      nonEmptyArray(entry.selectedLookForIds) ||
      (typeof entry.scratchNotes === 'string' && entry.scratchNotes.trim() !== '')
    );
  });
  if (rated) return true;
  if (entries(obs['componentNotes']).some(tiptapNodeHasText)) return true;
  if (entries(obs['evidenceLinks']).some(nonEmptyArray)) return true;
  if (nonEmptyArray(obs['componentTags']) || nonEmptyArray(obs['audioDriveFileIds'])) return true;
  for (const key of [
    'scriptDoc',
    'preObsNotes',
    'postObsNotes',
    'goalsNextSteps',
    'goalsResponse',
  ]) {
    if (tiptapNodeHasText(obs[key])) return true;
  }
  if (obs['preObsDate'] != null || obs['postObsDate'] != null) return true;
  const answers = obs['workProductAnswers'];
  return (
    Array.isArray(answers) &&
    answers.some((a) => workProductAnswerHasText((a as { answer?: unknown } | null)?.answer))
  );
}

/**
 * What the observed staff member may see on a Draft. Enforced on the server:
 * the observed teacher can't read a Draft observation (firestore.rules) and
 * reads its `/teacherViews` copy instead, which carries only the shared
 * content (teacherView.ts). The editor's own gating stays as a second layer.
 * All off by
 * default, per observation, no district default; on finalize everything is
 * visible regardless. Rubric criteria and the teacher's own questions are
 * never withheld.
 */
export const draftVisibility = z.object({
  /** Proficiency selections. */
  ratings: z.boolean().default(false),
  /** Look-fors checked per component. Absent on observations whose sharing
   *  predates this switch: there look-fors went with `ratings`, so an absent
   *  value follows `ratings` (see effectiveDraftVisibility). setDraftVisibility
   *  only stores it once someone flips it, so the release without this switch
   *  keeps its old behavior. */
  lookFors: z.boolean().optional(),
  /** Per-component manual notes. */
  notes: z.boolean().default(false),
  /** Drive evidence links per component. */
  evidence: z.boolean().default(false),
  /** The live script and its component tags. */
  script: z.boolean().default(false),
  /** The evaluator's Planning / Reflection / Goals & Next Steps meeting
   *  notes (dates stay visible). */
  meetingNotes: z.boolean().default(false),
});
export type DraftVisibility = z.infer<typeof draftVisibility>;
/** Every switch resolved to on or off (see effectiveDraftVisibility). */
export type SharedDraftVisibility = { [K in keyof DraftVisibility]-?: boolean };

export const DRAFT_VISIBILITY_HIDDEN: SharedDraftVisibility = {
  ratings: false,
  lookFors: false,
  notes: false,
  evidence: false,
  script: false,
  meetingNotes: false,
};

/** The switches as they apply, read from raw (unvalidated) or parsed
 *  `draftVisibility`: anything but `true` is off, and an absent `lookFors`
 *  follows `ratings` (they were one switch before). */
export function effectiveDraftVisibility(raw: unknown): SharedDraftVisibility {
  const on = (key: keyof DraftVisibility) =>
    !!raw && typeof raw === 'object' && Reflect.get(raw, key) === true;
  const storedLookFors: unknown =
    raw && typeof raw === 'object' ? Reflect.get(raw, 'lookFors') : undefined;
  return {
    ratings: on('ratings'),
    lookFors: typeof storedLookFors === 'boolean' ? storedLookFors : on('ratings'),
    notes: on('notes'),
    evidence: on('evidence'),
    script: on('script'),
    meetingNotes: on('meetingNotes'),
  };
}

/** Frozen copy of the rubric content an observation was scored against,
 *  captured server-side at finalize time (finalizeObservation) and
 *  re-captured on PDF regeneration. Domains are resolved by
 *  resolveReportDomains: the observed role/year's assigned components plus
 *  any other component the evaluator rated, noted or tagged (falling back to
 *  the full rubric when no mapping narrows it) so the
 *  finalized read-only view renders the historical criteria text even after
 *  the live rubric is edited. Cleared on reopen — re-finalizing re-captures
 *  it. Absent/null on legacy finalized docs, which fall back to the live
 *  rubric. */
export const observationRubricSnapshot = z.object({
  rubricId: z.string().min(1),
  displayName: z.string().trim().min(1),
  domains: z.array(rubricDomain).min(1),
  /** Flattened component ids of `domains`, in display order. */
  assignedComponentIds: z.array(componentId).default([]),
  capturedAt: isoDate,
});
export type ObservationRubricSnapshot = z.infer<typeof observationRubricSnapshot>;

/** Display metadata for one audio recording, stored at
 *  `audioRecordings[driveFileId]`. Written server-side only: `uploadAudio`
 *  on upload, `renameRecording` for the label, `backfillRecordingMetadata`
 *  for recordings made before this map existed (recordedAt from the Drive
 *  file's createdTime; duration unknown). */
export const audioRecordingMeta = z.object({
  recordedAt: isoDate,
  /** Whole seconds, measured on the client while recording; null when unknown. */
  durationSec: z.number().int().nonnegative().nullable().default(null),
  /** Observer-chosen name; empty means "Recording N". */
  label: z.string().trim().max(RECORDING_LABEL_MAX).default(''),
});
export type AudioRecordingMeta = z.infer<typeof audioRecordingMeta>;

/**
 * Whether `value` is usable as the id of a document directly under
 * `/observations`: a single Firestore document-id segment. Callables and
 * HTTP functions build `observations/<id>` from client input, so an id with a
 * `/` would address a document in a subcollection (a forged stand-in for the
 * observation) instead of the observation itself.
 */
export function isObservationDocId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1500 &&
    !value.includes('/') &&
    value !== '.' &&
    value !== '..' &&
    !/^__.*__$/.test(value) &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Zod form of {@link isObservationDocId} for callable inputs. */
export const observationDocId = z.string().refine(isObservationDocId, 'Invalid observation id');

export const observation = z.object({
  observationId: z.string().min(1),

  // Participants (denormalized at create time so historical observations
  // survive role/name changes).
  observerEmail: email,
  /** Observer's display name, denormalized at create time so the observed
   *  staff member's dashboard can show who their PE is without needing read
   *  access to the observer's /staff doc. Empty on legacy docs. */
  observerName: z.string().trim().default(''),
  /** Observer's role at create time (SPECIAL_ROLES value), readable by the
   *  observed teacher, who can't read the observer's /staff doc. Absent on
   *  docs created before it was recorded. */
  observerRole: z.string().nullable().optional(),
  observedEmail: email,
  observedName: z.string().trim().min(1),
  observedRole: z.string().trim().min(1),
  observedYear: staffYear,
  observedBuildings: z.array(z.string()).default([]),

  // Lifecycle
  status: observationStatus.default(OBSERVATION_STATUS.draft),
  type: observationType.default(OBSERVATION_TYPES.standard),
  /** Which Planning / Reflection question set this observation uses,
   *  resolved once at creation (see resolveQuestionSetId). Absent on older
   *  docs, which use the district set (GLOBAL_QUESTION_SET). */
  questionSetId: z.string().optional(),

  // Free-form metadata
  observationName: z.string().trim().max(200).default(''),
  observationDate: isoDate,

  // Per-component state
  observationData: z.record(componentId, observationComponentEntry).default({}),
  componentNotes: z.record(componentId, tiptapDoc).default({}),
  evidenceLinks: z.record(componentId, z.array(driveFileRef)).optional(),

  // Script editor (live note-taking)
  scriptDoc: tiptapDoc.optional(),
  componentTags: z.array(componentTag).default([]),

  /** Other observers the owner shared this observation with (lowercased
   *  emails). They view it and edit the Draft's content; see
   *  observationAccessFor. Absent on older docs. */
  coObserverEmails: z.array(z.email()).max(10).default([]),

  /** Observer-controlled draft sharing switchboard — see draftVisibility. */
  draftVisibility: draftVisibility.default(DRAFT_VISIBILITY_HIDDEN),

  // Work product answers (only when type === 'Work Product')
  workProductAnswers: z.array(workProductAnswer).optional(),

  // Pre/post observation meeting notes (added Phase 2)
  preObsDate: isoDate.optional(),
  preObsNotes: tiptapDoc.optional(),
  postObsDate: isoDate.optional(),
  postObsNotes: tiptapDoc.optional(),
  /** Goals & Next Steps, on every observation.
   *  `goalsResponse` is the observed teacher's own response, always visible
   *  to them; `goalsNextSteps` is the evaluator's notes, withheld from the
   *  teacher on a Draft with the other meeting notes. */
  goalsResponse: tiptapDoc.optional(),
  goalsNextSteps: tiptapDoc.optional(),

  // Audio + transcripts
  audioDriveFileIds: z.array(z.string()).default([]),
  transcripts: z.record(z.string(), z.string()).default({}),
  /** Per-recording display metadata, keyed by Drive file id — see
   *  audioRecordingMeta. Legacy recordings have no entry until the
   *  backfillRecordingMetadata callable fills one from Drive. */
  audioRecordings: z.record(z.string(), audioRecordingMeta).optional(),

  // Drive linkage (set on first attachment / on finalize)
  driveFolderId: z.string().nullable().default(null),
  pdfDriveFileId: z.string().nullable().default(null),

  /** Rubric content frozen at finalize time — see observationRubricSnapshot. */
  rubricSnapshot: observationRubricSnapshot.nullable().default(null),

  // Audit timestamps
  createdAt: isoDate,
  lastModifiedAt: isoDate,
  finalizedAt: isoDate.nullable().default(null),

  /** Set when the observed staff member acknowledges the finalized
   *  observation from their dashboard. Only writable by the observed
   *  staff member, and only after `status === 'Finalized'`. */
  acknowledgedAt: isoDate.nullable().default(null),
  acknowledgedBy: email.optional(),
  /** When the one "please acknowledge" reminder went out (server-written by
   *  scheduledEmailReminders; cleared on reopen). */
  acknowledgeReminderSentAt: isoDate.nullable().optional(),

  // Scheduling linkage (set server-side when an observation is created from
  // a booked slot; null/empty for manually-created observations).
  windowId: z.string().nullable().default(null),
  slotId: z.string().nullable().default(null),
  scheduledStartAt: isoDate.nullable().default(null),
  scheduledEndAt: isoDate.nullable().default(null),
  /** Google Calendar event ids, per attendee calendar. */
  gcalEventIds: z
    .object({ observer: z.string().optional(), observed: z.string().optional() })
    .default({}),
  /** Answers to the window's sign-up detail fields, captured at booking. */
  signupDetails: z.array(signupFieldAnswer).default([]),
});
export type Observation = z.infer<typeof observation>;

/** Subset accepted from the create-observation form. Most state defaults
 *  on the server; the client only chooses participants + type. */
export const observationCreateInput = z.object({
  observedEmail: email,
  type: observationType.default(OBSERVATION_TYPES.standard),
  observationName: z.string().trim().max(200).default(''),
  observationDate: isoDate.optional(),
});
export type ObservationCreateInput = z.infer<typeof observationCreateInput>;

/** Input for the admin-only reopenObservation callable, which flips a
 *  Finalized observation back to Draft so mistakes can be corrected and the
 *  observation re-finalized (regenerating + re-sharing the PDF). */
export const reopenObservationInput = z.object({
  observationId: observationDocId,
  /** Optional reason, recorded in the audit log. */
  reason: z.string().trim().max(500).default(''),
});
export type ReopenObservationInput = z.infer<typeof reopenObservationInput>;

/** Input for the setCoObservers callable (owner or oversight, Draft only).
 *  The callable — not the client — checks that every added co-observer holds
 *  an observer role, which Firestore rules can't do over a list. */
export const setCoObserversInput = z.object({
  observationId: observationDocId,
  coObserverEmails: z.array(email).max(10),
});
export type SetCoObserversInput = z.infer<typeof setCoObserversInput>;

/** Input for the setDraftVisibility callable (owner or oversight, Draft
 *  only): turn one sharing switch on or off. One flag per call, so two quick
 *  clicks on different switches can't overwrite each other. */
export const setDraftVisibilityInput = z.object({
  observationId: observationDocId,
  key: draftVisibility.keyof(),
  value: z.boolean(),
});
export type SetDraftVisibilityInput = z.infer<typeof setDraftVisibilityInput>;

/** Input for the saveTeacherResponse callable: the observed teacher's
 *  answers and/or Goals & Next Steps response. A callable rather than a
 *  rule because the teacher can't read a Draft, and a rule-checked write to
 *  it would leak its hidden fields (see saveTeacherResponse.ts). Dates
 *  arrive as ISO strings over the callable wire. */
export const saveTeacherResponseInput = z
  .object({
    observationId: observationDocId,
    workProductAnswers: z
      .array(workProductAnswer.extend({ updatedAt: z.coerce.date() }))
      .optional(),
    goalsResponse: tiptapDoc.nullable().optional(),
  })
  .refine((d) => d.workProductAnswers !== undefined || d.goalsResponse !== undefined, {
    message: 'Nothing to save',
  });
export type SaveTeacherResponseInput = z.infer<typeof saveTeacherResponseInput>;

/** Input for the removeEvidenceFile callable (observer-or-admin, draft-only
 *  unless admin — see removeEvidenceFile.ts for the full precondition). */
export const removeEvidenceFileInput = z.object({
  observationId: observationDocId,
  componentId: z.string().min(1),
  driveFileId: z.string().min(1),
});
export type RemoveEvidenceFileInput = z.infer<typeof removeEvidenceFileInput>;

/** Identifies one audio recording on an observation. Input for the
 *  removeRecording and getRecordingDriveLink callables. */
export const recordingRefInput = z.object({
  observationId: observationDocId,
  audioFileId: z.string().min(1),
});
export type RecordingRefInput = z.infer<typeof recordingRefInput>;

/** Input for the renameRecording callable. An empty label clears it. */
export const renameRecordingInput = recordingRefInput.extend({
  label: z.string().trim().max(RECORDING_LABEL_MAX),
});
export type RenameRecordingInput = z.infer<typeof renameRecordingInput>;

/** Input for the backfillRecordingMetadata callable. */
export const backfillRecordingMetadataInput = z.object({
  observationId: observationDocId,
});
export type BackfillRecordingMetadataInput = z.infer<typeof backfillRecordingMetadataInput>;

/** Partial used by autosave. Server validates that mutating fields are
 *  allowed in the current status (e.g., no finalize-only fields can move
 *  if status is Draft). */
export const observationUpdateInput = observation
  .pick({
    observationName: true,
    observationDate: true,
    observationData: true,
    componentNotes: true,
    evidenceLinks: true,
    scriptDoc: true,
    componentTags: true,
    workProductAnswers: true,
    audioDriveFileIds: true,
    preObsDate: true,
    preObsNotes: true,
    postObsDate: true,
    postObsNotes: true,
    goalsNextSteps: true,
  })
  .partial();
export type ObservationUpdateInput = z.infer<typeof observationUpdateInput>;
