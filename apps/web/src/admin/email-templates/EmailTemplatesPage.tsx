import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, History, Mail, Plus, Trash2 } from 'lucide-react';
import {
  Timestamp,
  deleteDoc,
  doc,
  orderBy,
  runTransaction,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import {
  COLLECTIONS,
  EMAIL_RECIPIENT_TYPES,
  EMAIL_TRIGGER_TYPES,
  FIXED_RECIPIENT_DESCRIPTION,
  hasFixedRecipient,
  KNOWN_TEMPLATE_VARIABLES,
  renderEmailShell,
  type EmailRecipientType,
  type EmailTemplate,
  type EmailTemplateHistoryEntry,
  type EmailTriggerType,
  type TemplateVariable,
  type WithId,
} from '@ops/shared';
import { useBranding } from '@/hooks/useBranding';
import { useAuth } from '@/auth/AuthProvider';
import { useFirestoreCollection } from '@/hooks/useFirestoreCollection';
import { db, functions } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/PageHeader';
import { Skeleton } from '@/components/Skeleton';
import { EmailBodyField } from './EmailBodyField';
import { fitHistoryToByteBudget, historyEntryKey, withHistoryEntry } from './templateHistory';

// ── Constants ──────────────────────────────────────────────────────────────

const TRIGGER_LABELS: Record<EmailTriggerType, string> = {
  manual: 'Manual (PE sends)',
  'observation.created.standard': 'Standard Obs Created',
  'observation.created.workProduct': 'Work Product Created',
  'observation.created.instructionalRound': 'IR Created',
  'observation.finalized': 'Observation Finalized',
  'observation.acknowledged': 'Observation Acknowledged',
  'staff.created': 'New Staff Added',
  'roleYearMapping.updated': 'Subdomains Assigned',
  'scheduled.preObservation': 'Scheduled: Pre-Observation',
  'scheduled.reminderIncomplete': 'Legacy: Incomplete Reminder (no longer sent)',
  'scheduled.reminderPlanning': 'Scheduled: Planning Questions Reminder',
  'scheduled.reminderReflection': 'Scheduled: Reflection Questions Reminder',
  'scheduled.reminderOverdueFinalize': 'Scheduled: Overdue Finalize Reminder',
  'scheduled.reminderAcknowledge': 'Scheduled: Acknowledge Reminder',
  'scheduling.windowInvite': 'Scheduling: Window Invite',
  'scheduling.bookingConfirmation': 'Scheduling: Booking Confirmed',
  'scheduling.assignmentNotice': 'Scheduling: Time Assigned',
  'scheduling.bookingCancelled': 'Scheduling: Booking Cancelled',
  'scheduling.bookingRescheduled': 'Scheduling: Booking Rescheduled',
  'scheduling.windowExpired': 'Scheduling: Window Expired',
  'scheduling.bookingScheduleChanged': 'Scheduling: Bell Schedule Changed',
};

/** Triggers whose send path appends the "Acknowledge receipt" button when the
 *  template doesn't place {{acknowledgeLink}} (see functions acknowledgeEmail.ts). */
const ACK_BUTTON_TRIGGERS: ReadonlySet<EmailTriggerType> = new Set([
  'observation.finalized',
  'scheduled.reminderAcknowledge',
]);

const RECIPIENT_LABELS: Record<EmailRecipientType, string> = {
  observed: 'To: Staff',
  observer: 'To: PE',
  both: 'To: Both',
  admin: 'To: Admin',
};

const TRIGGER_VARIABLES: Record<EmailTriggerType, TemplateVariable[]> = {
  manual: [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'observationDate',
    'observationName',
    'observationType',
    'signupLink',
    'signInLink',
    'appName',
  ],
  'observation.created.standard': [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'observationDate',
    'observationName',
    'signInLink',
    'appName',
  ],
  'observation.created.workProduct': [
    'observedName',
    'observedEmail',
    'observerName',
    'signInLink',
    'appName',
  ],
  'observation.created.instructionalRound': [
    'observedName',
    'observedEmail',
    'observerName',
    'signInLink',
    'appName',
  ],
  'observation.finalized': [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'observationDate',
    'observationName',
    'observationType',
    'pdfDriveLink',
    'driveFolderLink',
    'acknowledgeLink',
    'signInLink',
    'appName',
  ],
  'observation.acknowledged': [
    'observerName',
    'observedName',
    'observedEmail',
    'observationDate',
    'observationName',
    'observationType',
    'acknowledgedDate',
    'observationLink',
    'appName',
  ],
  'staff.created': ['staffName', 'staffEmail', 'staffRole', 'signInLink', 'appName'],
  'roleYearMapping.updated': [
    'staffName',
    'staffEmail',
    'staffRole',
    'assignedComponentCount',
    'assignedDomainList',
    'signInLink',
    'appName',
  ],
  'scheduled.preObservation': [
    'observedName',
    'observedEmail',
    'observerName',
    'observationDate',
    'observationName',
    'signInLink',
    'appName',
  ],
  'scheduled.reminderIncomplete': [
    'observedName',
    'observedEmail',
    'observationType',
    'signInLink',
    'appName',
  ],
  'scheduled.reminderPlanning': [
    'observedName',
    'observedEmail',
    'observationType',
    'observationName',
    'observationDate',
    'observationLink',
    'signInLink',
    'appName',
  ],
  'scheduled.reminderReflection': [
    'observedName',
    'observedEmail',
    'observationType',
    'observationName',
    'observationDate',
    'observationLink',
    'signInLink',
    'appName',
  ],
  'scheduled.reminderOverdueFinalize': [
    'observerName',
    'observerEmail',
    'observedName',
    'observedEmail',
    'observationDate',
    'observationName',
    'observationType',
    'signInLink',
    'appName',
  ],
  'scheduled.reminderAcknowledge': [
    'observedName',
    'observerName',
    'observationDate',
    'observationName',
    'observationType',
    'pdfDriveLink',
    'acknowledgeLink',
    'appName',
  ],
  'scheduling.windowInvite': [
    'observedName',
    'observedEmail',
    'observerName',
    'bookingLink',
    'buildingName',
    'windowStartLocal',
    'windowEndLocal',
    'signInLink',
    'appName',
  ],
  'scheduling.bookingConfirmation': [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'slotDateLocal',
    'slotStartLocal',
    'slotEndLocal',
    'slotPeriodName',
    'buildingName',
    'signInLink',
    'appName',
  ],
  'scheduling.assignmentNotice': [
    'observedName',
    'observedEmail',
    'observerName',
    'slotDateLocal',
    'slotStartLocal',
    'slotEndLocal',
    'slotPeriodName',
    'buildingName',
    'signInLink',
    'appName',
  ],
  'scheduling.bookingCancelled': [
    'observedName',
    'observedEmail',
    'observerName',
    'slotDateLocal',
    'slotStartLocal',
    'cancellationReason',
    'signInLink',
    'appName',
  ],
  'scheduling.bookingRescheduled': [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'slotDateLocal',
    'slotStartLocal',
    'slotEndLocal',
    'slotPeriodName',
    'buildingName',
    'previousSlotDateLocal',
    'previousSlotStartLocal',
    'signInLink',
    'appName',
  ],
  'scheduling.windowExpired': [
    'observedName',
    'observedEmail',
    'observerName',
    'windowStartLocal',
    'windowEndLocal',
    'signInLink',
    'appName',
  ],
  'scheduling.bookingScheduleChanged': [
    'observedName',
    'observedEmail',
    'observerName',
    'observerEmail',
    'slotDateLocal',
    'slotStartLocal',
    'slotEndLocal',
    'slotPeriodName',
    'buildingName',
    'scheduleChangeReason',
    'signInLink',
    'appName',
  ],
};

type FilterCategory = 'all' | 'manual' | 'automatic' | 'scheduled';

const SAMPLE_VARS: Record<TemplateVariable, string> = {
  observerName: 'Sarah Johnson',
  observerFirstName: 'Sarah',
  observerEmail: 'sarah.johnson@orono.k12.mn.us',
  observedName: 'Alex Smith',
  observedFirstName: 'Alex',
  observedEmail: 'alex.smith@orono.k12.mn.us',
  observedRole: 'Teacher',
  observedYear: '2',
  observationDate: 'May 15, 2026',
  observationLink: 'https://peer-evaluator-rubric.web.app/observations/sample#planning',
  observationName: 'Spring Classroom Visit',
  observationType: 'Standard',
  pdfDriveLink: 'https://drive.google.com/file/d/example/view',
  driveFolderLink: 'https://drive.google.com/drive/folders/example',
  acknowledgeLink: 'https://peer-evaluator-rubric.web.app/observations/sample?ack=1',
  acknowledgedDate: 'May 22, 2026',
  appName: 'Orono Peer Observations',
  signInLink: 'https://peer-evaluator-rubric.web.app',
  staffName: 'Alex Smith',
  staffFirstName: 'Alex',
  staffEmail: 'alex.smith@orono.k12.mn.us',
  staffRole: 'Teacher',
  assignedDomainList: '3 components assigned',
  assignedComponentCount: '3',
  signupLink: 'https://calendly.com/example',
  bookingLink: 'https://peer-evaluator-rubric.web.app/book/example?token=abc123',
  slotDateLocal: 'Wednesday, May 20, 2026',
  slotStartLocal: '10:15 AM',
  slotEndLocal: '11:00 AM',
  slotPeriodName: 'Period 3',
  buildingName: 'High School',
  cancellationReason: 'Schedule conflict',
  previousSlotDateLocal: 'Monday, May 18, 2026',
  previousSlotStartLocal: '9:15 AM',
  windowStartLocal: 'May 18, 2026',
  windowEndLocal: 'May 29, 2026',
  scheduleChangeReason: 'This period was removed from the building bell schedule',
};

// ── Callable ───────────────────────────────────────────────────────────────

const sendManualEmailFn = httpsCallable<
  { templateId: string; toEmail: string; vars: Record<string, string> },
  { sent: boolean }
>(functions, 'sendManualEmail');

// ── Component ──────────────────────────────────────────────────────────────

type TemplateDoc = WithId<EmailTemplate>;

export function EmailTemplatesPage() {
  const { user } = useAuth();
  const branding = useBranding();
  const constraints = useMemo(() => [orderBy('isSystem', 'desc'), orderBy('name', 'asc')], []);
  const {
    data: templates,
    loading,
    error,
  } = useFirestoreCollection<EmailTemplate>(COLLECTIONS.emailTemplates, constraints);

  const [filter, setFilter] = useState<FilterCategory>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<TemplateDoc>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Test send dialog
  const [testDialogOpen, setTestDialogOpen] = useState(false);
  const [testEmail, setTestEmail] = useState(user?.email ?? '');
  const [testTemplateId, setTestTemplateId] = useState<string | null>(null);
  const [testSending, setTestSending] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<TemplateDoc | null>(null);

  const filtered = useMemo(() => {
    if (!templates) return [];
    if (filter === 'all') return templates;
    if (filter === 'manual') return templates.filter((t) => t.triggerType === 'manual');
    if (filter === 'automatic')
      return templates.filter(
        (t) => t.triggerType !== 'manual' && !t.triggerType.startsWith('scheduled.'),
      );
    return templates.filter((t) => t.triggerType.startsWith('scheduled.'));
  }, [templates, filter]);

  function openEditor(t: TemplateDoc) {
    if (expandedId === t.id) {
      setExpandedId(null);
    } else {
      setExpandedId(t.id);
      setEditForm({ ...t });
      setSaveError(null);
    }
  }

  async function toggleActive(t: TemplateDoc) {
    await setDoc(
      doc(db, COLLECTIONS.emailTemplates, t.id),
      { isActive: !t.isActive, updatedAt: serverTimestamp() },
      { merge: true },
    );
  }

  async function saveTemplate() {
    if (!editForm.id) return;
    setSaving(true);
    setSaveError(null);
    try {
      const templateRef = doc(db, COLLECTIONS.emailTemplates, editForm.id);
      const edits = {
        name: editForm.name,
        description: editForm.description,
        subject: editForm.subject,
        bodyHtml: editForm.bodyHtml,
        triggerType: editForm.triggerType,
        recipient: editForm.recipient,
        scheduledDays: editForm.scheduledDays,
      };
      await runTransaction(db, async (tx) => {
        // Read the doc transactionally rather than trusting the local
        // `templates` snapshot (from useFirestoreCollection's onSnapshot
        // listener). That listener can lag a concurrent save from another
        // admin by a full round trip — building the archived "previous
        // version" from stale local state would erase that other admin's
        // edit from both the live doc and history, with no trace.
        const snap = await tx.get(templateRef);
        const currentData = snap.exists() ? (snap.data() as Partial<EmailTemplate>) : undefined;
        // Raw Firestore reads bypass the schema's `.default([])` — a
        // template saved before `history` existed genuinely has no key at
        // runtime despite the type saying otherwise.
        const currentHistory =
          (currentData?.history as EmailTemplateHistoryEntry[] | undefined) ?? [];
        const history = currentData
          ? withHistoryEntry(
              currentHistory,
              { subject: currentData.subject ?? '', bodyHtml: currentData.bodyHtml ?? '' },
              user?.email ?? '',
            )
          : ((editForm.history as EmailTemplateHistoryEntry[] | undefined) ?? []);
        // Trim-to-fit safety net: an oversized template (pasted-in base64
        // images, etc.) could otherwise push the document over Firestore's
        // 1 MiB limit and permanently block every future save on it. This
        // is also what genuinely enforces the version cap in the write
        // path — the schema's `.max()` is never invoked for this write.
        const trimmedHistory = fitHistoryToByteBudget(edits, history);
        tx.set(
          templateRef,
          {
            ...edits,
            history: trimmedHistory,
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );
      });
      setExpandedId(null);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function createTemplate() {
    const newId = `custom-${String(Date.now())}-${Math.random().toString(36).slice(2, 7)}`;
    const newDoc: Record<string, unknown> = {
      templateId: newId,
      name: 'New Template',
      description: '',
      subject: 'Subject line here',
      bodyHtml: '<p>Email body here. Use {{appName}}, {{observedName}}, etc.</p>',
      variables: [],
      triggerType: 'manual',
      recipient: 'observed',
      scheduledDays: 3,
      isActive: false,
      isSystem: false,
      history: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, COLLECTIONS.emailTemplates, newId), newDoc);
    setExpandedId(newId);
    setEditForm({ ...newDoc, id: newId });
  }

  async function deleteTemplate(t: TemplateDoc) {
    await deleteDoc(doc(db, COLLECTIONS.emailTemplates, t.id));
    setDeleteTarget(null);
    if (expandedId === t.id) setExpandedId(null);
  }

  function openTestDialog(templateId: string) {
    setTestTemplateId(templateId);
    setTestEmail(user?.email ?? '');
    setTestResult(null);
    setTestDialogOpen(true);
  }

  async function sendTest() {
    if (!testTemplateId || !testEmail) return;
    setTestSending(true);
    setTestResult(null);
    try {
      await sendManualEmailFn({
        templateId: testTemplateId,
        toEmail: testEmail,
        vars: Object.fromEntries(KNOWN_TEMPLATE_VARIABLES.map((v) => [v, SAMPLE_VARS[v]])),
      });
      setTestResult('sent');
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : 'Send failed');
    } finally {
      setTestSending(false);
    }
  }

  function substitutePreview(html: string): string {
    const content = html.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      return (
        (SAMPLE_VARS as Partial<Record<TemplateVariable, string>>)[key as TemplateVariable] ??
        `[${key}]`
      );
    });
    return renderEmailShell(content, {
      appName: branding.appName,
      logoUrl: branding.logoUrl,
      iconUrl: branding.iconUrl ?? `${window.location.origin}/brand/torch-icon.png`,
      signInLink: SAMPLE_VARS.signInLink,
      preferencesLink: `${SAMPLE_VARS.signInLink}/profile#email-preferences`,
    });
  }

  return (
    <PageHeader
      title="Email Templates"
      subtitle="Manage notification templates. System templates can be toggled but not deleted."
      variant="light"
      breadcrumb={['Admin', 'Email Templates']}
      actions={
        <Button onClick={() => void createTemplate()}>
          <Plus className="mr-1.5 h-4 w-4" />
          New Template
        </Button>
      }
    >
      {error ? (
        <div className="border-destructive bg-ops-red-lighter text-ops-red-dark mb-4 rounded-md border-l-4 px-4 py-3">
          Failed to load templates: {error.message}
        </div>
      ) : null}

      {/* Filter bar */}
      <div className="mb-4 flex gap-2">
        {(['all', 'manual', 'automatic', 'scheduled'] as FilterCategory[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`rounded-full px-3 py-1 text-xs font-medium capitalize transition-colors ${
              filter === f
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-muted-foreground hover:bg-accent'
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Template list */}
      <div className="border-border bg-background divide-border divide-y rounded-lg border">
        {loading && !templates ? (
          <>
            <span className="sr-only" role="status" aria-live="polite">
              Loading email templates…
            </span>
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={`skeleton-${String(i)}`} className="flex items-center gap-3 px-4 py-3">
                <Skeleton className="h-5 w-5 rounded-full" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-56" />
                  <Skeleton className="h-3 w-72" />
                </div>
                <Skeleton className="h-7 w-16" />
              </div>
            ))}
          </>
        ) : filtered.length === 0 ? (
          <p className="text-muted-foreground py-8 text-center text-sm">No templates.</p>
        ) : (
          filtered.map((t) => (
            <TemplateRow
              key={t.id}
              template={t}
              expanded={expandedId === t.id}
              editForm={editForm}
              saving={saving}
              saveError={saveError}
              onToggle={() => void toggleActive(t)}
              onEditToggle={() => openEditor(t)}
              onFormChange={setEditForm}
              onSave={() => void saveTemplate()}
              onOpenTest={() => openTestDialog(t.id)}
              onDelete={() => setDeleteTarget(t)}
              substitutePreview={substitutePreview}
            />
          ))
        )}
      </div>

      {/* Test send dialog */}
      <Dialog open={testDialogOpen} onOpenChange={setTestDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send Test Email</DialogTitle>
            <DialogDescription>
              Send this template with sample data to any address.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="test-email">Send to</Label>
            <Input
              id="test-email"
              type="email"
              value={testEmail}
              onChange={(e) => setTestEmail(e.target.value)}
            />
          </div>
          {testResult === 'sent' ? (
            <p className="text-sm text-green-700">Test email sent!</p>
          ) : testResult ? (
            <p className="text-destructive text-sm">{testResult}</p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setTestDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void sendTest()} disabled={testSending || !testEmail}>
              {testSending ? 'Sending…' : 'Send Test'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirm dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Template</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete &quot;{deleteTarget?.name}&quot;? This cannot be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => deleteTarget && void deleteTemplate(deleteTarget)}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageHeader>
  );
}

// ── TemplateRow sub-component ───────────────────────────────────────────────

interface TemplateRowProps {
  template: TemplateDoc;
  expanded: boolean;
  editForm: Partial<TemplateDoc>;
  saving: boolean;
  saveError: string | null;
  onToggle: () => void;
  onEditToggle: () => void;
  onFormChange: (form: Partial<TemplateDoc>) => void;
  onSave: () => void;
  onOpenTest: () => void;
  onDelete: () => void;
  substitutePreview: (html: string) => string;
}

function TemplateRow({
  template: t,
  expanded,
  editForm,
  saving,
  saveError,
  onToggle,
  onEditToggle,
  onFormChange,
  onSave,
  onOpenTest,
  onDelete,
  substitutePreview,
}: TemplateRowProps) {
  const triggerType = editForm.triggerType ?? t.triggerType;
  const relevantVars: TemplateVariable[] = (
    TRIGGER_VARIABLES as Partial<Record<EmailTriggerType, TemplateVariable[]>>
  )[triggerType] ?? [...KNOWN_TEMPLATE_VARIABLES];
  const isScheduled = triggerType.startsWith('scheduled.');
  // Some scheduled triggers hardcode their recipient in
  // scheduledEmailReminders.ts and ignore this field entirely — the
  // selector must not imply the choice does anything for them.
  const recipientFixed = hasFixedRecipient(triggerType);
  const fixedRecipientDescription = FIXED_RECIPIENT_DESCRIPTION[triggerType];
  // `history` carries a schema default, but a raw Firestore read (this is a
  // plain client SDK snapshot, not a Zod-parsed doc) bypasses that default —
  // a template saved before this field existed genuinely has no `history`
  // key at runtime despite the type saying otherwise, so fall back
  // explicitly rather than trust the static type.
  const history = (t.history as EmailTemplateHistoryEntry[] | undefined) ?? [];

  return (
    <div>
      {/* Row header */}
      <div className="flex items-start gap-3 px-4 py-3">
        {/* Active toggle */}
        <button
          role="switch"
          aria-checked={t.isActive}
          onClick={onToggle}
          className={`focus-visible:ring-ring relative mt-1 inline-flex h-5 w-9 shrink-0 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
            t.isActive ? 'bg-green-500' : 'bg-gray-300'
          }`}
          title={t.isActive ? 'Active — click to disable' : 'Inactive — click to enable'}
        >
          <span
            className={`inline-block h-4 w-4 translate-y-0.5 rounded-full bg-white shadow transition-transform ${
              t.isActive ? 'translate-x-4.5' : 'translate-x-0.5'
            }`}
          />
        </button>

        {/* Name + badges — wrap on narrow screens so each badge stays
            readable instead of overflowing. */}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium break-words">{t.name}</div>
          <div className="mt-1 flex flex-wrap gap-1">
            <span className="inline-flex items-center rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-700">
              {TRIGGER_LABELS[t.triggerType]}
            </span>
            <span className="inline-flex items-center rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
              {RECIPIENT_LABELS[t.recipient]}
            </span>
            {t.isSystem ? (
              <span className="inline-flex items-center rounded bg-gray-200 px-1.5 py-0.5 text-xs text-gray-500">
                System
              </span>
            ) : null}
          </div>
        </div>

        {/* Edit toggle */}
        <Button variant="ghost" size="sm" onClick={onEditToggle} className="shrink-0">
          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          <span className="ml-1 hidden sm:inline">{expanded ? 'Close' : 'Edit'}</span>
        </Button>
      </div>

      {/* Inline editor */}
      {expanded ? (
        <div className="border-border bg-muted/30 space-y-4 border-t px-4 py-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>Name</Label>
              <Input
                value={editForm.name ?? ''}
                onChange={(e) => onFormChange({ ...editForm, name: e.target.value })}
              />
            </div>
            <div className="grid gap-1.5">
              <Label>Description</Label>
              <Input
                value={editForm.description ?? ''}
                onChange={(e) => onFormChange({ ...editForm, description: e.target.value })}
              />
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label>Subject</Label>
            <Input
              value={editForm.subject ?? ''}
              onChange={(e) => onFormChange({ ...editForm, subject: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="grid gap-1.5">
              <Label>Trigger</Label>
              <select
                className="border-input bg-background rounded-md border px-3 py-2 text-sm"
                value={editForm.triggerType ?? t.triggerType}
                onChange={(e) =>
                  onFormChange({ ...editForm, triggerType: e.target.value as EmailTriggerType })
                }
              >
                {EMAIL_TRIGGER_TYPES.map((tt) => (
                  <option key={tt} value={tt}>
                    {TRIGGER_LABELS[tt]}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`recipient-${t.id}`}>Recipient</Label>
              <select
                id={`recipient-${t.id}`}
                disabled={recipientFixed}
                aria-disabled={recipientFixed}
                className="border-input bg-background disabled:bg-muted disabled:text-muted-foreground rounded-md border px-3 py-2 text-sm disabled:cursor-not-allowed"
                value={editForm.recipient ?? t.recipient}
                onChange={(e) =>
                  onFormChange({ ...editForm, recipient: e.target.value as EmailRecipientType })
                }
              >
                {EMAIL_RECIPIENT_TYPES.map((r) => (
                  <option key={r} value={r}>
                    {RECIPIENT_LABELS[r]}
                  </option>
                ))}
              </select>
              {recipientFixed ? (
                <p className="text-muted-foreground text-xs">
                  Recipient is fixed for this trigger — always sent to{' '}
                  {fixedRecipientDescription ?? 'a fixed recipient'}. This setting has no effect.
                </p>
              ) : null}
            </div>
            {isScheduled ? (
              <div className="grid gap-1.5">
                <Label>Days</Label>
                <Input
                  type="number"
                  min={1}
                  value={editForm.scheduledDays ?? t.scheduledDays}
                  onChange={(e) =>
                    onFormChange({ ...editForm, scheduledDays: Number(e.target.value) })
                  }
                />
              </div>
            ) : null}
          </div>

          {/* Body editor — visual with variable pills, raw-HTML fallback */}
          <EmailBodyField
            value={editForm.bodyHtml ?? ''}
            onChange={(html) => onFormChange({ ...editForm, bodyHtml: html })}
            variables={relevantVars}
          />
          {ACK_BUTTON_TRIGGERS.has(triggerType) ? (
            <p className="text-muted-foreground -mt-2 text-xs">
              An <strong>Acknowledge receipt</strong> button is added below this message
              automatically, unless you insert the Acknowledge receipt link yourself.
            </p>
          ) : null}

          {/* Preview — sandboxed iframe prevents script execution */}
          {editForm.bodyHtml ? (
            <div className="border-border rounded-md border bg-white p-3">
              <p className="text-muted-foreground mb-2 text-xs font-medium">
                Preview (sample data)
              </p>
              <iframe
                sandbox=""
                srcDoc={substitutePreview(editForm.bodyHtml)}
                className="min-h-[440px] w-full border-0"
                title="Email preview"
              />
            </div>
          ) : null}

          {/* Version history — restore copies a prior version's subject/body
              back into the form for the admin to review, never a silent
              overwrite; the admin still has to hit Save. */}
          {history.length > 0 ? (
            <TemplateHistoryPanel
              history={history}
              substitutePreview={substitutePreview}
              onRestore={(v) =>
                onFormChange({ ...editForm, subject: v.subject, bodyHtml: v.bodyHtml })
              }
            />
          ) : null}

          {saveError ? <p className="text-destructive text-sm">{saveError}</p> : null}

          {/* Action row */}
          <div className="flex items-center gap-2">
            <Button onClick={onSave} disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
            <Button variant="outline" onClick={onOpenTest}>
              <Mail className="mr-1.5 h-4 w-4" />
              Send Test…
            </Button>
            {!t.isSystem ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive ml-auto"
                onClick={onDelete}
              >
                <Trash2 className="mr-1 h-4 w-4" />
                Delete
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── TemplateHistoryPanel sub-component ──────────────────────────────────────

interface TemplateHistoryPanelProps {
  history: EmailTemplateHistoryEntry[];
  substitutePreview: (html: string) => string;
  onRestore: (entry: EmailTemplateHistoryEntry) => void;
}

/** Collapsible 'History' disclosure listing prior versions, mirroring the
 *  sandboxed-iframe preview pattern used for the live draft above. Each
 *  version can be individually previewed and restored — restoring only
 *  copies that version's subject/body into the edit form; the admin still
 *  has to review and hit Save. */
export function TemplateHistoryPanel({
  history,
  substitutePreview,
  onRestore,
}: TemplateHistoryPanelProps) {
  const [open, setOpen] = useState(false);
  // Keyed by a stable identity (editedAt + subject), not array position:
  // `history` is a live-updating prop, and another admin's save prepends a
  // new entry that shifts every existing entry's index. If the previewed
  // entry's key no longer appears in `history` (e.g. it fell off the
  // MAX_TEMPLATE_HISTORY cap), no row matches `previewKey` and the preview
  // simply — and correctly — shows nothing, rather than silently swapping
  // to whatever unrelated version now sits at the old index.
  const [previewKey, setPreviewKey] = useState<string | null>(null);

  return (
    <div className="border-border rounded-md border">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-sm font-medium"
      >
        <span className="flex items-center gap-1.5">
          <History className="h-4 w-4" />
          Version history ({history.length})
        </span>
        {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
      </button>
      {open ? (
        <div className="border-border divide-border divide-y border-t">
          {history.map((v) => {
            const key = historyEntryKey(v);
            const isPreviewing = previewKey === key;
            return (
              <div key={key} className="space-y-2 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{v.subject}</p>
                    <p className="text-muted-foreground text-xs">
                      {formatHistoryTimestamp(v.editedAt)} · {v.editedBy}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPreviewKey(isPreviewing ? null : key)}
                    >
                      {isPreviewing ? 'Hide' : 'Preview'}
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => onRestore(v)}>
                      Restore
                    </Button>
                  </div>
                </div>
                {isPreviewing ? (
                  <iframe
                    sandbox=""
                    srcDoc={substitutePreview(v.bodyHtml)}
                    className="min-h-[300px] w-full rounded border-0 bg-white"
                    title={`Version preview ${key}`}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Format a history entry's `editedAt` — a Firestore Timestamp once read
 *  back from a live snapshot, but a plain Date for an entry just staged
 *  client-side before the write resolves. */
function formatHistoryTimestamp(value: EmailTemplateHistoryEntry['editedAt']): string {
  const date = value instanceof Timestamp ? value.toDate() : value;
  if (!(date instanceof Date)) return String(value);
  return date.toLocaleString();
}
