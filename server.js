import express from 'express';
import { MongoClient } from 'mongodb';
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
const OFFICIAL_SOURCES = [
  { id: 'ndma', name: 'National Disaster Management Authority', type: 'Disaster guidance', url: 'https://ndma.gov.in/', access: 'Official portal; public reference' },
  { id: 'ndem', name: 'National Database for Emergency Management (NRSC/ISRO)', type: 'Disaster information', url: 'https://ndem.nrsc.gov.in/', access: 'Official portal; some services may require access' },
  { id: 'imd', name: 'India Meteorological Department', type: 'Weather alerts', url: 'https://mausam.imd.gov.in/', access: 'Official portal; public alerts and forecasts' },
  { id: 'sachet', name: 'SACHET National Disaster Alert Portal', type: 'Public alerts', url: 'https://sachet.ndma.gov.in/', access: 'Official portal; service availability may vary' },
  { id: 'ngodarpan', name: 'NGO Darpan (NITI Aayog)', type: 'NGO registration lookup', url: 'https://ngodarpan.gov.in/', access: 'Official registry portal; this app does not query its private systems' },
  { id: 'datagov', name: 'Open Government Data Platform India', type: 'Open datasets / API', url: 'https://www.data.gov.in/', access: 'API access requires a registered key and a selected dataset' }
];

app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (!process.env.MONGODB_URI) {
  throw new Error('MONGODB_URI is required. Add it to .env beside server.js before starting the server.');
}

const mongoClient = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
let mongoDb;
try {
  await mongoClient.connect();
  mongoDb = mongoClient.db(process.env.MONGODB_DB_NAME || 'relieflink');
} catch (error) {
  console.error('Could not connect to MongoDB. Check MONGODB_URI, credentials, and Atlas network access.', error.message);
  await mongoClient.close();
  throw error;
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
    if (!change || !Array.isArray(change.upsert) || !Array.isArray(change.delete) || !Array.isArray(change.order)) {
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

async function initializeMongoStorage() {
  const workspaceCollection = mongoDb.collection('workspace_state');
  if (await workspaceCollection.findOne({ _id: 'workspace' })) return;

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
    const current = await workspaceCollection.findOne({ _id: 'workspace' });
    if (!current) throw new Error('MongoDB workspace has not been initialized.');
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

await initializeMongoStorage();

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'ReliefLink India API', database: 'mongodb' }));
app.get('/api/sources', (_req, res) => res.json({ sources: OFFICIAL_SOURCES, liveDataConnected: false }));
app.get('/api/state', async (_req, res) => {
  try { res.json(await getWorkspaceState()); } catch (error) { console.error('Could not read workspace data:', error); res.status(500).json({ error: 'Could not read workspace data.' }); }
});
app.put('/api/state', async (req, res) => {
  let clean;
  try { clean = cleanState(req.body); } catch (error) { return res.status(400).json({ error: error.message }); }
  try { res.json(await saveWorkspaceState(clean)); } catch (error) { console.error('Could not save workspace data:', error); res.status(500).json({ error: 'Could not save workspace data.' }); }
});
app.patch('/api/state', async (req, res) => {
  try { res.json(await synchronizeWorkspaceChanges(req.body)); } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ error: error.message });
    console.error('Could not synchronize workspace changes:', error);
    res.status(500).json({ error: 'Could not synchronize workspace changes.' });
  }
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON.' });
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

app.listen(PORT, () => {
  console.log(`ReliefLink India running at http://localhost:${PORT}`);
  console.log(`MongoDB connected: ${mongoDb.databaseName}`);
});
