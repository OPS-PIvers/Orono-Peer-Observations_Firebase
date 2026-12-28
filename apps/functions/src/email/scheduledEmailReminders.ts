import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  OBSERVATION_STATUS,
  GLOBAL_QUESTION_SET,
  QUESTION_TYPE_BY_OBSERVATION_TYPE,
  questionPhase,
  questionSetId,
  questionType,
  workProductAnswerHasText,
  type EmailTemplate,
  type ObservationType,
  type QuestionPhase,
  type Role,
  type WorkProductQuestion,
  displayYear,
  type WithId,
} from '@ops/shared';
import {
  APP_URL,
  formatDate,
  loadActiveTemplate,
  observerNameOf,
  sendEmail,
  sendTemplatedEmail,
  substituteVariables,
} from '../lib/emailUtils.js';
import { acknowledgeBlockHtml, acknowledgeLinkFor } from '../lib/acknowledgeEmail.js';
import { isStaffBackedEmail } from '../lib/observee.js';

/**
 * How far back past the reminder's N-day mark an unacknowledged observation
 * still qualifies. Bounds the query, and means turning the reminder on
 * doesn't email everyone with an old unacknowledged observation.
 */
export const ACK_REMINDER_WINDOW_DAYS = 14;

/** Whether an unacknowledged Finalized observation still needs its one
 *  acknowledge reminder. */
export function needsAcknowledgeReminder(obs: Record<string, unknown>): boolean {
  return (
    obs['status'] === OBSERVATION_STATUS.finalized &&
    obs['acknowledgedAt'] == null &&
    obs['acknowledgeReminderSentAt'] == null &&
    typeof obs['observedEmail'] === 'string' &&
    obs['observedEmail'] !== ''
  );
}

/** Build a slug → displayName map from the /roles collection so reminder
 *  emails can render a human-readable role even though observations now
 *  store the slug. Falls back to the input value for unmapped legacy
 *  records. */
function resolveRoleLabel(rolesByIdOrName: Map<string, string>, value: string): string {
  if (!value) return '';
  return rolesByIdOrName.get(value) ?? value;
}

if (getApps().length === 0) initializeApp();

/**
 * Question ids of the given phase, for the given observation type, that
 * have no answer with text. Pure — the reminder decision in one place.
 * Unknown observation types (bad data) have no questions and get no nudge.
 */
export function unansweredQuestionIds(
  questions: readonly (Pick<WorkProductQuestion, 'questionId' | 'type' | 'phase'> & {
    setId?: string;
  })[],
  answers: unknown,
  observationType: string,
  phase: QuestionPhase,
  /** The observation's question set; absent means the district set. */
  setId: string = GLOBAL_QUESTION_SET,
): string[] {
  const type = (QUESTION_TYPE_BY_OBSERVATION_TYPE as Record<string, string | undefined>)[
    observationType
  ];
  if (!type) return [];
  const answered = new Set<string>();
  for (const a of Array.isArray(answers) ? (answers as unknown[]) : []) {
    if (typeof a !== 'object' || a === null) continue;
    const entry = a as Record<string, unknown>;
    if (typeof entry['questionId'] === 'string' && workProductAnswerHasText(entry['answer'])) {
      answered.add(entry['questionId']);
    }
  }
  return questions
    .filter(
      (q) => questionType(q) === type && questionPhase(q) === phase && questionSetId(q) === setId,
    )
    .map((q) => q.questionId)
    .filter((id) => !answered.has(id));
}

/** `/mail` doc id for a phase reminder — stable within an ISO week so a
 *  re-run is a no-op, new the following week so the nudge repeats. */
export function phaseReminderMailDocId(
  phase: QuestionPhase,
  observationId: string,
  week: string,
): string {
  return `incomplete-${phase === 'pre' ? 'planning' : 'reflection'}-${observationId}-${week}`;
}

async function sendPhaseReminder(args: {
  db: FirebaseFirestore.Firestore;
  docSnap: FirebaseFirestore.QueryDocumentSnapshot;
  phase: QuestionPhase;
  template: WithId<EmailTemplate>;
  activeQuestions: WorkProductQuestion[];
  rolesLookup: Map<string, string>;
  week: string;
  staffCache: Map<string, boolean>;
}): Promise<boolean> {
  const { db, docSnap, phase, template, activeQuestions, rolesLookup, week, staffCache } = args;
  const obs = docSnap.data();
  const observedEmail = (obs['observedEmail'] as string | undefined) ?? '';
  if (!observedEmail) return false;
  if (!(await isStaffBackedEmail(db, observedEmail, staffCache))) {
    logger.warn('scheduledEmailReminders: observedEmail has no staff record, skipping', {
      observationId: docSnap.id,
      phase,
    });
    return false;
  }
  const type = (obs['type'] as ObservationType | undefined) ?? '';
  const setId = typeof obs['questionSetId'] === 'string' ? obs['questionSetId'] : undefined;
  if (
    unansweredQuestionIds(activeQuestions, obs['workProductAnswers'], type, phase, setId).length ===
    0
  ) {
    return false;
  }

  const name = (obs['observationName'] as string | undefined) ?? '';
  const vars = {
    observedName: (obs['observedName'] as string | undefined) ?? '',
    observedEmail,
    observedRole: resolveRoleLabel(rolesLookup, (obs['observedRole'] as string | undefined) ?? ''),
    observationType: type,
    // Rendered mid-sentence in the seed templates ("observation{{observationName}}"),
    // so carry the separator with the value and vanish cleanly when unset.
    observationName: name ? ` "${name}"` : '',
    observationDate: formatDate(obs['observationDate']),
    observationLink: `${APP_URL}/observations/${docSnap.id}#${phase === 'pre' ? 'planning' : 'reflection'}`,
  };
  const triggerType = template.triggerType;
  await sendEmail({
    db,
    to: observedEmail,
    subject: substituteVariables(template.subject, vars),
    html: substituteVariables(template.bodyHtml, vars),
    mailDocId: phaseReminderMailDocId(phase, docSnap.id, week),
    triggerType,
    auditDetails: { observationId: docSnap.id, triggerType, phase },
  }).catch((err: unknown) =>
    logger.error(`scheduledEmailReminders: ${phase} reminder send failed`, err),
  );
  return true;
}

/**
 * Return the UTC Date corresponding to midnight Chicago time on the calendar
 * day that is `offsetDays` from the Chicago calendar date of `utcNow`.
 * Uses Intl to derive the UTC offset rather than assuming a fixed offset,
 * so it handles CST (UTC-6) and CDT (UTC-5) automatically.
 */
function chicagoMidnight(utcNow: Date, offsetDays: number): { start: Date; end: Date } {
  // 1. Find today's calendar date in Chicago (en-CA gives YYYY-MM-DD)
  const todayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
  }).format(utcNow);

  // 2. Advance by offsetDays (re-format to handle month/year rollover)
  const [y, m, d] = todayStr.split('-').map(Number) as [number, number, number];
  const anchorUTC = new Date(Date.UTC(y, m - 1, d + offsetDays, 12, 0, 0)); // noon UTC on target day
  const targetStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
  }).format(anchorUTC);
  const [ty, tm, td] = targetStr.split('-').map(Number) as [number, number, number];

  // 3. Derive the Chicago UTC offset using noon UTC as an anchor (avoids DST edge cases)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(anchorUTC);
  const chicagoHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
  const chicagoMin = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  // Minutes that Chicago is behind UTC (e.g. CDT → 5*60=300, CST → 6*60=360)
  const behindUTCMins = 12 * 60 - (chicagoHour * 60 + chicagoMin);

  // 4. Chicago midnight = UTC midnight + behindUTCMins
  const start = new Date(Date.UTC(ty, tm - 1, td, 0, 0, 0) + behindUTCMins * 60_000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
  return { start, end };
}

/**
 * ISO 8601 year-week label (e.g. `2026-W31`) for the Chicago calendar date of
 * `utcNow`. Used to key the overdue-finalize reminder's `/mail` doc id so the
 * weekly nudge is idempotent per calendar week rather than per-day or
 * one-and-done: re-running the job on the same ISO week for the same
 * observation is a no-op (the doc id already exists), while the next week
 * produces a new id and a fresh reminder.
 */
export function isoYearWeek(utcNow: Date): string {
  // Anchor on the Chicago calendar date (not raw UTC) so the week boundary
  // matches the calendar day the reminder logic otherwise reasons about.
  const todayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
  }).format(utcNow);
  const [y, m, d] = todayStr.split('-').map(Number) as [number, number, number];

  // Standard ISO week algorithm: shift to the Thursday of this date's week
  // (ISO weeks belong to the year containing their Thursday), then count
  // whole weeks from that ISO year's own week-1 Thursday.
  const date = new Date(Date.UTC(y, m - 1, d));
  const dayNum = (date.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const isoYear = date.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const weekNum = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${String(isoYear)}-W${String(weekNum).padStart(2, '0')}`;
}

/**
 * Daily scheduled job that sends four kinds of reminder emails:
 *   1. Pre-observation reminders N days before a Draft observation's date.
 *   2. Planning-question reminders N+ days after a Draft is created while
 *      any Planning question is unanswered, and Reflection-question
 *      reminders N+ days after the observation date while any Reflection
 *      question is unanswered — each repeating weekly, for every
 *      observation type.
 *   3. Overdue-finalize reminders N+ days after a Draft observation's date
 *      has passed, repeating weekly to the *observer* until finalized.
 *   4. One acknowledge reminder to the observed staff member N days after
 *      finalize, if they haven't acknowledged receipt yet.
 *
 * Runs at 07:00 America/Chicago. The N values come from each template's
 * scheduledDays field so admins can tune them without a deploy.
 */
export const scheduledEmailReminders = onSchedule(
  {
    schedule: 'every day 07:00',
    timeZone: 'America/Chicago',
    region: 'us-central1',
    memory: '512MiB',
    timeoutSeconds: 300,
  },
  async () => {
    const db = getFirestore();
    const today = new Date();

    // Resolve role slugs to displayName for email rendering. Includes both
    // (slug → label) and (legacy displayName → label) entries so this
    // function works whether the observation has been migrated yet.
    const rolesSnap = await db.collection(COLLECTIONS.roles).get();
    const rolesLookup = new Map<string, string>();
    // observedEmail -> has a staff record (see isStaffBackedEmail). Every
    // reminder to an observed staff member checks it before sending.
    const staffCache = new Map<string, boolean>();
    for (const d of rolesSnap.docs) {
      const r = d.data() as Role;
      rolesLookup.set(r.roleId, r.displayName);
      rolesLookup.set(r.displayName, r.displayName);
    }

    // ── 1. Pre-observation reminders ──────────────────────────────────
    const preObsTemplate = await loadActiveTemplate(db, 'scheduled.preObservation');
    if (preObsTemplate) {
      const daysAhead = preObsTemplate.scheduledDays;
      const { start: targetStart, end: targetEnd } = chicagoMidnight(today, daysAhead);

      const snap = await db
        .collection(COLLECTIONS.observations)
        .where('status', '==', OBSERVATION_STATUS.draft)
        .where('observationDate', '>=', Timestamp.fromDate(targetStart))
        .where('observationDate', '<=', Timestamp.fromDate(targetEnd))
        .get();

      for (const docSnap of snap.docs) {
        const obs = docSnap.data();
        const vars = {
          observerName: observerNameOf(obs),
          observerEmail: (obs['observerEmail'] as string | undefined) ?? '',
          observedName: (obs['observedName'] as string | undefined) ?? '',
          observedEmail: (obs['observedEmail'] as string | undefined) ?? '',
          observedRole: resolveRoleLabel(
            rolesLookup,
            (obs['observedRole'] as string | undefined) ?? '',
          ),
          observedYear:
            obs['observedYear'] == null ? '' : String(displayYear(Number(obs['observedYear']))),
          observationDate: formatDate(obs['observationDate']),
          observationName: (obs['observationName'] as string | undefined) ?? '',
          observationType: (obs['type'] as string | undefined) ?? '',
        };

        // The observed address only counts when it names a staff record.
        const observedEmail = (await isStaffBackedEmail(db, obs['observedEmail'], staffCache))
          ? (obs['observedEmail'] as string)
          : '';
        let recipient: string | string[];
        if (preObsTemplate.recipient === 'observer') {
          recipient = (obs['observerEmail'] as string | undefined) ?? '';
        } else if (preObsTemplate.recipient === 'both') {
          recipient = [observedEmail, obs['observerEmail'] as string].filter(Boolean);
        } else {
          recipient = observedEmail;
        }

        const recipientArr = Array.isArray(recipient) ? recipient : [recipient];
        if (recipientArr.every((r) => !r)) continue;

        await sendEmail({
          db,
          to: recipient,
          subject: substituteVariables(preObsTemplate.subject, vars),
          html: substituteVariables(preObsTemplate.bodyHtml, vars),
          mailDocId: `preobs-${docSnap.id}-${String(daysAhead)}d`,
          triggerType: 'scheduled.preObservation',
          auditDetails: { observationId: docSnap.id, triggerType: 'scheduled.preObservation' },
        }).catch((err: unknown) =>
          logger.error('scheduledEmailReminders: preObs send failed', err),
        );
      }
      logger.info('scheduledEmailReminders: preObs processed', { count: snap.size, daysAhead });
    }

    // ── 2. Planning / Reflection question reminders ───────────────────
    // One template per phase so the copy can say the right thing, both
    // keyed by ISO week so they repeat weekly while questions stay
    // unanswered (admins tune the start offset and cadence per template).
    // Every observation type has questions, Standard included.
    const questionsSnap = await db
      .collection(COLLECTIONS.workProductQuestions)
      .where('isActive', '==', true)
      .get();
    const activeQuestions = questionsSnap.docs.map((d) => d.data() as WorkProductQuestion);
    const week = isoYearWeek(today);

    const planningTemplate = await loadActiveTemplate(db, 'scheduled.reminderPlanning');
    if (planningTemplate) {
      // Planning questions are answerable from creation; start nudging N
      // days after the draft was created (Chicago midnight cutoff so the
      // creation time-of-day does not matter).
      const { start: cutoff } = chicagoMidnight(today, -planningTemplate.scheduledDays);
      const snap = await db
        .collection(COLLECTIONS.observations)
        .where('status', '==', OBSERVATION_STATUS.draft)
        .where('createdAt', '<=', Timestamp.fromDate(cutoff))
        .get();
      let sent = 0;
      for (const docSnap of snap.docs) {
        if (
          await sendPhaseReminder({
            db,
            docSnap,
            phase: 'pre',
            template: planningTemplate,
            activeQuestions,
            rolesLookup,
            week,
            staffCache,
          })
        ) {
          sent += 1;
        }
      }
      logger.info('scheduledEmailReminders: planning processed', { count: snap.size, sent });
    }

    const reflectionTemplate = await loadActiveTemplate(db, 'scheduled.reminderReflection');
    if (reflectionTemplate) {
      // Reflection questions open the day after the observation; start N
      // days after the observation date. Drafts only: once finalized, the
      // Reflection stays open but the evaluator has moved on, and the
      // permanent record is already archived.
      const { start: cutoff } = chicagoMidnight(today, -reflectionTemplate.scheduledDays);
      const snap = await db
        .collection(COLLECTIONS.observations)
        .where('status', '==', OBSERVATION_STATUS.draft)
        .where('observationDate', '<=', Timestamp.fromDate(cutoff))
        .get();
      let sent = 0;
      for (const docSnap of snap.docs) {
        if (
          await sendPhaseReminder({
            db,
            docSnap,
            phase: 'post',
            template: reflectionTemplate,
            activeQuestions,
            rolesLookup,
            week,
            staffCache,
          })
        ) {
          sent += 1;
        }
      }
      logger.info('scheduledEmailReminders: reflection processed', { count: snap.size, sent });
    }

    // ── 3. Overdue-finalize reminders ─────────────────────────────────
    // Targets the *observer* (PE), not the observed staff member — the gap
    // this reminder covers is the PE's follow-through on finalizing, not the
    // observed staff's participation. Recipient is obs.observerEmail, which
    // means sendEmail's preference-suppression check (see isEmailSuppressed
    // in ../lib/emailUtils.js) looks up the observer's own /staff doc, not
    // the observed person's — exactly the gate the owner sign-off called for.
    const overdueTemplate = await loadActiveTemplate(db, 'scheduled.reminderOverdueFinalize');
    if (overdueTemplate) {
      const daysPast = overdueTemplate.scheduledDays;
      const { start: cutoff } = chicagoMidnight(today, -daysPast);
      // Weekly cadence: `week` is stable for an entire ISO week, so the
      // mailDocId below is idempotent per week (re-running the same day only
      // sends once) but produces a fresh id — and a fresh send — every
      // following week the observation is still Draft.
      const overdueSnap = await db
        .collection(COLLECTIONS.observations)
        .where('status', '==', OBSERVATION_STATUS.draft)
        .where('observationDate', '<=', Timestamp.fromDate(cutoff))
        .get();

      for (const docSnap of overdueSnap.docs) {
        const obs = docSnap.data();
        const observerEmail = (obs['observerEmail'] as string | undefined) ?? '';
        if (!observerEmail) continue;

        const vars = {
          observerName: observerNameOf(obs),
          observerEmail,
          observedName: (obs['observedName'] as string | undefined) ?? '',
          observedEmail: (obs['observedEmail'] as string | undefined) ?? '',
          observedRole: resolveRoleLabel(
            rolesLookup,
            (obs['observedRole'] as string | undefined) ?? '',
          ),
          observationDate: formatDate(obs['observationDate']),
          observationName: (obs['observationName'] as string | undefined) ?? '',
          observationType: (obs['type'] as string | undefined) ?? '',
        };

        await sendEmail({
          db,
          to: observerEmail,
          subject: substituteVariables(overdueTemplate.subject, vars),
          html: substituteVariables(overdueTemplate.bodyHtml, vars),
          mailDocId: `overdue-${docSnap.id}-${week}`,
          triggerType: 'scheduled.reminderOverdueFinalize',
          auditDetails: {
            observationId: docSnap.id,
            triggerType: 'scheduled.reminderOverdueFinalize',
          },
        }).catch((err: unknown) =>
          logger.error('scheduledEmailReminders: overdue send failed', err),
        );
      }
      logger.info('scheduledEmailReminders: overdue processed', {
        count: overdueSnap.size,
        daysPast,
      });
    }

    // ── 4. Acknowledge reminder ───────────────────────────────────────
    // A single nudge to the observed staff member, N days after finalize,
    // while the observation is unacknowledged. acknowledgeReminderSentAt
    // marks it sent (reopen clears it, so a re-finalized observation gets
    // its own reminder).
    const ackTemplate = await loadActiveTemplate(db, 'scheduled.reminderAcknowledge');
    if (ackTemplate) {
      const days = ackTemplate.scheduledDays;
      const { start: cutoff } = chicagoMidnight(today, -days);
      const { start: windowStart } = chicagoMidnight(today, -(days + ACK_REMINDER_WINDOW_DAYS));
      const ackSnap = await db
        .collection(COLLECTIONS.observations)
        .where('status', '==', OBSERVATION_STATUS.finalized)
        .where('finalizedAt', '>=', Timestamp.fromDate(windowStart))
        .where('finalizedAt', '<', Timestamp.fromDate(cutoff))
        .get();

      let sent = 0;
      for (const docSnap of ackSnap.docs) {
        const obs = docSnap.data();
        if (!needsAcknowledgeReminder(obs)) continue;
        const observedEmail = obs['observedEmail'] as string;
        if (!(await isStaffBackedEmail(db, observedEmail, staffCache))) {
          logger.warn(
            'scheduledEmailReminders: observedEmail has no staff record, no ack reminder',
            {
              observationId: docSnap.id,
            },
          );
          continue;
        }
        const observerEmail = (obs['observerEmail'] as string | undefined) ?? '';
        const pdfFileId = obs['pdfDriveFileId'] as string | null | undefined;
        const pdfLink = pdfFileId ? `https://drive.google.com/file/d/${pdfFileId}/view` : null;
        const acknowledgeLink = acknowledgeLinkFor(APP_URL, docSnap.id);
        const observerName = observerNameOf(obs);
        try {
          await sendTemplatedEmail({
            db,
            triggerType: 'scheduled.reminderAcknowledge',
            to: observedEmail,
            vars: {
              observedName: (obs['observedName'] as string | undefined) ?? '',
              observedEmail,
              observerName,
              observerEmail,
              observationDate: formatDate(obs['observationDate']),
              observationName: (obs['observationName'] as string | undefined) ?? '',
              observationType: (obs['type'] as string | undefined) ?? '',
              pdfDriveLink: pdfLink ?? '',
              acknowledgeLink,
            },
            mailDocId: `ack-reminder-${docSnap.id}-${String(
              (obs['finalizedAt'] as Timestamp).toMillis(),
            )}`,
            auditDetails: {
              observationId: docSnap.id,
              triggerType: 'scheduled.reminderAcknowledge',
            },
            requiredBlock: {
              html: acknowledgeBlockHtml({ acknowledgeLink, pdfLink, pdfAttached: false }),
              unlessUses: 'acknowledgeLink',
            },
          });
          await docSnap.ref.update({ acknowledgeReminderSentAt: FieldValue.serverTimestamp() });
          sent += 1;
        } catch (err) {
          logger.error('scheduledEmailReminders: acknowledge reminder failed', err);
        }
      }
      logger.info('scheduledEmailReminders: acknowledge processed', {
        count: ackSnap.size,
        sent,
        days,
      });
    }
  },
);
