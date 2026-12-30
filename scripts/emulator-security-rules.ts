/**
 * Rules-enforced Auth + Firestore + Storage emulator checks.
 *
 * Admin SDK is used only to seed data and to show that it bypasses rules.
 * Every allow/deny assertion uses the client SDK, which the emulators evaluate
 * against firestore.rules and storage.rules.
 *
 * Does not load .env.local. Invoke only through scripts/emulator-security-rules.ps1
 * or `firebase emulators:exec --project demo-writtenboard`.
 */
import { assertSecurityRulesEmulator } from './emulator-security-rules-guard'

const OWNER = 'ownerUid'
const OTHER = 'otherUid'
const MOD = 'modUid'
const ADMIN = 'adminUid'
const PASSWORD = 'emulator-pass-1'
const OWN_SUB = '11111111-1111-4111-8111-111111111111'
const OTHER_SUB = '22222222-2222-4222-8222-222222222222'
const APPROVED_SUB = '33333333-3333-4333-8333-333333333333'
const REJECTED_SUB = '44444444-4444-4444-8444-444444444444'
const SEEDED_OBJECT = `pending-uploads/${OWNER}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`

type Client = {
  app: import('firebase/app').FirebaseApp
  auth: import('firebase/auth').Auth
  db: import('firebase/firestore').Firestore
  storage: import('firebase/storage').FirebaseStorage
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error && 'code' in error) return String((error as { code?: string }).code || '')
  return ''
}

async function expectDeny(op: Promise<unknown>, label: string) {
  try {
    await op
  } catch (error) {
    const code = codeOf(error)
    if (/permission-denied|unauthenticated|unauthorized/.test(code)) return
    throw new Error(`${label} failed with ${code || (error instanceof Error ? error.message : String(error))}`)
  }
  throw new Error(`${label} was allowed`)
}

async function main() {
  const isolation = assertSecurityRulesEmulator(process.env)
  const { initializeApp: initAdmin, deleteApp: deleteAdmin } = await import('firebase-admin/app')
  const { getAuth: adminAuthFactory } = await import('firebase-admin/auth')
  const { getFirestore: adminDbFactory, Timestamp } = await import('firebase-admin/firestore')
  const { getStorage: adminStorageFactory } = await import('firebase-admin/storage')
  const { initializeApp, deleteApp } = await import('firebase/app')
  const {
    initializeAuth,
    inMemoryPersistence,
    connectAuthEmulator,
    signInWithEmailAndPassword,
    signInAnonymously,
  } = await import('firebase/auth')
  const {
    getFirestore,
    connectFirestoreEmulator,
    doc,
    getDoc,
    setDoc,
    deleteDoc,
    collection,
    query,
    where,
    orderBy,
    getDocs,
    Timestamp: ClientTimestamp,
  } = await import('firebase/firestore')
  const { getStorage, connectStorageEmulator, ref, uploadBytes, getBytes } = await import('firebase/storage')

  const adminApp = initAdmin({
    projectId: isolation.projectId,
    storageBucket: isolation.bucket,
  }, 'security-rules-admin')
  const adminAuth = adminAuthFactory(adminApp)
  const adminDb = adminDbFactory(adminApp)
  const bucket = adminStorageFactory(adminApp).bucket(isolation.bucket)
  const clients: Client[] = []
  const passed: string[] = []
  const failed: string[] = []

  function rulesClient(name: string): Client {
    const app = initializeApp({
      apiKey: 'demo-key',
      authDomain: 'demo-writtenboard.firebaseapp.com',
      projectId: isolation.projectId,
      storageBucket: isolation.bucket,
      appId: '1:0:web:demo',
    }, name)
    const auth = initializeAuth(app, { persistence: inMemoryPersistence })
    connectAuthEmulator(auth, `http://${isolation.authHost}`, { disableWarnings: true })
    const db = getFirestore(app)
    const [firestoreHost, firestorePort] = isolation.firestoreHost.split(':')
    connectFirestoreEmulator(db, firestoreHost, Number(firestorePort))
    const storage = getStorage(app)
    const [storageHost, storagePort] = isolation.storageHost.split(':')
    connectStorageEmulator(storage, storageHost, Number(storagePort))
    const client = { app, auth, db, storage }
    clients.push(client)
    return client
  }

  async function check(name: string, fn: () => Promise<void>) {
    try {
      await fn()
      passed.push(name)
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  try {
    await adminAuth.createUser({ uid: OWNER, email: 'owner@demo-writtenboard.test', password: PASSWORD, emailVerified: true })
    await adminAuth.createUser({ uid: OTHER, email: 'other@demo-writtenboard.test', password: PASSWORD, emailVerified: true })
    await adminAuth.createUser({ uid: MOD, email: 'mod@demo-writtenboard.test', password: PASSWORD, emailVerified: true })
    await adminAuth.createUser({ uid: ADMIN, email: 'admin@demo-writtenboard.test', password: PASSWORD, emailVerified: true })
    await adminAuth.setCustomUserClaims(MOD, { moderator: true })
    await adminAuth.setCustomUserClaims(ADMIN, { admin: true })

    const now = Timestamp.fromMillis(Date.now())
    await adminDb.collection('profiles').doc(OWNER).set({ displayName: 'OwnerName', email: 'owner@demo-writtenboard.test' })
    await adminDb.collection('profiles').doc(OTHER).set({ displayName: 'OtherName', email: 'other@demo-writtenboard.test' })
    await adminDb.collection('submissions').doc(OWN_SUB).set({
      userId: OWNER, status: 'pending_moderation', contentText: 'owner secret', createdAt: now, updatedAt: now,
    })
    await adminDb.collection('submissions').doc(OTHER_SUB).set({
      userId: OTHER, status: 'pending_moderation', contentText: 'other secret', createdAt: now, updatedAt: now,
    })
    await adminDb.collection('submissions').doc(APPROVED_SUB).set({
      userId: OWNER, status: 'approved', contentText: 'aired', createdAt: now, updatedAt: now,
    })
    await adminDb.collection('submissions').doc(REJECTED_SUB).set({
      userId: OWNER, status: 'rejected', contentText: 'old', createdAt: now, updatedAt: Timestamp.fromMillis(Date.now() - 40 * 24 * 60 * 60 * 1000),
    })
    await adminDb.collection('reports').doc('report-1').set({
      reporterUid: OTHER, submissionId: OWN_SUB, status: 'open', createdAt: now,
    })
    await adminDb.collection('audit_logs').doc('audit-1').set({ action: 'seed', createdAt: now })
    await adminDb.collection('broadcast_queue').doc('queue-1').set({
      status: 'queued', userId: OWNER, submissionId: APPROVED_SUB, createdAt: now,
    })
    await adminDb.collection('rate_limits').doc(OWNER).set({ count: 1 })
    await adminDb.collection('nicknames').doc('ownername').set({ uid: OWNER })
    await adminDb.collection('system').doc('settings').set({ ugcPaused: false })
    await bucket.file(SEEDED_OBJECT).save(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { contentType: 'image/jpeg' })

    const owner = rulesClient('owner')
    const other = rulesClient('other')
    const moderator = rulesClient('moderator')
    const adminUser = rulesClient('admin-user')
    const anonymous = rulesClient('anonymous')
    const signedOut = rulesClient('signed-out')
    await signInWithEmailAndPassword(owner.auth, 'owner@demo-writtenboard.test', PASSWORD)
    await signInWithEmailAndPassword(other.auth, 'other@demo-writtenboard.test', PASSWORD)
    await signInWithEmailAndPassword(moderator.auth, 'mod@demo-writtenboard.test', PASSWORD)
    await signInWithEmailAndPassword(adminUser.auth, 'admin@demo-writtenboard.test', PASSWORD)
    await signInAnonymously(anonymous.auth)

    const modToken = await moderator.auth.currentUser!.getIdToken()
    const modClaims = JSON.parse(Buffer.from(modToken.split('.')[1] || '', 'base64url').toString()) as { moderator?: boolean }
    if (modClaims.moderator !== true) throw new Error('Auth emulator did not put the moderator claim on the client ID token')

    await check('owner reads own profile and submission', async () => {
      const profile = await getDoc(doc(owner.db, 'profiles', OWNER))
      if (profile.data()?.displayName !== 'OwnerName') throw new Error('owner profile was not readable')
      const submission = await getDoc(doc(owner.db, 'submissions', OWN_SUB))
      if (submission.data()?.contentText !== 'owner secret') throw new Error('owner submission was not readable')
    })

    await check('owner lists only their submissions', async () => {
      const snap = await getDocs(query(
        collection(owner.db, 'submissions'),
        where('userId', '==', OWNER),
        orderBy('createdAt', 'desc'),
      ))
      const ids = snap.docs.map((item) => item.id)
      if (!ids.includes(OWN_SUB)) throw new Error(`owner query missed their submission: ${ids.join(',')}`)
    })

    await check('unauthenticated client is denied reads and writes', async () => {
      await expectDeny(getDoc(doc(signedOut.db, 'profiles', OWNER)), 'signed-out profile read')
      await expectDeny(getDoc(doc(signedOut.db, 'submissions', OWN_SUB)), 'signed-out submission read')
      await expectDeny(setDoc(doc(signedOut.db, 'submissions', 'forged'), { userId: OWNER, status: 'approved' }), 'signed-out write')
    })

    await check('anonymous client cannot read or write another user', async () => {
      await expectDeny(getDoc(doc(anonymous.db, 'profiles', OWNER)), 'anonymous profile read')
      await expectDeny(getDoc(doc(anonymous.db, 'submissions', OWN_SUB)), 'anonymous submission read')
      const anonUid = anonymous.auth.currentUser?.uid
      if (!anonUid) throw new Error('anonymous sign-in did not return a uid')
      await expectDeny(setDoc(doc(anonymous.db, 'profiles', anonUid), { displayName: 'anon' }), 'anonymous profile write')
    })

    await check('unrelated user cannot read or forge the owner', async () => {
      await expectDeny(getDoc(doc(other.db, 'profiles', OWNER)), 'unrelated profile read')
      await expectDeny(getDoc(doc(other.db, 'submissions', OWN_SUB)), 'unrelated submission read')
      await expectDeny(getDocs(query(collection(other.db, 'submissions'), where('userId', '==', OWNER))), 'unrelated owner query')
      await expectDeny(setDoc(doc(other.db, 'submissions', OWN_SUB), { status: 'approved' }), 'unrelated submission write')
      const own = await getDocs(query(collection(other.db, 'submissions'), where('userId', '==', OTHER), orderBy('createdAt', 'desc')))
      if (!own.docs.some((item) => item.id === OTHER_SUB)) throw new Error('unrelated user could not read their own submission')
    })

    await check('owner cannot write or read staff collections', async () => {
      await expectDeny(setDoc(doc(owner.db, 'submissions', OWN_SUB), { status: 'approved' }), 'owner submission update')
      await expectDeny(deleteDoc(doc(owner.db, 'submissions', OWN_SUB)), 'owner submission delete')
      await expectDeny(setDoc(doc(owner.db, 'profiles', OWNER), { role: 'admin' }), 'owner profile role write')
      for (const [collectionName, id] of [
        ['reports', 'report-1'],
        ['audit_logs', 'audit-1'],
        ['broadcast_queue', 'queue-1'],
        ['rate_limits', OWNER],
        ['nicknames', 'ownername'],
        ['system', 'settings'],
        ['private_notes', 'x'],
      ] as const) {
        await expectDeny(getDoc(doc(owner.db, collectionName, id)), `owner read ${collectionName}`)
        await expectDeny(setDoc(doc(owner.db, collectionName, id), { forged: true }), `owner write ${collectionName}`)
      }
    })

    await check('moderator and admin can read review data and cannot write it', async () => {
      for (const client of [moderator, adminUser]) {
        const submission = await getDoc(doc(client.db, 'submissions', OWN_SUB))
        if (submission.data()?.contentText !== 'owner secret') throw new Error('staff submission read failed')
        if (!(await getDoc(doc(client.db, 'reports', 'report-1'))).exists()) throw new Error('staff report read failed')
        if (!(await getDoc(doc(client.db, 'audit_logs', 'audit-1'))).exists()) throw new Error('staff audit read failed')
        if (!(await getDoc(doc(client.db, 'broadcast_queue', 'queue-1'))).exists()) throw new Error('staff queue read failed')
        await expectDeny(setDoc(doc(client.db, 'reports', 'report-1'), { status: 'dismissed' }), 'staff report write')
        await expectDeny(setDoc(doc(client.db, 'submissions', OWN_SUB), { status: 'approved' }), 'staff submission write')
        await expectDeny(getDoc(doc(client.db, 'system', 'settings')), 'staff system read')
      }
    })

    await check('moderator queries covered by firestore.indexes.json succeed', async () => {
      const pending = await getDocs(query(
        collection(moderator.db, 'submissions'),
        where('status', '==', 'pending_moderation'),
        orderBy('createdAt', 'asc'),
      ))
      if (pending.empty) throw new Error('pending moderation query returned nothing')
      const revocable = await getDocs(query(
        collection(moderator.db, 'submissions'),
        where('status', 'in', ['approved', 'broadcast', 'broadcast_dry_run', 'skipped']),
        orderBy('updatedAt', 'desc'),
      ))
      if (!revocable.docs.some((item) => item.id === APPROVED_SUB)) throw new Error('revocable index query missed the approved submission')
      const rejected = await getDocs(query(
        collection(moderator.db, 'submissions'),
        where('status', 'in', ['rejected', 'revoked']),
        where('updatedAt', '<=', ClientTimestamp.fromMillis(Date.now())),
      ))
      if (!rejected.docs.some((item) => item.id === REJECTED_SUB)) throw new Error('cleanup index query missed the rejected submission')
      const reports = await getDocs(query(
        collection(moderator.db, 'reports'),
        where('status', '==', 'open'),
        orderBy('createdAt', 'asc'),
      ))
      if (reports.empty) throw new Error('open reports query returned nothing')
      const queued = await getDocs(query(
        collection(moderator.db, 'broadcast_queue'),
        where('status', '==', 'queued'),
        orderBy('createdAt', 'asc'),
      ))
      if (queued.empty) throw new Error('queued broadcast query returned nothing')
    })

    await check('client uploads and reads are denied for every principal', async () => {
      const html = new Uint8Array(Buffer.from('<html><script>alert(1)</script></html>'))
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16])
      const attempts: Array<[string, Client, string, Uint8Array]> = [
        ['signed-out', signedOut, `pending-uploads/${OWNER}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg`, jpeg],
        ['anonymous', anonymous, `pending-uploads/${OWNER}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg`, html],
        ['owner', owner, `pending-uploads/${OWNER}/dddddddd-dddd-4ddd-8ddd-dddddddddddd.jpg`, jpeg],
        ['owner-html', owner, `pending-uploads/${OWNER}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.html`, html],
        ['unrelated', other, `submissions/${OWN_SUB}/original`, jpeg],
        ['moderator', moderator, `pending-uploads/${MOD}/ffffffff-ffff-4fff-8fff-ffffffffffff.jpg`, jpeg],
      ]
      for (const [label, client, path, bytes] of attempts) {
        await expectDeny(
          uploadBytes(ref(client.storage, path), bytes, { contentType: label.includes('html') ? 'text/html' : 'image/jpeg' }),
          `${label} upload ${path}`,
        )
        const [exists] = await bucket.file(path).exists()
        if (exists) throw new Error(`${label} upload created ${path} despite a rules denial`)
        await expectDeny(getBytes(ref(client.storage, SEEDED_OBJECT)), `${label} read of seeded object`)
      }
      const [seeded] = await bucket.file(SEEDED_OBJECT).exists()
      if (!seeded) throw new Error('admin seed object is missing; the client denial did not have an object to read')
    })

    await check('admin SDK can read system settings that rules hide', async () => {
      const hidden = await adminDb.collection('system').doc('settings').get()
      if (hidden.data()?.ugcPaused !== false) throw new Error('admin seed read failed')
      await expectDeny(getDoc(doc(moderator.db, 'system', 'settings')), 'moderator still cannot read system')
    })
  } finally {
    await Promise.all(clients.map((client) => deleteApp(client.app).catch(() => undefined)))
    await deleteAdmin(adminApp).catch(() => undefined)
  }

  const summary = {
    ok: failed.length === 0,
    projectId: isolation.projectId,
    firestore: isolation.firestoreHost,
    auth: isolation.authHost,
    storage: isolation.storageHost,
    bucket: isolation.bucket,
    clientSdkChecks: passed.length,
    failed: failed.length,
    passed,
    failures: failed,
  }
  console.log(JSON.stringify(summary, null, 2))
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
