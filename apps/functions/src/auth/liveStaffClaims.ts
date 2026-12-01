import { getAuth, type UserRecord } from 'firebase-admin/auth';
import { getFirestore, type DocumentSnapshot } from 'firebase-admin/firestore';
import { CLAIMS_EMAIL_CLAIM, COLLECTIONS } from '@ops/shared';
import { boundClaims, claimsForStaff, type StaffClaims } from './staffClaims.js';

/** How many read → set → re-read rounds before giving up (the caller retries). */
const MAX_ATTEMPTS = 5;

/**
 * Whether an Auth user is really the owner of its email: verified, and its
 * linked Google identity asserts that same address. getUserByEmail/listUsers
 * return any account holding the address, and a signed-in user can change
 * (and verify) the account email independently of its Google identity, so
 * claims — and the CLAIMS_EMAIL_CLAIM binding hasTrustedEmail relies on —
 * must never be pushed onto an account whose Google identity is someone
 * else's. An account with no Google identity doesn't count either: unlinking
 * the provider leaves an existing Google session signed in.
 */
export function isTrustedAuthUser(
  user: Pick<UserRecord, 'email' | 'emailVerified' | 'providerData'>,
): boolean {
  const email = user.email?.toLowerCase();
  return (
    user.emailVerified &&
    !!email &&
    user.providerData.some(
      // Typed as a string, but absent when the provider shares no email.
      (p) =>
        p.providerId === 'google.com' && (p.email as string | undefined)?.toLowerCase() === email,
    )
  );
}

export function sameClaims(a: StaffClaims, b: StaffClaims): boolean {
  return a.role === b.role && a.hasSpecialAccess === b.hasSpecialAccess && a.isAdmin === b.isAdmin;
}

/** An auth user's stored custom claims, normalized to the triple rules read,
 *  plus the email they were bound to (CLAIMS_EMAIL_CLAIM), if any. */
export function storedClaims(
  customClaims: Record<string, unknown> | undefined,
): StaffClaims & { claimsEmail: string | null } {
  const c = customClaims ?? {};
  return {
    role: typeof c['role'] === 'string' ? c['role'] : null,
    hasSpecialAccess: c['hasSpecialAccess'] === true,
    isAdmin: c['isAdmin'] === true,
    claimsEmail: typeof c[CLAIMS_EMAIL_CLAIM] === 'string' ? c[CLAIMS_EMAIL_CLAIM] : null,
  };
}

/**
 * Sets `uid`'s custom claims from the LIVE /staff/{email} doc, never from a
 * caller-supplied snapshot, and only returns once a read taken after the
 * write still yields the same claims.
 *
 * Why the re-read: Firestore triggers are delivered unordered and at least
 * once, and syncMyClaims can run at any moment. Two writers that each read
 * the doc and then set claims can interleave so the one holding the OLDER
 * read sets last, restoring revoked access. With the check, whichever
 * writer sets last also reads after every earlier writer's read; if the
 * doc's claims changed since its own read it loops and sets them again, so
 * the final claims always match the live doc.
 *
 * Claims (not updateTime) are compared so unrelated writes to the doc
 * (lastSignInAt, email preferences) can't force extra rounds.
 *
 * `current` is the user's stored claims, fetched BEFORE this call. When the
 * live doc already yields them and they are already bound to `email`
 * (hasTrustedEmail needs the binding for every Google sign-in, not only
 * privileged ones), nothing is written: every writer re-checks after its own write, so stored
 * claims read before our doc read that match it are already correct. Saves
 * an Auth write per no-op staff write.
 *
 * The claims are written bound to `email` (CLAIMS_EMAIL_CLAIM), so they stop
 * counting if the account's email later changes. With `demoOnly` (a View As
 * + Edit session), a non-demo staff doc yields no claims: that session only
 * drives demo staff, so it never mints a real person's access.
 */
export async function setClaimsFromLiveStaff(
  email: string,
  uid: string,
  current?: StaffClaims & { claimsEmail?: string | null },
  opts: { demoOnly?: boolean } = {},
): Promise<{ claims: StaffClaims; snap: DocumentSnapshot }> {
  const ref = getFirestore().doc(`${COLLECTIONS.staff}/${email}`);
  const derive = (s: DocumentSnapshot): StaffClaims => {
    const data = s.exists ? s.data() : null;
    return claimsForStaff(opts.demoOnly && data?.['isDemo'] !== true ? null : data);
  };
  let snap = await ref.get();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const claims = derive(snap);
    if (attempt === 0 && current && sameClaims(current, claims) && current.claimsEmail === email) {
      return { claims, snap };
    }
    await getAuth().setCustomUserClaims(uid, boundClaims(claims, email));
    const check = await ref.get();
    if (sameClaims(claims, derive(check))) {
      return { claims, snap: check };
    }
    snap = check;
  }
  throw new Error(`setClaimsFromLiveStaff: staff doc for ${email} kept changing`);
}
