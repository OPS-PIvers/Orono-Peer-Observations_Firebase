import {
  type RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { collection, doc, getDoc, getDocs, setDoc, updateDoc } from 'firebase/firestore';
import { claims, seedFullAccessStaff, seedClaimStaff, setupTestEnv, dbOf } from './harness.js';

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await setupTestEnv();
});
afterAll(async () => {
  await testEnv.cleanup();
});
beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedClaimStaff(testEnv);
  await seedFullAccessStaff(testEnv);
});

describe('default-deny + domain check', () => {
  it('blocks unauthenticated reads', async () => {
    const db = dbOf(testEnv.unauthenticatedContext());
    await assertFails(getDoc(doc(db, 'random/whatever')));
  });

  it('blocks signed-in users from outside the domain', async () => {
    const db = dbOf(testEnv.authenticatedContext('outsider', claims.outsider));
    await assertFails(getDoc(doc(db, 'staff/someone@gmail.com')));
  });
});

describe('/staff', () => {
  it('lets a staff member read their own staff doc', async () => {
    const email = 'paul.ivers@orono.k12.mn.us';
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(dbOf(ctx), 'staff', email), { name: 'Paul', role: 'Teacher' });
    });
    const db = dbOf(testEnv.authenticatedContext('paul', claims.teacher(email)));
    await assertSucceeds(getDoc(doc(db, 'staff', email)));
  });

  it('blocks a domain teacher from getting a colleague staff doc', async () => {
    // Staff docs carry evaluation-cycle status (year/summativeYear), the
    // admin flag, and email preferences — none of a colleague's business.
    // District emails are predictable, so a domain-wide `get` would be
    // enumerable in practice; the Staff Dashboard's Peer Evaluator card
    // reads the denormalized observerName on the observation doc instead.
    const me = 'a@orono.k12.mn.us';
    const other = 'b@orono.k12.mn.us';
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(dbOf(ctx), 'staff', other), { name: 'B' });
    });
    const db = dbOf(testEnv.authenticatedContext('a', claims.teacher(me)));
    await assertFails(getDoc(doc(db, 'staff', other)));
  });

  it('lets a Peer Evaluator list/read all staff', async () => {
    const me = 'pe@orono.k12.mn.us';
    const other = 'b@orono.k12.mn.us';
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(dbOf(ctx), 'staff', other), { name: 'B' });
    });
    const db = dbOf(testEnv.authenticatedContext('pe', claims.peerEval(me)));
    await assertSucceeds(getDoc(doc(db, 'staff', other)));
    await assertSucceeds(getDocs(collection(db, 'staff')));
  });

  it('blocks teachers from listing staff', async () => {
    const db = dbOf(testEnv.authenticatedContext('a', claims.teacher()));
    await assertFails(getDocs(collection(db, 'staff')));
  });

  it('lets admins create + update staff', async () => {
    const db = dbOf(testEnv.authenticatedContext('admin', claims.fullAccess()));
    await assertSucceeds(
      setDoc(doc(db, 'staff/new@orono.k12.mn.us'), {
        name: 'New',
        role: 'Teacher',
        year: 1,
        buildings: ['OMS'],
        summativeYear: false,
        isActive: true,
      }),
    );
    await assertSucceeds(updateDoc(doc(db, 'staff/new@orono.k12.mn.us'), { isActive: false }));
  });

  it('blocks PEs from writing staff', async () => {
    const db = dbOf(testEnv.authenticatedContext('pe', claims.peerEval()));
    await assertFails(
      setDoc(doc(db, 'staff/x@orono.k12.mn.us'), { name: 'X', role: 'Teacher', year: 1 }),
    );
  });
});
