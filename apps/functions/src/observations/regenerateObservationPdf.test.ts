import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { CallableRequest } from 'firebase-functions/v2/https';
import {
  APP_SETTINGS_DOC_ID,
  COLLECTIONS,
  OBSERVATION_STATUS,
  OBSERVATION_TYPES,
} from '@ops/shared';

type Fn = ((...args: unknown[]) => unknown) | undefined;

interface HState {
  db: unknown;
  parentFolderId: string;
  drive: {
    ensureObservationFolder: Fn;
    getDriveLinks: Fn;
    shareObservationFolderWithObservers: Fn;
    shareWithUser: Fn;
    uploadFileToFolder: Fn;
    deleteDriveFile: Fn;
    replaceFileContent: Fn;
    filesInObservationFolder: Fn;
  };
  renderObservationPdf: Fn;
  loadRateLimits: Fn;
  checkRateLimit: Fn;
}

process.env['FIREBASE_CONFIG'] = JSON.stringify({ projectId: 'test' });
process.env['GCLOUD_PROJECT'] = 'test';

// ---------------------------------------------------------------------------
// Hoisted test state read by the module mocks below.
// ---------------------------------------------------------------------------
const h = vi.hoisted((): HState => ({
  db: undefined,
  parentFolderId: 'parent-folder-id',
  drive: {
    ensureObservationFolder: undefined,
    getDriveLinks: undefined,
    shareObservationFolderWithObservers: undefined,
    shareWithUser: undefined,
    uploadFileToFolder: undefined,
    deleteDriveFile: undefined,
    replaceFileContent: undefined,
    filesInObservationFolder: undefined,
  },
  renderObservationPdf: undefined,
  loadRateLimits: undefined,
  checkRateLimit: undefined,
}));

vi.mock('firebase-admin/app', () => ({ getApps: () => [{}], initializeApp: vi.fn() }));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => h.db,
  FieldValue: { serverTimestamp: () => '__server_ts__' },
}));

vi.mock('firebase-functions/params', () => ({
  defineString: () => ({ value: () => h.parentFolderId }),
}));

vi.mock('../lib/drive.js', () => ({
  // Real value, not a spy: the function's own options block reads it at module
  // load to pin the runtime service account, so a mock returning undefined
  // would silently deploy under the wrong identity.
  DRIVE_SERVICE_ACCOUNT: 'peer-eval-svc@peer-evaluator-rubric.iam.gserviceaccount.com',
  DRIVE_SECRETS: [],
  ensureObservationFolder: (...a: unknown[]) => h.drive.ensureObservationFolder?.(...a),
  getDriveLinks: (...a: unknown[]) => h.drive.getDriveLinks?.(...a),
  shareObservationFolderWithObservers: (...a: unknown[]) =>
    h.drive.shareObservationFolderWithObservers?.(...a),
  shareWithUser: (...a: unknown[]) => h.drive.shareWithUser?.(...a),
  uploadFileToFolder: (...a: unknown[]) => h.drive.uploadFileToFolder?.(...a),
  deleteDriveFile: (...a: unknown[]) => h.drive.deleteDriveFile?.(...a),
  replaceFileContent: (...a: unknown[]) => h.drive.replaceFileContent?.(...a),
  filesInObservationFolder: (...a: unknown[]) => h.drive.filesInObservationFolder?.(...a),
}));

vi.mock('../lib/pdfRenderer.js', () => ({
  renderObservationPdf: (...a: unknown[]) => h.renderObservationPdf?.(...a),
}));

// The fixed-window limiter itself is unit-tested in rateLimit.test.ts — here
// we only need to control what it decides for this callable's integration.
vi.mock('../lib/rateLimit.js', () => ({
  RATE_LIMIT_KEYS: { pdfRegeneration: 'pdfRegeneration' },
  loadRateLimits: (...a: unknown[]) => h.loadRateLimits?.(...a),
  checkRateLimit: (...a: unknown[]) => h.checkRateLimit?.(...a),
}));

const { regenerateObservationPdf } = await import('./regenerateObservationPdf.js');

const run = (req: Partial<CallableRequest>) =>
  (regenerateObservationPdf as unknown as { run: (r: unknown) => Promise<unknown> }).run(req);

// ---------------------------------------------------------------------------
// Configurable in-memory Firestore fake
// ---------------------------------------------------------------------------

interface DbConfig {
  observation: Record<string, unknown> | null;
  role?: Record<string, unknown> & { id: string };
  rubric?: Record<string, unknown>;
  mapping?: Record<string, unknown> | null;
  /** Rows for db.collection('workProductQuestions') queries. */
  questions?: Record<string, unknown>[];
  /** The appSettings/app doc (undefined → missing). */
  appSettings?: Record<string, unknown>;
  /** Staff emails with a /staff doc. */
  staff?: string[];
}

interface Recorder {
  obsUpdates: Record<string, unknown>[];
  auditAdds: Record<string, unknown>[];
}

function buildDb(config: DbConfig): { db: unknown; rec: Recorder } {
  const rec: Recorder = { obsUpdates: [], auditAdds: [] };
  const obsPath = `${COLLECTIONS.observations}/obs-1`;
  const obsState = { data: config.observation };

  const obsRef = {
    get: () =>
      Promise.resolve({
        exists: obsState.data !== null,
        id: 'obs-1',
        data: () => obsState.data ?? undefined,
      }),
    update: (patch: Record<string, unknown>) => {
      rec.obsUpdates.push(patch);
      return Promise.resolve();
    },
  };

  function doc(path: string) {
    if (path === obsPath) return obsRef;
    if (config.rubric && path.startsWith(`${COLLECTIONS.rubrics}/`)) {
      return {
        get: () =>
          Promise.resolve({
            exists: true,
            id: path.split('/')[1],
            data: () => config.rubric,
          }),
      };
    }
    if (path === `${COLLECTIONS.appSettings}/${APP_SETTINGS_DOC_ID}`) {
      return {
        get: () =>
          Promise.resolve({
            exists: config.appSettings !== undefined,
            data: () => config.appSettings,
          }),
      };
    }
    if (path.startsWith(`${COLLECTIONS.staff}/`)) {
      const exists = (config.staff ?? []).includes(path.slice(COLLECTIONS.staff.length + 1));
      return { get: () => Promise.resolve({ exists, data: () => (exists ? {} : undefined) }) };
    }
    if (path.startsWith(`${COLLECTIONS.roleYearMappings}/`)) {
      return {
        get: () =>
          Promise.resolve({
            exists: config.mapping !== undefined && config.mapping !== null,
            data: () => config.mapping ?? undefined,
          }),
      };
    }
    return { get: () => Promise.resolve({ exists: false, data: () => undefined }) };
  }

  function collection(name: string) {
    return {
      doc: (id: string) => ({
        get: () => {
          if (name === COLLECTIONS.roles && config.role?.id === id) {
            return Promise.resolve({ exists: true, id, data: () => config.role });
          }
          return Promise.resolve({ exists: false, data: () => undefined });
        },
      }),
      where: (field: string, _op: string, val: unknown) => {
        const rows =
          name === COLLECTIONS.workProductQuestions
            ? (config.questions ?? []).filter((r) => r[field] === val)
            : [];
        const docs = rows.map((r) => ({ data: () => r }));
        const result = Promise.resolve({ empty: docs.length === 0, docs });
        return { limit: () => ({ get: () => result }), get: () => result };
      },
      add: (data: Record<string, unknown>) => {
        if (name === COLLECTIONS.auditLog) rec.auditAdds.push(data);
        return Promise.resolve({ id: 'audit-1' });
      },
    };
  }

  return { db: { collection, doc }, rec };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OBSERVER = 'observer@orono.k12.mn.us';
const OBSERVED = 'observed@orono.k12.mn.us';

function finalizedObservation(over: Record<string, unknown> = {}) {
  return {
    status: OBSERVATION_STATUS.finalized,
    type: OBSERVATION_TYPES.standard,
    observerEmail: OBSERVER,
    observedEmail: OBSERVED,
    observedName: 'Observed Person',
    observedRole: 'teacher',
    observedYear: 1,
    pdfDriveFileId: 'pdf-old',
    driveFolderId: 'folder-1',
    ...over,
  };
}

function observerRequest(over: Record<string, unknown> = {}): Partial<CallableRequest> {
  return {
    auth: {
      uid: 'uid-1',
      token: {
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
        email: OBSERVER,
        claimsEmail: OBSERVER,
      },
    },
    data: { observationId: 'obs-1' },
    ...over,
  } as unknown as Partial<CallableRequest>;
}

function happyConfig(obsOver: Record<string, unknown> = {}): DbConfig {
  return {
    observation: finalizedObservation(obsOver),
    role: { id: 'teacher', roleId: 'teacher', displayName: 'Teacher', rubricId: 'rubric-1' },
    rubric: { rubricId: 'rubric-1', displayName: 'Teaching Rubric', domains: [] },
    mapping: null,
    staff: [OBSERVED],
  };
}

function installHappyDrive() {
  h.drive.ensureObservationFolder = vi.fn().mockResolvedValue('folder-1');
  h.drive.uploadFileToFolder = vi.fn().mockResolvedValue({ fileId: 'pdf-new' });
  h.drive.shareWithUser = vi.fn().mockResolvedValue(undefined);
  h.drive.shareObservationFolderWithObservers = vi.fn().mockResolvedValue(undefined);
  h.drive.getDriveLinks = vi.fn().mockResolvedValue({ webViewLink: 'https://drive/view/pdf-new' });
  h.drive.deleteDriveFile = vi.fn().mockResolvedValue(undefined);
  // Old PDF gone by default, so the fresh-upload path runs.
  h.drive.replaceFileContent = vi.fn().mockResolvedValue(null);
  // Every id is in the observation's folder unless a test says otherwise.
  h.drive.filesInObservationFolder = vi.fn((args: unknown) =>
    Promise.resolve((args as { fileIds: string[] }).fileIds),
  );
  h.renderObservationPdf = vi.fn().mockResolvedValue(Buffer.from('pdf'));
}

/** Allowed by default so happy-path tests don't need to set this up. */
function installAllowingRateLimit() {
  h.loadRateLimits = vi.fn().mockResolvedValue({ pdfRegenerationsPerHour: 10 });
  h.checkRateLimit = vi
    .fn()
    .mockResolvedValue({ allowed: true, remaining: 9, resetAtMs: Date.now() + 1000 });
}

beforeEach(() => {
  h.parentFolderId = 'parent-folder-id';
  installHappyDrive();
  installAllowingRateLimit();
});

describe('regenerateObservationPdf — rate limiting', () => {
  it('proceeds to render when the limiter allows the request', async () => {
    const { db, rec } = buildDb(happyConfig());
    h.db = db;
    const result = await run(observerRequest());

    expect(result).toEqual({
      pdfDriveFileId: 'pdf-new',
      driveFolderId: 'folder-1',
      pdfWebViewLink: 'https://drive/view/pdf-new',
    });
    expect(h.checkRateLimit).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        userEmail: OBSERVER,
        key: 'pdfRegeneration',
        max: 10,
        windowMs: 60 * 60 * 1000,
      }),
    );
    expect(rec.auditAdds.some((a) => a['action'] === 'pdf_regenerated')).toBe(true);
  });

  it('denies with resource-exhausted and audits the trip once the hourly limit is reached', async () => {
    h.checkRateLimit = vi
      .fn()
      .mockResolvedValue({ allowed: false, remaining: 0, resetAtMs: Date.now() + 1000 });
    const { db, rec } = buildDb(happyConfig());
    h.db = db;

    await expect(run(observerRequest())).rejects.toMatchObject({ code: 'resource-exhausted' });

    // No rendering/Drive work should have happened once denied.
    expect(h.renderObservationPdf).not.toHaveBeenCalled();
    expect(h.drive.uploadFileToFolder).not.toHaveBeenCalled();
    expect(rec.obsUpdates).toHaveLength(0);

    // The trip is audited with the rate_limit_tripped action.
    const tripAudit = rec.auditAdds.find((a) => a['action'] === 'rate_limit_tripped');
    expect(tripAudit).toBeDefined();
    expect(tripAudit?.['userEmail']).toBe(OBSERVER);
    expect(tripAudit?.['target']).toBe(`${COLLECTIONS.observations}/obs-1`);
  });

  it('fails closed (does not regenerate) when loadRateLimits throws', async () => {
    h.loadRateLimits = vi.fn().mockRejectedValue(new Error('firestore unavailable'));
    const { db, rec } = buildDb(happyConfig());
    h.db = db;

    await expect(run(observerRequest())).rejects.toThrow('firestore unavailable');
    expect(h.renderObservationPdf).not.toHaveBeenCalled();
    expect(h.drive.uploadFileToFolder).not.toHaveBeenCalled();
    expect(rec.obsUpdates).toHaveLength(0);
  });

  it('fails closed (does not regenerate) when checkRateLimit throws', async () => {
    // e.g. the counter transaction exhausting its optimistic-concurrency
    // retries under sustained contention from concurrent tabs.
    h.checkRateLimit = vi.fn().mockRejectedValue(new Error('transaction retries exhausted'));
    const { db, rec } = buildDb(happyConfig());
    h.db = db;

    await expect(run(observerRequest())).rejects.toThrow('transaction retries exhausted');
    expect(h.renderObservationPdf).not.toHaveBeenCalled();
    expect(h.drive.uploadFileToFolder).not.toHaveBeenCalled();
    expect(rec.obsUpdates).toHaveLength(0);
  });

  it('does not consult the limiter before the existing observer-or-admin guard', async () => {
    const { db } = buildDb(happyConfig());
    h.db = db;
    const stranger = {
      auth: {
        uid: 'u',
        token: {
          email_verified: true,
          firebase: { sign_in_provider: 'google.com' },
          email: 'stranger@orono.k12.mn.us',
          claimsEmail: 'stranger@orono.k12.mn.us',
        },
      },
      data: { observationId: 'obs-1' },
    } as unknown as Partial<CallableRequest>;

    await expect(run(stranger)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(h.checkRateLimit).not.toHaveBeenCalled();
  });
});

describe('regenerateObservationPdf — report contents and file handling', () => {
  it('writes over the existing PDF so the emailed link keeps working', async () => {
    h.drive.replaceFileContent = vi.fn().mockResolvedValue('pdf-old');
    const { db, rec } = buildDb(happyConfig());
    h.db = db;
    const result = await run(observerRequest());

    expect(h.drive.replaceFileContent).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 'pdf-old', mimeType: 'application/pdf' }),
    );
    expect(h.drive.uploadFileToFolder).not.toHaveBeenCalled();
    expect(h.drive.deleteDriveFile).not.toHaveBeenCalled();
    expect(result).toMatchObject({ pdfDriveFileId: 'pdf-old' });
    expect(rec.obsUpdates[0]?.['pdfDriveFileId']).toBe('pdf-old');
  });

  it('shares the folder with a staff-backed observee', async () => {
    const { db } = buildDb(happyConfig());
    h.db = db;
    await run(observerRequest());
    expect(h.drive.shareWithUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: OBSERVED, role: 'reader' }),
    );
  });

  it('still regenerates but shares nothing with an observedEmail that has no staff record', async () => {
    const { db } = buildDb(happyConfig({ observedEmail: 'someone@gmail.com' }));
    h.db = db;
    await expect(run(observerRequest())).resolves.toMatchObject({ pdfDriveFileId: 'pdf-new' });
    expect(h.drive.shareWithUser).not.toHaveBeenCalled();
  });

  it('uploads a fresh PDF and drops the old reference when the old file is gone', async () => {
    const { db } = buildDb(happyConfig());
    h.db = db;
    const result = await run(observerRequest());

    expect(h.drive.uploadFileToFolder).toHaveBeenCalledOnce();
    expect(h.drive.deleteDriveFile).toHaveBeenCalledWith('pdf-old');
    expect(result).toMatchObject({ pdfDriveFileId: 'pdf-new' });
  });

  it('neither overwrites nor deletes an old PDF outside the observation folder', async () => {
    h.drive.filesInObservationFolder = vi.fn().mockResolvedValue([]);
    h.drive.replaceFileContent = vi.fn().mockResolvedValue('pdf-old');
    const { db } = buildDb(happyConfig());
    h.db = db;
    const result = await run(observerRequest());

    expect(h.drive.replaceFileContent).not.toHaveBeenCalled();
    expect(h.drive.deleteDriveFile).not.toHaveBeenCalled();
    expect(h.drive.uploadFileToFolder).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ pdfDriveFileId: 'pdf-new' });
  });

  it('renders and re-snapshots assigned components plus off-assignment ratings', async () => {
    const config = happyConfig({
      observationData: {
        c1: { proficiency: 'basic', selectedLookForIds: [], scratchNotes: '' },
        c4: { proficiency: 'distinguished', selectedLookForIds: [], scratchNotes: '' },
      },
    });
    config.rubric = {
      rubricId: 'rubric-1',
      displayName: 'Teaching Rubric',
      domains: [
        { id: 'd1', components: [{ id: 'c1' }, { id: 'c2' }] },
        { id: 'd2', components: [{ id: 'c3' }, { id: 'c4' }] },
      ],
    };
    config.mapping = { assignedComponentIds: ['c2'] };
    const { db, rec } = buildDb(config);
    h.db = db;
    await run(observerRequest());

    const renderArgs = (h.renderObservationPdf as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      activeComponentIds: string[];
    };
    expect(renderArgs.activeComponentIds).toEqual(['c1', 'c2', 'c4']);
    const snapshot = rec.obsUpdates[0]?.['rubricSnapshot'] as {
      assignedComponentIds: string[];
      domains: { id: string; components: { id: string }[] }[];
    };
    expect(snapshot.assignedComponentIds).toEqual(['c1', 'c2', 'c4']);
    expect(snapshot.domains.map((d) => d.components.map((c) => c.id))).toEqual([
      ['c1', 'c2'],
      ['c4'],
    ]);
  });

  it('renders with the question texts and branding a finalize would use', async () => {
    const config = happyConfig({
      workProductAnswers: [{ questionId: 'q1', answer: 'My answer' }],
    });
    config.questions = [
      { questionId: 'q1', text: 'What went well?', order: 0, isActive: true, type: 'standard' },
    ];
    config.appSettings = {
      branding: { appName: 'Orono Observations', logoUrl: 'https://logo.test/x.png' },
    };
    const { db } = buildDb(config);
    h.db = db;
    await run(observerRequest());

    const renderArgs = (h.renderObservationPdf as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      workProductQuestions: { questionId: string; text: string; phase: string }[];
      branding?: Record<string, unknown>;
    };
    expect(renderArgs.workProductQuestions).toEqual([
      { questionId: 'q1', text: 'What went well?', phase: 'pre' },
    ]);
    expect(renderArgs.branding).toEqual({
      appName: 'Orono Observations',
      logoUrl: 'https://logo.test/x.png',
    });
  });

  it('omits branding when appSettings has none', async () => {
    const { db } = buildDb(happyConfig());
    h.db = db;
    await run(observerRequest());

    const renderArgs = (h.renderObservationPdf as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      workProductQuestions: unknown[];
      branding?: unknown;
    };
    expect(renderArgs.workProductQuestions).toEqual([]);
    expect(renderArgs).not.toHaveProperty('branding');
  });
});
