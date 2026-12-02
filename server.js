import express from 'express';
import { MongoClient } from 'mongodb';
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(__dirname, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const app = express();
const PORT = Number(process.env.PORT || 4000);
const EMPTY = { incidents: [], needs: [], offers: [], pledges: [], beneficiaryRequests: [], ngoProfiles: [], userProfiles: [], updatedAt: null };
const COLLECTIONS = ['incidents', 'needs', 'offers', 'pledges', 'beneficiaryRequests', 'ngoProfiles', 'userProfiles'];
const PUBLIC_ROLES = ['NGO partner', 'Shelter manager', 'Donor', 'Volunteer', 'Person in need'];
const ADMIN_ACCOUNT = {
  id: 'admin-gaurav-agarwal',
  name: (process.env.ADMIN_NAME || 'Gaurav Agarwal').trim(),
  email: (process.env.ADMIN_EMAIL || 'gauravagarwal13252@gmail.com').trim().toLowerCase(),
  verificationId: (process.env.ADMIN_ID || 'Gau05012003').trim(),
  role: 'Administrator'
};
const ADMIN_INITIAL_PASSWORD = process.env.ADMIN_INITIAL_PASSWORD || ADMIN_ACCOUNT.verificationId;
const SESSION_COOKIE = 'relieflink_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 15 * 60 * 1000;
const OFFICIAL_SOURCES = [
  { id: 'ndma', name: 'National Disaster Management Authority', type: 'Disaster guidance', url: 'https://ndma.gov.in/', access: 'Official portal; public reference' },
  { id: 'ndem', name: 'National Database for Emergency Management (NRSC/ISRO)', type: 'Disaster information', url: 'https://ndem.nrsc.gov.in/', access: 'Official portal; some services may require access' },
  { id: 'imd', name: 'India Meteorological Department', type: 'Weather alerts', url: 'https://mausam.imd.gov.in/', access: 'Official portal; public alerts and forecasts' },
  { id: 'sachet', name: 'SACHET National Disaster Alert Portal', type: 'Public alerts', url: 'https://sachet.ndma.gov.in/', access: 'Official portal; service availability may vary' },
  { id: 'ngodarpan', name: 'NGO Darpan (NITI Aayog)', type: 'NGO registration lookup', url: 'https://ngodarpan.gov.in/', access: 'Official registry portal; this app does not query its private systems' },
  { id: 'datagov', name: 'Open Government Data Platform India', type: 'Open datasets / API', url: 'https://www.data.gov.in/', access: 'API access requires a registered key and a selected dataset' }
];

app.use(express.json({ limit: '12mb' }));
app.use((req, _res, next) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return next();
  try {
    req.body = JSON.parse(req.body.toString('utf8'));
    next();
  } catch {
    next(new SyntaxError('Invalid JSON.'));
  }
});
app.use(express.static(path.join(__dirname, 'public')));

const globalCache = globalThis.__relieflinkMongo || (globalThis.__relieflinkMongo = { client: null, db: null, initPromise: null });
let mongoDb;

async function ensureMongo() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required. Add it to .env beside server.js or Vercel Environment Variables.');
  }
  if (globalCache.db && globalCache.initPromise) {
    await globalCache.initPromise;
    mongoDb = globalCache.db;
    return mongoDb;
  }
  const client = globalCache.client || new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  globalCache.client = client;
  globalCache.initPromise = (async () => {
    try {
      await client.connect();
      const db = client.db(process.env.MONGODB_DB_NAME || 'relieflink');
      globalCache.db = db;
      mongoDb = db;
      await initializeMongoStorage();
      return db;
    } catch (error) {
      globalCache.initPromise = null;
      globalCache.db = null;
      console.error('Could not connect to MongoDB. Check MONGODB_URI, credentials, and Atlas network access.', error.message);
      await client.close().catch(() => {});
      globalCache.client = null;
      throw error;
    }
  })();
  return globalCache.initPromise;
}

function cleanState(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Workspace must be a JSON object.');
  const state = { ...EMPTY };
  for (const key of COLLECTIONS) {
    if (body[key] !== undefined && !Array.isArray(body[key])) throw new TypeError(`${key} must be an array.`);
    state[key] = body[key] || [];
    const ids = new Set();
    for (const record of state[key]) {
      if (!record || typeof record !== 'object' || Array.isArray(record) || !['string', 'number'].includes(typeof record.id) || !String(record.id).trim()) {
        throw new TypeError(`Every ${key} record must have an id.`);
      }
      if (ids.has(String(record.id))) throw new TypeError(`${key} contains a duplicate record id.`);
      ids.add(String(record.id));
    }
  }
  return state;
}

function mergeChanges(state, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new TypeError('Changes must be a JSON object.');
  for (const key of COLLECTIONS) {
    const change = changes[key];
    if (change === undefined) continue;
    if (!change || typeof change !== 'object' || Array.isArray(change) || !Array.isArray(change.upsert) || !Array.isArray(change.delete) || !Array.isArray(change.order)) {
      throw new TypeError(`${key} changes must include upsert, delete, and order arrays.`);
    }
    const records = new Map(state[key].map(record => [String(record.id), record]));
    for (const id of change.delete) {
      if (typeof id !== 'string' || !id) throw new TypeError(`${key} delete IDs must be non-empty strings.`);
      records.delete(id);
    }
    for (const record of change.upsert) {
      if (!record || typeof record !== 'object' || Array.isArray(record) || !['string', 'number'].includes(typeof record.id) || !String(record.id).trim()) {
        throw new TypeError(`Every ${key} change must include a record id.`);
      }
      records.set(String(record.id), record);
    }
    const order = [];
    const seen = new Set();
    for (const id of change.order) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      if (records.has(id)) order.push(id);
      seen.add(id);
    }
    for (const id of records.keys()) if (!seen.has(id)) order.push(id);
    state[key] = order.map(id => records.get(id));
  }
  state.updatedAt = new Date().toISOString();
  return state;
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = String(storedHash || '').split(':');
  if (!salt || !expectedHex) return false;
  const derived = scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function publicUser(account) {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    role: account.role,
    verificationId: account.verificationId,
    phone: account.phone || '',
    area: account.area || '',
    district: account.district || '',
    state: account.state || '',
    organizationName: account.organizationName || ''
  };
}

function profileIdForAccount(account) {
  return `${account.role.toLowerCase()}:${account.email || account.verificationId.toLowerCase()}`;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { cookies[key] = decodeURIComponent(val); } catch { cookies[key] = val; }
  }
  return cookies;
}

function isSecureRequest(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(res, req, token) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

function clearSessionCookie(res, req) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`);
}

async function createSession(accountId) {
  const rawToken = randomBytes(32).toString('hex');
  const now = new Date();
  await mongoDb.collection('auth_sessions').insertOne({
    tokenHash: sha256(rawToken),
    accountId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
  });
  return rawToken;
}

async function syncAccountToWorkspaceProfile(account) {
  const now = new Date().toISOString();
  const profileId = profileIdForAccount(account);
  const isNgoRole = ['NGO partner', 'Shelter manager'].includes(account.role);
  const profileRecord = {
    id: profileId,
    email: account.email,
    name: account.name,
    role: account.role,
    verificationId: account.verificationId,
    ngoProofId: isNgoRole ? account.verificationId : '',
    phone: account.phone || '',
    area: account.area || '',
    district: account.district || '',
    state: account.state || '',
    organizationName: account.organizationName || '',
    updatedAt: now
  };
  const current = await readMongoState();
  const changes = {
    userProfiles: {
      upsert: [profileRecord],
      delete: [],
      order: current.userProfiles.map(item => String(item.id))
    }
  };
  if (isNgoRole) {
    changes.ngoProfiles = {
      upsert: [{ ...profileRecord, id: account.email, ngoProofId: account.verificationId }],
      delete: [],
      order: current.ngoProfiles.map(item => String(item.id))
    };
  }
  await synchronizeWorkspaceChanges(changes);
}

async function ensureAuthSetup() {
  const accounts = mongoDb.collection('auth_accounts');
  const sessions = mongoDb.collection('auth_sessions');
  await accounts.createIndex({ email: 1 }, { unique: true });
  await sessions.createIndex({ tokenHash: 1 }, { unique: true });
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  // Enforce single designated Administrator: remove any unauthorized Administrator accounts.
  await accounts.deleteMany({ role: 'Administrator', email: { $ne: ADMIN_ACCOUNT.email } });

  const now = new Date().toISOString();
  const existingAdmin = await accounts.findOne({ email: ADMIN_ACCOUNT.email });
  let adminAccount;
  if (!existingAdmin) {
    adminAccount = {
      id: ADMIN_ACCOUNT.id,
      name: ADMIN_ACCOUNT.name,
      email: ADMIN_ACCOUNT.email,
      role: 'Administrator',
      verificationId: ADMIN_ACCOUNT.verificationId,
      passwordHash: hashPassword(ADMIN_INITIAL_PASSWORD),
      phone: '',
      area: '',
      district: '',
      state: '',
      organizationName: '',
      createdAt: now,
      updatedAt: now
    };
    await accounts.insertOne(adminAccount);
  } else {
    await accounts.updateOne(
      { _id: existingAdmin._id },
      {
        $set: {
          name: ADMIN_ACCOUNT.name,
          role: 'Administrator',
          verificationId: ADMIN_ACCOUNT.verificationId,
          updatedAt: now
        }
      }
    );
    adminAccount = { ...existingAdmin, name: ADMIN_ACCOUNT.name, role: 'Administrator', verificationId: ADMIN_ACCOUNT.verificationId };
  }

  // Remove any unauthorized Administrator profiles from workspace_state and sync designated Admin profile.
  const current = await readMongoState();
  const unauthorizedAdminIds = current.userProfiles
    .filter(p => p.role === 'Administrator' && String(p.email || '').toLowerCase() !== ADMIN_ACCOUNT.email)
    .map(p => String(p.id));
  if (unauthorizedAdminIds.length) {
    await synchronizeWorkspaceChanges({
      userProfiles: {
        upsert: [],
        delete: unauthorizedAdminIds,
        order: current.userProfiles.map(p => String(p.id))
      }
    });
  }
  await syncAccountToWorkspaceProfile(adminAccount);
}

async function initializeMongoStorage() {
  const workspaceCollection = mongoDb.collection('workspace_state');
  if (!(await workspaceCollection.findOne({ _id: 'workspace' }))) {
    const state = structuredClone(EMPTY);
    const existingRecords = await mongoDb.collection('workspace_records').find().sort({ collection: 1, position: 1 }).toArray();
    for (const record of existingRecords) {
      if (COLLECTIONS.includes(record.collection)) state[record.collection].push(record.payload);
    }
    const metadata = await mongoDb.collection('workspace_meta').findOne({ _id: 'workspace' });
    state.updatedAt = metadata?.updatedAt || null;
    await workspaceCollection.updateOne(
      { _id: 'workspace' },
      { $setOnInsert: { ...state, revision: 0 } },
      { upsert: true }
    );
  }
  await ensureAuthSetup();
}

async function readMongoState() {
  const document = await mongoDb.collection('workspace_state').findOne({ _id: 'workspace' });
  if (!document) return structuredClone(EMPTY);
  return Object.fromEntries([...COLLECTIONS.map(key => [key, document[key] || []]), ['updatedAt', document.updatedAt || null]]);
}

async function getWorkspaceState() {
  return readMongoState();
}

async function saveWorkspaceState(state) {
  state.updatedAt = new Date().toISOString();
  await mongoDb.collection('workspace_state').updateOne(
    { _id: 'workspace' },
    { $set: state, $inc: { revision: 1 } },
    { upsert: true }
  );
  return state;
}

async function synchronizeWorkspaceChanges(changes) {
  const workspaceCollection = mongoDb.collection('workspace_state');
  for (let attempt = 0; attempt < 10; attempt++) {
    let current = await workspaceCollection.findOne({ _id: 'workspace' });
    if (!current) {
      await initializeMongoStorage();
      current = await workspaceCollection.findOne({ _id: 'workspace' });
      if (!current) throw new Error('MongoDB workspace has not been initialized.');
    }
    const updated = mergeChanges(
      Object.fromEntries([...COLLECTIONS.map(key => [key, current[key] || []]), ['updatedAt', current.updatedAt || null]]),
      changes
    );
    const result = await workspaceCollection.updateOne(
      { _id: 'workspace', revision: current.revision },
      { $set: updated, $inc: { revision: 1 } }
    );
    if (result.matchedCount === 1) return updated;
  }
  throw new Error('Could not synchronize workspace changes after repeated concurrent updates.');
}

if (!process.env.VERCEL) {
  await ensureMongo();
}

app.get('/api/health', async (_req, res) => {
  try {
    await ensureMongo();
    res.json({ ok: true, service: 'ReliefLink India API', database: 'mongodb', connected: true });
  } catch (error) {
    res.status(503).json({ ok: false, service: 'ReliefLink India API', database: 'mongodb', connected: false, error: error.message });
  }
});
app.get('/api/sources', (_req, res) => res.json({ sources: OFFICIAL_SOURCES, liveDataConnected: false }));

app.use('/api', async (_req, res, next) => {
  try {
    await ensureMongo();
    next();
  } catch (error) {
    res.status(503).json({ error: process.env.MONGODB_URI ? 'Database unavailable. Check MONGODB_URI and Atlas network access.' : error.message });
  }
});

async function getAuthenticatedAccount(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const session = await mongoDb.collection('auth_sessions').findOne({
    tokenHash: sha256(token),
    expiresAt: { $gt: new Date() }
  });
  if (!session) return null;
  const account = await mongoDb.collection('auth_accounts').findOne({ id: session.accountId });
  if (!account) return null;
  if (account.role === 'Administrator' && account.email !== ADMIN_ACCOUNT.email) return null;
  return account;
}

async function requireAuth(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) return res.status(401).json({ error: 'Please sign in to continue.' });
    req.authAccount = account;
    next();
  } catch (error) {
    console.error('Authentication check failed:', error);
    res.status(500).json({ error: 'Authentication check failed.' });
  }
}

app.get('/api/auth/me', async (req, res) => {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) return res.status(401).json({ error: 'Not signed in.' });
    res.json({ user: publicUser(account) });
  } catch (error) {
    console.error('Could not check session:', error);
    res.status(500).json({ error: 'Could not verify session.' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = String(req.body?.role || '').trim();
    const verificationId = String(req.body?.verificationId || '').trim();
    const password = String(req.body?.password || '');

    if (role === 'Administrator') {
      return res.status(403).json({ error: 'Administrator accounts cannot be created. Only the designated administrator account is permitted.' });
    }
    if (!name || name.length > 80) return res.status(400).json({ error: 'Enter your full name (max 80 characters).' });
    if (!isValidEmail(email) || email.length > 120) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!PUBLIC_ROLES.includes(role)) return res.status(400).json({ error: 'Select a valid workspace role.' });
    if (!verificationId || verificationId.length > 120) return res.status(400).json({ error: 'Enter an account verification ID.' });
    if (password.length < 6 || password.length > 128) return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
    if (email === ADMIN_ACCOUNT.email) return res.status(409).json({ error: 'An account with this email already exists.' });

    const accounts = mongoDb.collection('auth_accounts');
    if (await accounts.findOne({ email })) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.' });
    }

    const now = new Date().toISOString();
    const account = {
      id: `usr-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      name,
      email,
      role,
      verificationId,
      passwordHash: hashPassword(password),
      phone: '',
      area: '',
      district: '',
      state: '',
      organizationName: '',
      createdAt: now,
      updatedAt: now
    };
    await accounts.insertOne(account);
    await syncAccountToWorkspaceProfile(account);
    const token = await createSession(account.id);
    setSessionCookie(res, req, token);
    res.status(201).json({ user: publicUser(account) });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ error: 'An account with this email already exists.' });
    console.error('Could not create account:', error);
    res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!isValidEmail(email) || !password) return res.status(400).json({ error: 'Enter both email address and password.' });

    const account = await mongoDb.collection('auth_accounts').findOne({ email });
    if (!account || !verifyPassword(password, account.passwordHash)) {
      return res.status(401).json({ error: 'Invalid email address or password.' });
    }
    if (account.role === 'Administrator' && account.email !== ADMIN_ACCOUNT.email) {
      return res.status(403).json({ error: 'Unauthorized administrator account.' });
    }

    const token = await createSession(account.id);
    setSessionCookie(res, req, token);
    res.json({ user: publicUser(account) });
  } catch (error) {
    console.error('Could not sign in:', error);
    res.status(500).json({ error: 'Could not sign in.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (token) await mongoDb.collection('auth_sessions').deleteOne({ tokenHash: sha256(token) });
  } catch (error) {
    console.error('Logout cleanup warning:', error);
  }
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const verificationId = String(req.body?.verificationId || '').trim();
    if (!isValidEmail(email) || !verificationId) {
      return res.status(400).json({ error: 'Enter your registered email address and Account Verification ID.' });
    }

    const account = await mongoDb.collection('auth_accounts').findOne({ email });
    if (!account || !constantTimeEqual(verificationId, account.verificationId)) {
      return res.status(400).json({ error: 'Email address and Account Verification ID did not match.' });
    }

    const resetCode = String(randomInt(100000, 1000000));
    await mongoDb.collection('auth_accounts').updateOne(
      { _id: account._id },
      {
        $set: {
          resetTokenHash: sha256(resetCode),
          resetTokenExpiresAt: new Date(Date.now() + RESET_TTL_MS),
          updatedAt: new Date().toISOString()
        }
      }
    );
    res.json({
      ok: true,
      resetCode,
      expiresInMinutes: 15,
      message: 'Identity verified. Use the 6-digit reset code to set a new password.'
    });
  } catch (error) {
    console.error('Could not initiate password reset:', error);
    res.status(500).json({ error: 'Could not initiate password reset.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const resetCode = String(req.body?.resetCode || '').trim();
    const newPassword = String(req.body?.newPassword || '');
    if (!isValidEmail(email) || !resetCode) return res.status(400).json({ error: 'Enter your email and reset code.' });
    if (newPassword.length < 6 || newPassword.length > 128) return res.status(400).json({ error: 'New password must be between 6 and 128 characters.' });

    const accounts = mongoDb.collection('auth_accounts');
    const account = await accounts.findOne({ email });
    if (
      !account ||
      !account.resetTokenHash ||
      !account.resetTokenExpiresAt ||
      new Date(account.resetTokenExpiresAt) <= new Date() ||
      !constantTimeEqual(sha256(resetCode), account.resetTokenHash)
    ) {
      return res.status(400).json({ error: 'Invalid or expired reset code.' });
    }

    await accounts.updateOne(
      { _id: account._id },
      {
        $set: { passwordHash: hashPassword(newPassword), updatedAt: new Date().toISOString() },
        $unset: { resetTokenHash: '', resetTokenExpiresAt: '' }
      }
    );
    await mongoDb.collection('auth_sessions').deleteMany({ accountId: account.id });
    res.json({ ok: true, message: 'Password has been reset. Please sign in with your new password.' });
  } catch (error) {
    console.error('Could not reset password:', error);
    res.status(500).json({ error: 'Could not reset password.' });
  }
});

app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!verifyPassword(currentPassword, req.authAccount.passwordHash)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'New password must be between 6 and 128 characters.' });
    }
    await mongoDb.collection('auth_accounts').updateOne(
      { _id: req.authAccount._id },
      { $set: { passwordHash: hashPassword(newPassword), updatedAt: new Date().toISOString() } }
    );
    res.json({ ok: true, message: 'Password updated.' });
  } catch (error) {
    console.error('Could not change password:', error);
    res.status(500).json({ error: 'Could not change password.' });
  }
});

app.patch('/api/auth/profile', requireAuth, async (req, res) => {
  try {
    const updates = {
      phone: String(req.body?.phone || '').trim().slice(0, 30),
      area: String(req.body?.area || '').trim().slice(0, 100),
      district: String(req.body?.district || '').trim().slice(0, 100),
      state: String(req.body?.state || '').trim().slice(0, 100),
      organizationName: String(req.body?.organizationName || '').trim().slice(0, 140),
      updatedAt: new Date().toISOString()
    };
    await mongoDb.collection('auth_accounts').updateOne({ _id: req.authAccount._id }, { $set: updates });
    const updatedAccount = { ...req.authAccount, ...updates };
    await syncAccountToWorkspaceProfile(updatedAccount);
    res.json({ user: publicUser(updatedAccount) });
  } catch (error) {
    console.error('Could not update profile:', error);
    res.status(500).json({ error: 'Could not update profile.' });
  }
});

app.get('/api/state', requireAuth, async (_req, res) => {
  try { res.json(await getWorkspaceState()); } catch (error) { console.error('Could not read workspace data:', error); res.status(500).json({ error: 'Could not read workspace data.' }); }
});
app.put('/api/state', requireAuth, async (req, res) => {
  if (req.authAccount.role !== 'Administrator') return res.status(403).json({ error: 'Only the administrator can restore a workspace backup.' });
  let clean;
  try { clean = cleanState(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
  try { res.json(await saveWorkspaceState(clean)); } catch (error) { console.error('Could not save workspace data:', error); res.status(500).json({ error: 'Could not save workspace data.' }); }
});
app.patch('/api/state', requireAuth, async (req, res) => {
  if (req.authAccount.role !== 'Administrator') {
    const profileUpserts = req.body?.userProfiles?.upsert;
    if (Array.isArray(profileUpserts) && profileUpserts.some(p => p?.role === 'Administrator')) {
      return res.status(403).json({ error: 'Only the administrator can modify administrator profiles.' });
    }
  }
  try { res.json(await synchronizeWorkspaceChanges(req.body)); } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ error: error.message });
    console.error('Could not synchronize workspace changes:', error);
    res.status(500).json({ error: 'Could not synchronize workspace changes.' });
  }
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API endpoint not found.' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON.' });
  if (err?.type === 'entity.too.large' || err?.status === 413) return res.status(413).json({ error: 'Request payload is too large.' });
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`ReliefLink India running at http://localhost:${PORT}`);
    console.log(`MongoDB connected: ${mongoDb.databaseName}`);
  });
}

export { app };
export default app;
