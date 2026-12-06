import {
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { Firestore, doc, setDoc } from 'firebase/firestore';
import type { FirebaseStorage } from 'firebase/storage';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Shared rules-test harness — every rules test file uses these helpers so
 * the same Firestore emulator instance, projectId, and rules path are used
 * across the suite.
 */

/**
 * @firebase/rules-unit-testing hands back compat (v8-style) Firestore and
 * Storage objects. The modular functions (`doc`, `ref`, ...) accept those only
 * because they unwrap `_delegate` at runtime (getModularInstance), which the
 * types don't say. These helpers do that same unwrap up front, so every test
 * works with a real modular instance and the types match what runs.
 */
function delegateOf(compat: object): unknown {
  return Reflect.get(compat, '_delegate');
}

/** The modular Firestore behind a test context. */
export function dbOf(ctx: RulesTestContext): Firestore {
  const db = delegateOf(ctx.firestore());
  if (!(db instanceof Firestore)) {
    throw new Error('rules-unit-testing returned a Firestore without a modular _delegate');
  }
  return db;
}

function isModularStorage(value: unknown): value is FirebaseStorage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'app' in value &&
    'maxUploadRetryTime' in value &&
    'maxOperationRetryTime' in value
  );
}

/** The modular Storage behind a test context. */
export function storageOf(ctx: RulesTestContext): FirebaseStorage {
  const storage = delegateOf(ctx.storage());
  if (!isModularStorage(storage)) {
    throw new Error('rules-unit-testing returned a Storage without a modular _delegate');
  }
  return storage;
}

export const PROJECT_ID = 'peer-evaluator-rubric-rules-test';

export async function setupTestEnv(): Promise<RulesTestEnvironment> {
  return initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(resolve(__dirname, '../../firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
    storage: {
      rules: readFileSync(resolve(__dirname, '../../storage.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 9199,
    },
  });
}

/** Seeds the live staff doc behind `claims.fullAccess()`. Console access is
 *  checked against that doc, not the token, so a Full Access caller with no
 *  doc is refused (as a revoked one with a stale token must be). */
export async function seedFullAccessStaff(
  testEnv: RulesTestEnvironment,
  email = 'fullaccess@orono.k12.mn.us',
): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(dbOf(ctx), 'staff', email), { email, role: 'full-access' });
  });
}

/** Seeds active staff docs behind the default `claims.*` callers. The rules
 *  honour role claims only for an email that has a staff doc
 *  (hasTrustedClaims), so a privileged caller with no roster entry is
 *  refused. Call it before a test's own seeding, which may overwrite these. */
export async function seedClaimStaff(testEnv: RulesTestEnvironment): Promise<void> {
  const docs: Record<string, string> = {
    'pe@orono.k12.mn.us': 'peer-evaluator',
    'pe2@orono.k12.mn.us': 'peer-evaluator',
    'admin@orono.k12.mn.us': 'administrator',
    'fullaccess@orono.k12.mn.us': 'full-access',
  };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    for (const [email, role] of Object.entries(docs)) {
      await setDoc(doc(dbOf(ctx), 'staff', email), { email, role });
    }
  });
}

/** Common token-claim shapes used in tests.
 *
 *  `email_verified: true` is set so `request.auth.token.email` is readable
 *  in the Firestore rules — the emulator otherwise treats the email as
 *  unverified and surfaces it as an empty string. `claimsEmail` is what
 *  syncMyClaims binds the role claims to; the rules ignore them without it.
 */
const verified = { email_verified: true } as const;

export const claims = {
  outsider: { email: 'someone@gmail.com', ...verified },
  /** A district address on a token whose email isn't verified (e.g. an
   *  account that set an unclaimed roster address as its email). Carries
   *  Full Access claims to prove the rules ignore them. */
  unverifiedDistrict: (email = 'fullaccess@orono.k12.mn.us') => ({
    email,
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    email_verified: false,
    firebase: { sign_in_provider: 'google.com', identities: {} },
  }),
  /** A verified district address from a provider the app doesn't use
   *  (Email/Password), so not asserted by the district's Google identity. */
  passwordDistrict: (email = 'fullaccess@orono.k12.mn.us') => ({
    email,
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
    firebase: { sign_in_provider: 'password', identities: {} },
  }),
  /** A server-minted custom token (View As + Edit) for an Auth user whose
   *  email was never verified. */
  unverifiedCustom: (email = 'fullaccess@orono.k12.mn.us') => ({
    email,
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    email_verified: false,
    firebase: { sign_in_provider: 'custom', identities: {} },
  }),
  /** An anonymous sign-in that somehow carries a district address. */
  anonymousDistrict: (email = 'fullaccess@orono.k12.mn.us') => ({
    email,
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
    firebase: { sign_in_provider: 'anonymous', identities: {} },
  }),
  /** A View As + Edit custom token for a verified demo account. */
  customTeacher: (email = 'teacher@orono.k12.mn.us') => ({
    email,
    role: 'teacher',
    hasSpecialAccess: false,
    isAdmin: false,
    ...verified,
    demoEditBy: 'viewer@orono.k12.mn.us',
    firebase: { sign_in_provider: 'custom', identities: {} },
  }),
  /** A real Google sign-in for a teacher: syncMyClaims checked that the
   *  account's Google identity asserts its email and bound it (claimsEmail). */
  googleTeacher: (email = 'teacher@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'teacher',
    hasSpecialAccess: false,
    isAdmin: false,
    ...verified,
    firebase: { sign_in_provider: 'google.com', identities: {} },
  }),
  /** A Google sign-in whose account email was changed (and verified via the
   *  emailed link) to a roster address its Google identity never asserted,
   *  so the server never bound it: no claimsEmail, or the old address's.
   *  Carries Full Access claims to prove the rules ignore them. */
  googleUnasserted: (email = 'fullaccess@orono.k12.mn.us', claimsEmail?: string) => ({
    email,
    ...(claimsEmail === undefined ? {} : { claimsEmail }),
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
    firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['1234'] } },
  }),
  teacher: (email = 'teacher@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'teacher',
    hasSpecialAccess: false,
    isAdmin: false,
    ...verified,
  }),
  peerEval: (email = 'pe@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'peer-evaluator',
    hasSpecialAccess: true,
    isAdmin: false,
    ...verified,
  }),
  /** A Peer Evaluator who was also granted Admin Console access. */
  peerEvalConsole: (email = 'pe-console@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'peer-evaluator',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
  }),
  admin: (email = 'admin@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'administrator',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
  }),
  fullAccess: (email = 'fullaccess@orono.k12.mn.us') => ({
    email,
    claimsEmail: email,
    role: 'full-access',
    hasSpecialAccess: true,
    isAdmin: true,
    ...verified,
  }),
} as const;
