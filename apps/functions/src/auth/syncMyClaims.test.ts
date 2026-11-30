import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { CallableRequest } from 'firebase-functions/v2/https';
import { HttpsError } from 'firebase-functions/v2/https';

process.env['FIREBASE_CONFIG'] = JSON.stringify({ projectId: 'test' });
process.env['GCLOUD_PROJECT'] = 'test';

// Hoisted test state the mock factories read from.
const state = vi.hoisted(() => ({
  staffData: undefined as Record<string, unknown> | undefined,
  /** Per-read overrides for the staff doc, consumed in order before staffData. */
  staffReads: [] as (Record<string, unknown> | undefined)[],
  setClaims: undefined as ReturnType<typeof vi.fn> | undefined,
  /** The caller's Auth user record (getUser). */
  user: undefined as Record<string, unknown> | undefined,
  updateStaff: undefined as ((patch: Record<string, unknown>) => Promise<void>) | undefined,
  addAuditLog: undefined as ((entry: Record<string, unknown>) => Promise<void>) | undefined,
}));

const SERVER_TIMESTAMP = { __sentinel: 'serverTimestamp' };

vi.mock('firebase-admin/app', () => ({
  getApps: () => [{}],
  initializeApp: vi.fn(),
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    setCustomUserClaims: state.setClaims,
    getUser: () => Promise.resolve(state.user),
  }),
}));

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP },
  getFirestore: () => ({
    doc: () => ({
      get: () => {
        const data = state.staffReads.length > 0 ? state.staffReads.shift() : state.staffData;
        return Promise.resolve({ exists: data !== undefined, data: () => data });
      },
      update: (patch: Record<string, unknown>) => state.updateStaff?.(patch),
    }),
    collection: () => ({
      add: (entry: Record<string, unknown>) => state.addAuditLog?.(entry),
    }),
  }),
}));

const { syncMyClaims } = await import('./syncMyClaims.js');

// The callable's underlying handler, invoked directly for unit testing.
const run = (req: Partial<CallableRequest>) =>
  (syncMyClaims as unknown as { run: (r: unknown) => Promise<unknown> }).run(req);

function authedRequest(email: string, uid = 'uid-1'): Partial<CallableRequest> {
  // The Auth account behind a real Google sign-in: its Google identity
  // asserts the account's email.
  state.user = {
    uid,
    email,
    emailVerified: true,
    providerData: [{ providerId: 'google.com', email }],
  };
  return {
    auth: {
      uid,
      token: { email_verified: true, firebase: { sign_in_provider: 'google.com' }, email },
    },
  } as unknown as Partial<CallableRequest>;
}

beforeEach(() => {
  state.staffData = undefined;
  state.staffReads = [];
  state.setClaims = vi.fn().mockResolvedValue(undefined);
  state.updateStaff = vi.fn().mockResolvedValue(undefined);
  state.addAuditLog = vi.fn().mockResolvedValue(undefined);
});

describe('syncMyClaims', () => {
  it('rejects an unauthenticated call', async () => {
    await expect(run({})).rejects.toBeInstanceOf(HttpsError);
    await expect(run({})).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('rejects a non-Orono-domain account', async () => {
    await expect(run(authedRequest('outsider@gmail.com'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(state.setClaims).not.toHaveBeenCalled();
  });

  it('issues null/false claims when no staff doc exists', async () => {
    state.staffData = undefined;
    const result = await run(authedRequest('nobody@orono.k12.mn.us'));
    expect(result).toEqual({ role: null, hasSpecialAccess: false, isAdmin: false });
    expect(state.setClaims).toHaveBeenCalledWith('uid-1', {
      role: null,
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 'nobody@orono.k12.mn.us',
    });
  });

  it('grants admin + special access for an administrator role', async () => {
    state.staffData = { role: 'administrator' };
    const result = await run(authedRequest('boss@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'administrator', hasSpecialAccess: true, isAdmin: true });
  });

  it('grants special (non-admin) access for a peer-evaluator role', async () => {
    state.staffData = { role: 'peer-evaluator' };
    const result = await run(authedRequest('pe@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'peer-evaluator', hasSpecialAccess: true, isAdmin: false });
  });

  it('grants admin via the hasAdminAccess flag even for a plain role', async () => {
    state.staffData = { role: 'teacher', hasAdminAccess: true };
    const result = await run(authedRequest('t@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'teacher', hasSpecialAccess: true, isAdmin: true });
  });

  it('gives a plain teacher no elevated access', async () => {
    state.staffData = { role: 'teacher' };
    const result = await run(authedRequest('t@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'teacher', hasSpecialAccess: false, isAdmin: false });
  });

  it('issues null/false claims to an archived full-access member', async () => {
    state.staffData = { role: 'full-access', hasAdminAccess: true, isActive: false };
    const result = await run(authedRequest('gone@orono.k12.mn.us'));
    expect(result).toEqual({ role: null, hasSpecialAccess: false, isAdmin: false });
    expect(state.setClaims).toHaveBeenCalledWith('uid-1', {
      role: null,
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 'gone@orono.k12.mn.us',
    });
  });

  it('re-sets claims when the member is archived between the read and the write', async () => {
    state.staffReads = [{ role: 'full-access', isActive: true }];
    state.staffData = { role: 'full-access', isActive: false };
    const result = await run(authedRequest('boss@orono.k12.mn.us'));
    expect(result).toEqual({ role: null, hasSpecialAccess: false, isAdmin: false });
    expect(state.setClaims).toHaveBeenCalledTimes(2);
    expect(state.setClaims).toHaveBeenLastCalledWith('uid-1', {
      role: null,
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 'boss@orono.k12.mn.us',
    });
  });

  it.each([
    [
      'an unverified email',
      { email_verified: false, firebase: { sign_in_provider: 'google.com' } },
    ],
    ['a password account', { email_verified: true, firebase: { sign_in_provider: 'password' } }],
    [
      'an anonymous account',
      { email_verified: false, firebase: { sign_in_provider: 'anonymous' } },
    ],
    ['no provider', { email_verified: true }],
  ])('refuses %s holding a staff email and sets no claims', async (_who, extra) => {
    state.staffData = { role: 'full-access', hasAdminAccess: true };
    const req = {
      auth: { uid: 'attacker', token: { email: 'unclaimed@orono.k12.mn.us', ...extra } },
    } as unknown as Partial<CallableRequest>;
    await expect(run(req)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(state.setClaims).not.toHaveBeenCalled();
    expect(state.updateStaff).not.toHaveBeenCalled();
  });

  // The account email can be changed (and verified through the emailed
  // link) independently of the linked Google identity, so a Google token's
  // verified email alone doesn't show Google asserted it.
  it.each([
    [
      'a Google identity for another address',
      [{ providerId: 'google.com', email: 'me@gmail.com' }],
    ],
    ['no Google identity at all', []],
  ])('refuses an account with %s holding a staff email', async (_who, providerData) => {
    state.staffData = { role: 'full-access', hasAdminAccess: true };
    const req = authedRequest('unclaimed@orono.k12.mn.us', 'attacker');
    state.user = { ...state.user, providerData };
    await expect(run(req)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(state.setClaims).not.toHaveBeenCalled();
    expect(state.updateStaff).not.toHaveBeenCalled();
  });

  it('refuses a token whose email the Auth account no longer holds', async () => {
    state.staffData = { role: 'full-access', hasAdminAccess: true };
    const req = authedRequest('unclaimed@orono.k12.mn.us', 'attacker');
    state.user = {
      ...state.user,
      email: 'me@orono.k12.mn.us',
      providerData: [{ providerId: 'google.com', email: 'me@orono.k12.mn.us' }],
    };
    await expect(run(req)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(state.setClaims).not.toHaveBeenCalled();
  });

  it('lower-cases the token email before the domain check', async () => {
    state.staffData = { role: 'teacher' };
    await expect(run(authedRequest('Mixed.Case@ORONO.K12.MN.US'))).resolves.toBeTruthy();
  });

  it('stamps lastSignInAt on the staff doc', async () => {
    state.staffData = { role: 'teacher' };
    await run(authedRequest('t@orono.k12.mn.us'));
    expect(state.updateStaff).toHaveBeenCalledWith({ lastSignInAt: SERVER_TIMESTAMP });
  });

  it('never stamps or audits a sign-in on a real person for a demo-edit session', async () => {
    state.staffData = { role: 'administrator', hasAdminAccess: true };
    const req = {
      auth: {
        uid: 'uid-1',
        token: {
          email_verified: true,
          firebase: { sign_in_provider: 'custom' },
          email: 'principal@orono.k12.mn.us',
          demoEditBy: 'viewer@orono.k12.mn.us',
        },
      },
    } as unknown as Partial<CallableRequest>;
    await run(req);
    expect(state.updateStaff).not.toHaveBeenCalled();
    expect(state.addAuditLog).not.toHaveBeenCalled();
  });

  it("never issues a real person's claims to a demo-edit session", async () => {
    state.staffData = { role: 'full-access', hasAdminAccess: true };
    const req = {
      auth: {
        uid: 'uid-1',
        token: {
          email_verified: true,
          firebase: { sign_in_provider: 'custom' },
          email: 'principal@orono.k12.mn.us',
          demoEditBy: 'viewer@orono.k12.mn.us',
        },
      },
    } as unknown as Partial<CallableRequest>;
    await expect(run(req)).resolves.toEqual({
      role: null,
      hasSpecialAccess: false,
      isAdmin: false,
    });
    expect(state.setClaims).toHaveBeenCalledWith('uid-1', {
      role: null,
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 'principal@orono.k12.mn.us',
    });
  });

  it('still stamps a demo person driven by a demo-edit session', async () => {
    state.staffData = { role: 'administrator', isDemo: true };
    const req = {
      auth: {
        uid: 'uid-1',
        token: {
          email_verified: true,
          firebase: { sign_in_provider: 'custom' },
          email: 'demo.admin@orono.k12.mn.us',
          demoEditBy: 'viewer@orono.k12.mn.us',
        },
      },
    } as unknown as Partial<CallableRequest>;
    await run(req);
    expect(state.updateStaff).toHaveBeenCalledWith({ lastSignInAt: SERVER_TIMESTAMP });
  });

  it('does not stamp lastSignInAt when no staff doc exists', async () => {
    state.staffData = undefined;
    await run(authedRequest('nobody@orono.k12.mn.us'));
    expect(state.updateStaff).not.toHaveBeenCalled();
  });

  it('still returns claims when the lastSignInAt stamp fails', async () => {
    state.staffData = { role: 'teacher' };
    state.updateStaff = vi.fn().mockRejectedValue(new Error('firestore unavailable'));
    const result = await run(authedRequest('t@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'teacher', hasSpecialAccess: false, isAdmin: false });
  });

  it('writes a sign_in audit log entry alongside the lastSignInAt stamp', async () => {
    state.staffData = { role: 'teacher' };
    await run(authedRequest('t@orono.k12.mn.us'));
    expect(state.addAuditLog).toHaveBeenCalledWith({
      timestamp: SERVER_TIMESTAMP,
      userEmail: 't@orono.k12.mn.us',
      action: 'sign_in',
      target: 'staff/t@orono.k12.mn.us',
      details: {},
    });
  });

  it('does not write a sign_in audit entry when no staff doc exists', async () => {
    state.staffData = undefined;
    await run(authedRequest('nobody@orono.k12.mn.us'));
    expect(state.addAuditLog).not.toHaveBeenCalled();
  });

  it('still returns claims when the sign_in audit write fails', async () => {
    state.staffData = { role: 'teacher' };
    state.addAuditLog = vi.fn().mockRejectedValue(new Error('firestore unavailable'));
    const result = await run(authedRequest('t@orono.k12.mn.us'));
    expect(result).toEqual({ role: 'teacher', hasSpecialAccess: false, isAdmin: false });
  });

  describe('lastSignInAt staleness gate (repeated-call abuse via refreshClaims)', () => {
    function timestamp(ms: number) {
      return { toMillis: () => ms };
    }

    it('skips the stamp and audit write when the existing stamp is fresh (<10min old)', async () => {
      state.staffData = { role: 'teacher', lastSignInAt: timestamp(Date.now() - 60_000) };
      await run(authedRequest('t@orono.k12.mn.us'));
      expect(state.updateStaff).not.toHaveBeenCalled();
      expect(state.addAuditLog).not.toHaveBeenCalled();
    });

    it('writes the stamp and audit entry when the existing stamp is stale (>=10min old)', async () => {
      state.staffData = { role: 'teacher', lastSignInAt: timestamp(Date.now() - 11 * 60_000) };
      await run(authedRequest('t@orono.k12.mn.us'));
      expect(state.updateStaff).toHaveBeenCalledWith({ lastSignInAt: SERVER_TIMESTAMP });
      expect(state.addAuditLog).toHaveBeenCalledTimes(1);
    });

    it('a second call inside the staleness window writes neither a stamp nor an audit entry', async () => {
      // First call: no existing stamp, so it writes one (simulating an actual sign-in).
      state.staffData = { role: 'teacher' };
      await run(authedRequest('t@orono.k12.mn.us'));
      expect(state.updateStaff).toHaveBeenCalledTimes(1);
      expect(state.addAuditLog).toHaveBeenCalledTimes(1);

      // Simulate the freshly-written stamp being present for the next call
      // (as it would be against real Firestore), then call again immediately
      // — e.g. a second "Refresh access" click.
      state.staffData = { role: 'teacher', lastSignInAt: timestamp(Date.now()) };
      await run(authedRequest('t@orono.k12.mn.us'));
      expect(state.updateStaff).toHaveBeenCalledTimes(1);
      expect(state.addAuditLog).toHaveBeenCalledTimes(1);
    });

    it('still stamps when the field exists but is explicitly null (never signed in before)', async () => {
      state.staffData = { role: 'teacher', lastSignInAt: null };
      await run(authedRequest('t@orono.k12.mn.us'));
      expect(state.updateStaff).toHaveBeenCalledWith({ lastSignInAt: SERVER_TIMESTAMP });
      expect(state.addAuditLog).toHaveBeenCalledTimes(1);
    });
  });
});
