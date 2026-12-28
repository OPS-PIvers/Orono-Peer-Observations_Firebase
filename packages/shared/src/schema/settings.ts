import { z } from 'zod';
import { email, isoDate } from './common.js';
import { staffYear } from './staff.js';
import { componentId } from './rubric.js';
import { pillColor } from './pillColor.js';
import { DEFAULT_REFLECTION_UNLOCK, REFLECTION_UNLOCK_MODES } from './workProductQuestion.js';
import { AI_MODEL_ID_PATTERN, DEFAULT_AI_MODELS, aiModel } from './ai.js';

/**
 * /settings/roleYearMappings/{roleId}_{year} — which components a given
 * (role, year) combination is responsible for in their rubric.
 *
 * This replaces the GAS Settings sheet's 4-row-per-role block layout with
 * a flat document keyed on the role+year pair. The admin matrix UI (Phase 3)
 * edits these directly.
 *
 * Empty assignedComponentIds means "no components active for this role-year"
 * — used to hide the rubric viewer entirely for staff in non-evaluation
 * cycles.
 */

export const roleYearMapping = z.object({
  roleId: z.string().min(1),
  year: staffYear,
  assignedComponentIds: z.array(componentId).default([]),
  updatedAt: isoDate,
});
export type RoleYearMapping = z.infer<typeof roleYearMapping>;

export const roleYearMappingInput = roleYearMapping.omit({ updatedAt: true });
export type RoleYearMappingInput = z.infer<typeof roleYearMappingInput>;

/** Document ID convention: `${roleId}_${year}` */
export function roleYearMappingDocId(roleId: string, year: number): string {
  return `${roleId}_${year.toString()}`;
}

/**
 * /appSettings/global — single document holding system-wide tunables.
 * Admin-editable through the Settings UI.
 */
export const rateLimits = z.object({
  observationSavesPerMinute: z.number().int().positive().default(60),
  audioUploadsPerHour: z.number().int().positive().default(20),
  transcriptionRequestsPerDay: z.number().int().positive().default(50),
  pdfRegenerationsPerHour: z.number().int().positive().default(10),
  /**
   * Per-caller cap on PLAT-08 "Message a group" broadcasts (Staff admin
   * area). This throttles the broadcast *operation* itself, not individual
   * recipients within one broadcast — that's bounded separately by the
   * MAX_BULK_RECIPIENTS hard cap in sendBulkManualEmail.ts. Both exist
   * because the callable is intentionally open to any PE or admin, not just
   * admins, so an unthrottled/uncapped mass-mail callable is the failure
   * mode both guards prevent.
   */
  manualEmailBroadcastsPerHour: z.number().int().positive().default(5),
  /**
   * Per-caller cap on single manual emails (sendManualEmail): the
   * StaffPersonPage "Send email" action and the Email Templates page's
   * "Send Test…". Bounds how much mail one account can push through the
   * district sender.
   */
  manualEmailsPerHour: z.number().int().positive().default(30),
  /**
   * Per-caller cap on paid script auto-tag model calls. First runs and reruns
   * on every observation count; reopening a saved result does not.
   */
  scriptAutoTagRunsPerHour: z.number().int().positive().default(20),
});
export type RateLimits = z.infer<typeof rateLimits>;

export const branding = z.object({
  appName: z.string().trim().min(1).max(80).default('Orono Peer Observations'),
  primaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Must be a 6-digit hex color')
    .default('#2d3f89'),
  /**
   * Public URL of the uploaded primary (horizontal) logo — used in the top
   * nav, sign-in screen, and email header. Null = use packaged default.
   */
  logoUrl: z.url().nullable().default(null),
  /**
   * Public URL of the uploaded square icon/mark — used in compact spots and
   * as a favicon-style mark. Null = use packaged default.
   */
  iconUrl: z.url().nullable().default(null),
});
export type Branding = z.infer<typeof branding>;

/**
 * Gemini API models we expose in the admin UI. The `id` is the exact
 * string passed to `generativelanguage.googleapis.com/v1beta/models/{id}`.
 *
 * Deliberately a single entry. Every Gemini feature here is short-context
 * classification — verbatim transcription, and tagging spans against a
 * rubric — which Flash-Lite handles at the lowest cost and latency Google
 * offers. The wider menu we used to show mostly invited admins to pay more
 * per observation for no measurable gain on these two tasks.
 */
export const GEMINI_MODEL_OPTIONS = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    note: 'Cheapest and fastest. Used by every Gemini feature.',
  },
] as const;

export type GeminiModelId = (typeof GEMINI_MODEL_OPTIONS)[number]['id'];

export const DEFAULT_GEMINI_MODEL: GeminiModelId = 'gemini-3.5-flash-lite';

/**
 * Model ids this app used to offer. A tenant who saved Settings while one
 * of these was selected still has it sitting in `/appSettings/global`, and
 * nothing would ever move them off it on its own — a stored value beats the
 * schema default every time. Resolve them at each read instead, so shrinking
 * the menu actually changes which model gets billed.
 */
const RETIRED_GEMINI_MODELS: ReadonlySet<string> = new Set([
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.1-pro-preview',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
]);

/**
 * The model id to actually call, given whatever is stored in settings.
 * Retired and empty values resolve to the current default; an unrecognized
 * id passes through untouched, which is what lets an admin point at a newly
 * released model without waiting on a release of this app.
 */
export function resolveGeminiModel(stored: string | null | undefined): string {
  if (!stored || RETIRED_GEMINI_MODELS.has(stored)) return DEFAULT_GEMINI_MODEL;
  return stored;
}

/**
 * Who a Gemini feature is offered to. Every call costs money, so this is a
 * cost gate as much as a feature flag:
 *   - 'off'  — nobody; every trace of the feature is hidden.
 *   - 'beta' — only the addresses in `betaEmails`.
 *   - 'all'  — every signed-in user.
 */
export const GEMINI_ACCESS_LEVELS = ['off', 'beta', 'all'] as const;
export type GeminiAccess = (typeof GEMINI_ACCESS_LEVELS)[number];

/** Access when nothing usable is stored: off, so a new cost is opt-in. */
export const DEFAULT_GEMINI_ACCESS: GeminiAccess = 'off';

/** Gemini or Claude; which ones are actually offered comes from the model registry. */
const GEMINI_MODEL_PATTERN = AI_MODEL_ID_PATTERN;

export const geminiFeature = z.object({
  /**
   * Deliberately has no `.default()`. The read-boundary hydration fills
   * schema defaults into raw docs, which would stamp 'off' over a tenant
   * still carrying the legacy `enabled` boolean before
   * {@link resolveGeminiFeature} could read it. Absent means "resolve it".
   */
  access: z.enum(GEMINI_ACCESS_LEVELS).optional(),
  /** Who gets the feature while `access` is 'beta'. Kept when switching modes. */
  betaEmails: z.array(email).default([]),
  /**
   * Id of an entry in `aiModels` (Gemini or Claude). The server resolves it
   * through `resolveFeatureModel`, so a model that was since removed,
   * disabled, or can't do this task falls back instead of failing.
   */
  model: z
    .string()
    .regex(GEMINI_MODEL_PATTERN, 'Model must look like "gemini-…" or "claude-…"')
    .default(DEFAULT_GEMINI_MODEL),
});
export type GeminiFeature = z.infer<typeof geminiFeature>;

export const geminiFeatures = z.object({
  audioTranscription: geminiFeature.default({ betaEmails: [], model: DEFAULT_GEMINI_MODEL }),
  scriptAutoTag: geminiFeature.default({ betaEmails: [], model: DEFAULT_GEMINI_MODEL }),
  transcriptSummary: geminiFeature.default({ betaEmails: [], model: DEFAULT_GEMINI_MODEL }),
});
export type GeminiFeatures = z.infer<typeof geminiFeatures>;
export type GeminiFeatureKey = keyof GeminiFeatures;

/** A Gemini feature config with every field decided. */
export interface ResolvedGeminiFeature {
  access: GeminiAccess;
  betaEmails: string[];
  model: string;
}

/**
 * Turn whatever `/appSettings/global` holds for one feature into a complete
 * config. Each field falls back on its own, so one malformed beta address
 * can't reset the whole feature:
 *   - `access` wins when valid. Otherwise the pre-access `enabled` boolean
 *     maps to 'all' / 'off', and with neither it is {@link DEFAULT_GEMINI_ACCESS}.
 *   - `betaEmails` keeps only strings that look like addresses, lowercased.
 *   - `model` goes through {@link resolveGeminiModel}.
 */
export function resolveGeminiFeature(raw: unknown): ResolvedGeminiFeature {
  const stored = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

  const parsedAccess = z.enum(GEMINI_ACCESS_LEVELS).safeParse(stored['access']);
  const access: GeminiAccess = parsedAccess.success
    ? parsedAccess.data
    : typeof stored['enabled'] === 'boolean'
      ? stored['enabled']
        ? 'all'
        : 'off'
      : DEFAULT_GEMINI_ACCESS;

  const betaEmails = Array.isArray(stored['betaEmails'])
    ? stored['betaEmails'].flatMap((e) => {
        const parsed = email.safeParse(e);
        return parsed.success ? [parsed.data] : [];
      })
    : [];

  const model =
    typeof stored['model'] === 'string' && GEMINI_MODEL_PATTERN.test(stored['model'])
      ? resolveGeminiModel(stored['model'])
      : DEFAULT_GEMINI_MODEL;

  return { access, betaEmails, model };
}

/** Whether `userEmail` may see and use a feature with this config. */
export function canUseGeminiFeature(
  feature: ResolvedGeminiFeature,
  userEmail: string | null | undefined,
): boolean {
  if (feature.access === 'all') return true;
  if (feature.access === 'off' || !userEmail) return false;
  return feature.betaEmails.includes(userEmail.trim().toLowerCase());
}

/**
 * Scheduling behavior knobs. Per-window the PE can override mode/buffer/caps/
 * event text within the bounds these settings establish.
 */
export const BOOKING_MODES = ['direct', 'day-preference'] as const;
export type BookingMode = (typeof BOOKING_MODES)[number];

/**
 * What to do when a slot overlaps a busy interval on the evaluator's REAL
 * Google Calendar (freebusy), beyond the app's own peBusyIntervals ledger:
 *   - 'ignore' — never query freebusy.
 *   - 'warn'   — allow the booking but flag the conflict to the booker.
 *   - 'block'  — reject the booking (soft-fails open when the evaluator's
 *                calendar is not connected or the API errors).
 */
export const GCAL_CONFLICT_POLICIES = ['ignore', 'warn', 'block'] as const;
export type GcalConflictPolicy = (typeof GCAL_CONFLICT_POLICIES)[number];

/** Whether Google sends its own native calendar invites for a booking. */
export const gcalSendUpdates = z.enum(['none', 'all']);
export type GcalSendUpdates = z.infer<typeof gcalSendUpdates>;

export const schedulingSettings = z.object({
  /** Minutes the PE needs between observations (travel between buildings). */
  travelBufferMinutes: z.number().int().min(0).max(240).default(15),
  /** Which booking modes PEs may choose from when creating a window. */
  allowedBookingModes: z.array(z.enum(BOOKING_MODES)).min(1).default(['direct', 'day-preference']),
  defaultBookingMode: z.enum(BOOKING_MODES).default('direct'),
  /** Mode B: default max bookings per day (null = uncapped). */
  defaultPerDayCap: z.number().int().positive().nullable().default(null),
  /** Staff cannot book within this many hours of a slot's start. */
  bookingLeadTimeHours: z.number().int().min(0).max(720).default(0),
  /** Default weekdays a window covers (0=Sun … 6=Sat). */
  defaultWeekdays: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
  defaultEarliestMinute: z.number().int().min(0).max(1439).default(0),
  defaultLatestMinute: z.number().int().min(0).max(1439).default(1439),
  /** Whether Google should send its own native calendar invites. */
  gcalSendUpdates: gcalSendUpdates.default('none'),
  /** Block booking until the staff member connects Google Calendar. */
  requireCalendarConnect: z.boolean().default(false),
  /** How real-calendar (freebusy) conflicts on the evaluator's Google
   *  Calendar are handled at booking time. Defaults to 'warn' (never hard-
   *  rejects) so existing deployments — whose settings doc predates this
   *  field — don't silently start blocking previously-bookable slots on
   *  deploy; admins opt into 'block' from the Scheduling settings page. */
  gcalConflictPolicy: z.enum(GCAL_CONFLICT_POLICIES).default('warn'),
  inviteEmailEnabled: z.boolean().default(true),
  confirmationEmailEnabled: z.boolean().default(true),
  cancellationEmailEnabled: z.boolean().default(true),
});
export type SchedulingSettings = z.infer<typeof schedulingSettings>;

export const DEFAULT_SCHEDULING_SETTINGS: SchedulingSettings = schedulingSettings.parse({});

export const appSettings = z.object({
  sessionDurationHours: z.number().int().positive().max(168).default(24),
  auditLogRetentionDays: z.number().int().positive().max(3650).default(365),
  rateLimits: rateLimits.default({
    observationSavesPerMinute: 60,
    audioUploadsPerHour: 20,
    transcriptionRequestsPerDay: 50,
    pdfRegenerationsPerHour: 10,
    manualEmailBroadcastsPerHour: 5,
    manualEmailsPerHour: 30,
    scriptAutoTagRunsPerHour: 20,
  }),
  branding: branding.default({
    appName: 'Orono Peer Observations',
    primaryColor: '#2d3f89',
    logoUrl: null,
    iconUrl: null,
  }),
  /** Models admins can route AI features to, with the prices spend is estimated from. */
  aiModels: z.array(aiModel).default(DEFAULT_AI_MODELS),
  /** Per-feature AI config: who gets it (off / beta / all) + model selection. Key kept
   *  as `gemini` from before Claude models were offered. */
  gemini: geminiFeatures.default({
    audioTranscription: { betaEmails: [], model: DEFAULT_GEMINI_MODEL },
    scriptAutoTag: { betaEmails: [], model: DEFAULT_GEMINI_MODEL },
    transcriptSummary: { betaEmails: [], model: DEFAULT_GEMINI_MODEL },
  }),
  /** Which script auto-tag options observers may pick. Read through
   *  `resolveScriptAutoTagControls`; every piece defaults to on. */
  scriptAutoTagControls: z
    .object({
      components: z
        .object({ assigned: z.boolean(), preferAssigned: z.boolean(), full: z.boolean() })
        .partial()
        .default({}),
      detail: z
        .object({ key: z.boolean(), balanced: z.boolean(), thorough: z.boolean() })
        .partial()
        .default({}),
      rationale: z.boolean().default(true),
      confidence: z.boolean().default(true),
      rerun: z.boolean().default(true),
    })
    .default({ components: {}, detail: {}, rationale: true, confidence: true, rerun: true }),
  /** Where security alerts go. */
  securityAdminEmail: email,
  /** Send-as address for finalized observation notification emails. Must be
   *  an address the district is authorized to send mail as (SPF/DKIM) —
   *  the admin UI surfaces that hazard as helper text rather than validating
   *  it here, since only the district's mail admin can confirm it. */
  outboundEmailAddress: email.default('observations@orono.k12.mn.us'),
  /** Optional reply-to address for outbound notification emails. When unset,
   *  replies from recipients land wherever their mail client defaults to
   *  (typically the From address) instead of a separately monitored inbox. */
  replyToEmail: email.optional(),
  /** Display banner at top of all pages. Empty = no banner. */
  globalBannerText: z.string().trim().max(280).default(''),
  /** When set, blocks new observation creation in the GAS-cutover window. */
  newObservationsDisabled: z.boolean().default(false),
  /** URL used in the observation signup request email template. Point to
   *  a Calendly link, Google Form, or any scheduling URL. */
  signupLink: z.url().nullable().default(null),
  /** Observation scheduling / booking behavior. */
  scheduling: schedulingSettings.default(DEFAULT_SCHEDULING_SETTINGS),
  /** Pill colors for the Year column in the Staff table (display years 1-3).
   *  Unset entries fall back to built-in defaults. Set on the Role/Year page. */
  yearColors: z.object({ 1: pillColor, 2: pillColor, 3: pillColor }).partial().default({}),
  /** When staff can answer their Reflection questions. Set on the Observation
   *  Questions page; read through `resolveReflectionUnlock`. */
  reflectionUnlock: z.enum(REFLECTION_UNLOCK_MODES).default(DEFAULT_REFLECTION_UNLOCK),
  updatedAt: isoDate,
  updatedBy: email.optional(),
});
export type AppSettings = z.infer<typeof appSettings>;

export const APP_SETTINGS_DOC_ID = 'global';
