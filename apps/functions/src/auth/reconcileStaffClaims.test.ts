import { describe, expect, it, vi, beforeEach } from 'vitest';

process.env['FIREBASE_CONFIG'] = JSON.stringify({ projectId: 'test' });
process.env['GCLOUD_PROJECT'] = 'test';

const state = vi.hoisted(() => ({
  staff: new Map<string, Record<string, unknown>>(),
  users: [] as {
    uid: string;
    email?: string;
    customClaims?: Record<string, unknown>;
    emailVerified?: boolean;
    providerData?: { providerId: string; email?: string }[];
  }[],
  setClaims: undefined as ReturnType<typeof vi.fn> | undefined,
}));

vi.mock('firebase-admin/app', () => ({
  getApps: () => [{}],
  initializeApp: vi.fn(),
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    // Users default to a verified Google sign-in whose Google identity
    // asserts the account's email, like real staff accounts.
    listUsers: () =>
      Promise.resolve({
        users: state.users.map((u) => ({
          emailVerified: true,
          providerData: [{ providerId: 'google.com', email: u.email }],
          ...u,
        })),
        pageToken: undefined,
      }),
    setCustomUserClaims: state.setClaims,
  }),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: () => ({
      get: () =>
        Promise.resolve({
          docs: [...state.staff.entries()].map(([id, data]) => ({ id, data: () => data })),
        }),
    }),
    doc: (path: string) => ({
      get: () => {
        const data = state.staff.get(path.replace(/^staff\//, ''));
        return Promise.resolve({ exists: data !== undefined, data: () => data });
      },
    }),
  }),
}));

const { reconcileAllStaffClaims } = await import('./reconcileStaffClaims.js');

const NONE = { role: null, hasSpecialAccess: false, isAdmin: false };

beforeEach(() => {
  state.staff = new Map();
  state.users = [];
  state.setClaims = vi.fn().mockResolvedValue(undefined);
});

describe('reconcileAllStaffClaims', () => {
  it.each([
    ['an unverified email', { emailVerified: false }],
    ['a password account', { providerData: [{ providerId: 'password' }] }],
    // Email changed (and verified) after signing in with another Google identity.
    [
      'a Google identity for another address',
      { providerData: [{ providerId: 'google.com', email: 'me@gmail.com' }] },
    ],
    ['an account with no Google identity', { providerData: [] }],
  ])('gives no claims to %s holding a staff address', async (_who, extra) => {
    state.staff.set('boss@orono.k12.mn.us', { role: 'full-access', isActive: true });
    state.users = [
      {
        uid: 'attacker',
        email: 'boss@orono.k12.mn.us',
        customClaims: { role: 'full-access', hasSpecialAccess: true, isAdmin: true },
        ...extra,
      },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('attacker', NONE);
  });

  it("clears a binding issued to an account whose Google identity isn't its email", async () => {
    state.staff.set('t@orono.k12.mn.us', { role: 'teacher', isActive: true });
    state.users = [
      {
        uid: 'attacker',
        email: 't@orono.k12.mn.us',
        customClaims: { ...NONE, role: 'teacher', claimsEmail: 't@orono.k12.mn.us' },
        providerData: [{ providerId: 'google.com', email: 'me@gmail.com' }],
      },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('attacker', NONE);
  });

  it('leaves an untrusted account with no claims alone', async () => {
    state.staff.set('boss@orono.k12.mn.us', { role: 'full-access', isActive: true });
    state.users = [{ uid: 'attacker', email: 'boss@orono.k12.mn.us', emailVerified: false }];
    await reconcileAllStaffClaims();
    expect(state.setClaims).not.toHaveBeenCalled();
  });

  it('strips stale full-access claims from a demoted user', async () => {
    state.staff.set('ann@orono.k12.mn.us', { role: 'teacher', isActive: true });
    state.users = [
      {
        uid: 'u1',
        email: 'ann@orono.k12.mn.us',
        customClaims: { role: 'full-access', hasSpecialAccess: true, isAdmin: true },
      },
    ];
    const result = await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', {
      role: 'teacher',
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 'ann@orono.k12.mn.us',
    });
    expect(result).toEqual({ checked: 1, fixed: 1, failed: 0 });
  });

  it('strips claims when the staff doc was deleted', async () => {
    state.users = [
      {
        uid: 'u1',
        email: 'Gone@orono.k12.mn.us',
        customClaims: { role: 'peer-evaluator', hasSpecialAccess: true, isAdmin: false },
      },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', {
      ...NONE,
      claimsEmail: 'gone@orono.k12.mn.us',
    });
  });

  it('strips claims from an archived user', async () => {
    state.staff.set('pe@orono.k12.mn.us', { role: 'peer-evaluator', isActive: false });
    state.users = [
      {
        uid: 'u1',
        email: 'pe@orono.k12.mn.us',
        customClaims: { role: 'peer-evaluator', hasSpecialAccess: true, isAdmin: false },
      },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', {
      ...NONE,
      claimsEmail: 'pe@orono.k12.mn.us',
    });
  });

  it('strips claims from an off-domain account', async () => {
    state.users = [
      { uid: 'u1', email: 'x@gmail.com', customClaims: { role: 'full-access', isAdmin: true } },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', NONE);
  });

  it('leaves matching, bound users untouched', async () => {
    state.staff.set('t@orono.k12.mn.us', { role: 'teacher', isActive: true });
    state.users = [
      {
        uid: 'u1',
        email: 't@orono.k12.mn.us',
        customClaims: {
          role: 'teacher',
          hasSpecialAccess: false,
          isAdmin: false,
          claimsEmail: 't@orono.k12.mn.us',
        },
      },
      {
        uid: 'u2',
        email: 'nobody@orono.k12.mn.us',
        customClaims: { ...NONE, claimsEmail: 'nobody@orono.k12.mn.us' },
      },
    ];
    const result = await reconcileAllStaffClaims();
    expect(state.setClaims).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 2, fixed: 0, failed: 0 });
  });

  // A Google sign-in's email only counts with the binding, so a trusted
  // account's claims are bound even when they grant nothing special.
  it('binds matching or absent claims that lack claimsEmail', async () => {
    state.staff.set('t@orono.k12.mn.us', { role: 'teacher', isActive: true });
    state.users = [
      {
        uid: 'u1',
        email: 't@orono.k12.mn.us',
        customClaims: { role: 'teacher', hasSpecialAccess: false, isAdmin: false },
      },
      { uid: 'u2', email: 'nobody@orono.k12.mn.us' },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', {
      role: 'teacher',
      hasSpecialAccess: false,
      isAdmin: false,
      claimsEmail: 't@orono.k12.mn.us',
    });
    expect(state.setClaims).toHaveBeenCalledWith('u2', {
      ...NONE,
      claimsEmail: 'nobody@orono.k12.mn.us',
    });
  });

  it('binds matching privileged claims that lack claimsEmail', async () => {
    state.staff.set('pe@orono.k12.mn.us', { role: 'peer-evaluator', isActive: true });
    const claims = { role: 'peer-evaluator', hasSpecialAccess: true, isAdmin: false };
    state.users = [{ uid: 'u1', email: 'pe@orono.k12.mn.us', customClaims: claims }];
    await reconcileAllStaffClaims();
    expect(state.setClaims).toHaveBeenCalledWith('u1', {
      ...claims,
      claimsEmail: 'pe@orono.k12.mn.us',
    });
  });

  it('settles on a malformed doc instead of rewriting it every run', async () => {
    state.staff.set('m@orono.k12.mn.us', { role: 'teacher', hasAdminAccess: 'true' });
    state.users = [
      {
        uid: 'u1',
        email: 'm@orono.k12.mn.us',
        customClaims: {
          role: 'teacher',
          hasSpecialAccess: false,
          isAdmin: false,
          claimsEmail: 'm@orono.k12.mn.us',
        },
      },
    ];
    await reconcileAllStaffClaims();
    expect(state.setClaims).not.toHaveBeenCalled();
  });

  it('keeps going when one user fails', async () => {
    state.setClaims = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    state.users = [
      { uid: 'u1', email: 'a@orono.k12.mn.us', customClaims: { role: 'full-access' } },
      { uid: 'u2', email: 'b@orono.k12.mn.us', customClaims: { role: 'full-access' } },
    ];
    const result = await reconcileAllStaffClaims();
    expect(result).toEqual({ checked: 2, fixed: 1, failed: 1 });
    expect(state.setClaims).toHaveBeenLastCalledWith('u2', {
      ...NONE,
      claimsEmail: 'b@orono.k12.mn.us',
    });
  });
});
