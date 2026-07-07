// Firestore security-rules tests — run against the local emulator.
//
//   npm run test:rules
//
// Uses @firebase/rules-unit-testing against an in-memory emulator loaded with
// ./firestore.rules. Nothing here touches the real project. Each check asserts
// that an operation is allowed (assertSucceeds) or denied (assertFails) for a
// given identity; the process exits non-zero if any expectation is wrong.

import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from 'firebase/firestore';

const testEnv = await initializeTestEnvironment({
  projectId: 'proofing-rules-test',
  firestore: {
    rules: readFileSync('firestore.rules', 'utf8'),
    host: '127.0.0.1',
    port: 8080,
  },
});

// ── tiny test harness ──────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
async function check(name, expectation, promiseFactory) {
  try {
    await (expectation === 'allow'
      ? assertSucceeds(promiseFactory())
      : assertFails(promiseFactory()));
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}\n       ${err.message}`);
    failed++;
  }
}

// ── identities (their user docs are seeded below so isAdmin/isClient work) ──
const admin = testEnv.authenticatedContext('admin1', { email: 'admin@shop.com' }).firestore();
const designer = testEnv.authenticatedContext('designer1', { email: 'designer@shop.com' }).firestore();
const clientA = testEnv.authenticatedContext('clientA', { email: 'a@client.com' }).firestore();
const clientB = testEnv.authenticatedContext('clientB', { email: 'b@client.com' }).firestore();
const attacker = testEnv.authenticatedContext('attacker1', { email: 'evil@x.com' }).firestore();
const anon = testEnv.unauthenticatedContext().firestore();

// ── seed baseline data with rules disabled ─────────────────────────────────
await testEnv.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'users/admin1'), { uid: 'admin1', role: 'admin', email: 'admin@shop.com', isActive: true });
  await setDoc(doc(db, 'users/designer1'), { uid: 'designer1', role: 'designer', email: 'designer@shop.com', isActive: true, permissions: {} });
  await setDoc(doc(db, 'users/clientA'), { uid: 'clientA', role: 'client', email: 'a@client.com', isActive: true, permissions: {} });
  await setDoc(doc(db, 'users/clientB'), { uid: 'clientB', role: 'client', email: 'b@client.com', isActive: true, permissions: {} });
  // An invited placeholder owned by the attacker uid (for the 2-step escalation test)
  await setDoc(doc(db, 'users/attacker1'), { uid: 'attacker1', role: 'client', email: 'evil@x.com', status: 'invited' });
  // A proof owned by clientA
  await setDoc(doc(db, 'proofs/proofA'), {
    clientId: 'clientA', clientEmail: 'a@client.com', title: 'A job',
    status: 'pending', uploadedBy: 'designer1',
  });
});

console.log('\n── Privilege escalation (must be DENIED) ─────────────────────');

// The original vulnerability: self-mint an admin profile.
await check('signed-in user cannot self-create role:admin', 'deny', () =>
  setDoc(doc(attacker, 'users/attacker1'), { uid: 'attacker1', role: 'admin' }));

await check('signed-in user cannot self-create role:designer', 'deny', () =>
  setDoc(doc(attacker, 'users/attacker1'), { uid: 'attacker1', role: 'designer' }));

// Two-step escalation around the create fix, via invited→active.
await check('cannot escalate role while activating invited doc', 'deny', () =>
  updateDoc(doc(attacker, 'users/attacker1'), { status: 'active', role: 'admin' }));

// Two-step escalation via invited→processed.
await check('cannot escalate role while marking invited doc processed', 'deny', () =>
  updateDoc(doc(attacker, 'users/attacker1'), { status: 'processed', role: 'admin' }));

// Active user cannot change their own role.
await check('active client cannot change own role to admin', 'deny', () =>
  updateDoc(doc(clientA, 'users/clientA'), { role: 'admin' }));

await check('anonymous cannot create a user doc', 'deny', () =>
  setDoc(doc(anon, 'users/whoever'), { uid: 'whoever', role: 'client' }));

console.log('\n── Legitimate flows (must be ALLOWED) ───────────────────────');

await check('user can self-create a client profile', 'allow', () =>
  setDoc(doc(attacker, 'users/attacker1'), { uid: 'attacker1', role: 'client', status: 'active' }));

await check('invited client can activate without changing role', 'allow', async () => {
  // reset the doc back to invited for this check
  await testEnv.withSecurityRulesDisabled(async (ctx) =>
    setDoc(doc(ctx.firestore(), 'users/attacker1'), { uid: 'attacker1', role: 'client', email: 'evil@x.com', status: 'invited' }));
  return updateDoc(doc(attacker, 'users/attacker1'), { status: 'active' });
});

await check('client can update own profile (non-privileged fields)', 'allow', () =>
  updateDoc(doc(clientA, 'users/clientA'), { displayName: 'Client A' }));

console.log('\n── Proof access / data segregation ──────────────────────────');

await check('client A can read own proof', 'allow', () =>
  getDoc(doc(clientA, 'proofs/proofA')));

await check('client B cannot read client A proof', 'deny', () =>
  getDoc(doc(clientB, 'proofs/proofA')));

await check('designer can create a proof (uploadedBy self)', 'allow', () =>
  setDoc(doc(designer, 'proofs/proofNew'), { clientId: 'clientA', title: 'New', status: 'pending', uploadedBy: 'designer1' }));

await check('client cannot create a proof', 'deny', () =>
  setDoc(doc(clientA, 'proofs/proofEvil'), { clientId: 'clientA', title: 'x', status: 'pending', uploadedBy: 'clientA' }));

await check('client A can approve/comment on own proof', 'allow', () =>
  updateDoc(doc(clientA, 'proofs/proofA'), { status: 'approved', comments: 'looks good' }));

await check('client B cannot modify client A proof', 'deny', () =>
  updateDoc(doc(clientB, 'proofs/proofA'), { status: 'approved' }));

await check('admin can delete a proof', 'allow', () =>
  deleteDoc(doc(admin, 'proofs/proofA')));

await check('client cannot delete a proof', 'deny', () =>
  deleteDoc(doc(clientB, 'proofs/proofNew')));

// ── report ──────────────────────────────────────────────────────────────────
await testEnv.cleanup();
console.log(`\n${failed === 0 ? '✅' : '❌'} rules tests: ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
