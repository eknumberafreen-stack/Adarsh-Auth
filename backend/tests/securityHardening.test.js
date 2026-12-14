const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

// Ensure isolated test env without touching production DB/Redis
process.env.JWT_ACCESS_SECRET = 'isolated_test_jwt_secret_12345';
process.env.BCRYPT_ROUNDS = '4';

// ─── In-Memory Redis Mock ─────────────────────────────────────────────────────
class InMemoryRedis {
  constructor() {
    this.kv = new Map();
    this.hashes = new Map();
    this.sets = new Map();
  }
  async get(key) {
    return this.kv.has(key) ? this.kv.get(key) : null;
  }
  async set(key, val) {
    this.kv.set(key, String(val));
    return 'OK';
  }
  async setEx(key, _ttl, val) {
    this.kv.set(key, String(val));
    return 'OK';
  }
  async exists(key) {
    return (this.kv.has(key) || this.hashes.has(key) || this.sets.has(key)) ? 1 : 0;
  }
  async del(key) {
    let count = 0;
    if (this.kv.delete(key)) count++;
    if (this.hashes.delete(key)) count++;
    if (this.sets.delete(key)) count++;
    return count;
  }
  async incr(key) {
    const next = (parseInt(this.kv.get(key) || '0', 10) || 0) + 1;
    this.kv.set(key, String(next));
    return next;
  }
  async expire() {
    return 1;
  }
  async hSet(key, fieldOrObj, maybeVal) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    const map = this.hashes.get(key);
    if (typeof fieldOrObj === 'object' && fieldOrObj !== null) {
      for (const [k, v] of Object.entries(fieldOrObj)) {
        map.set(k, String(v));
      }
    } else {
      map.set(fieldOrObj, String(maybeVal));
    }
    return 1;
  }
  async hGetAll(key) {
    const map = this.hashes.get(key);
    if (!map) return {};
    return Object.fromEntries(map.entries());
  }
  async sAdd(key, member) {
    if (!this.sets.has(key)) this.sets.set(key, new Set());
    this.sets.get(key).add(String(member));
    return 1;
  }
  async sMembers(key) {
    const set = this.sets.get(key);
    return set ? Array.from(set) : [];
  }
  async sRem(key, member) {
    const set = this.sets.get(key);
    if (!set) return 0;
    return set.delete(String(member)) ? 1 : 0;
  }
  reset() {
    this.kv.clear();
    this.hashes.clear();
    this.sets.clear();
  }
}

const mockRedis = new InMemoryRedis();

// ─── In-Memory Store & Model Mocks ────────────────────────────────────────────
const store = {
  users: [],
  applications: [],
  appUsers: [],
  licenses: [],
  sessions: [],
  auditLogs: [],
  ipBans: [],
  runtimeValues: [],
  maintenanceMode: false,
};

const oid = () => new mongoose.Types.ObjectId();
const idEq = (a, b) => {
  const na = a && typeof a === 'object' && a._id ? a._id : a;
  const nb = b && typeof b === 'object' && b._id ? b._id : b;
  return String(na) === String(nb);
};

const matchesFilter = (doc, filter) => {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and') {
      if (!v.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or') {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[k];
    if (v instanceof RegExp) {
      if (typeof val !== 'string' || !v.test(val)) return false;
    } else if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
      if ('$in' in v) {
        if (!v.$in.some((item) => idEq(val, item))) return false;
      } else if ('$ne' in v) {
        if (val === v.$ne) return false;
      } else {
        if (!idEq(val, v)) return false;
      }
    } else {
      if (val === null || val === undefined || v === null || v === undefined) {
        if (val !== v) return false;
      } else if (!idEq(val, v)) {
        return false;
      }
    }
  }
  return true;
};

const wrapQuery = (result) => ({
  _res: result,
  lean() { return Promise.resolve(this._res ? JSON.parse(JSON.stringify(this._res)) : null); },
  select() { return this; },
  populate(field) {
    if (this._res && field === 'applicationId') {
      const app = store.applications.find((a) => idEq(a._id, this._res.applicationId));
      if (app) this._res.applicationId = app;
    }
    return this;
  },
  then(resolve, reject) {
    return Promise.resolve(this._res).then(resolve, reject);
  }
});

const wrapAppUser = (doc) => {
  if (!doc) return null;
  doc.comparePassword = async (candidate) => bcrypt.compare(candidate, doc.password);
  doc.trackHwid = (hwid) => {
    if (doc.hwid !== hwid) {
      doc.hwidHistory = doc.hwidHistory || [];
      doc.hwidHistory.push({ hwid, seenAt: new Date() });
    }
  };
  doc.trackIp = (ip) => {
    doc.ipHistory = doc.ipHistory || [];
    doc.ipHistory.push({ ip, seenAt: new Date() });
  };
  doc.resetHwid = async () => {
    doc.hwid = null;
    doc.hwidResetCount = (doc.hwidResetCount || 0) + 1;
    return doc;
  };
  doc.save = async () => doc;
  return doc;
};

// Inject mocks into require.cache BEFORE loading routes/middleware
const registerMock = (relPath, exportsObj) => {
  const fullPath = require.resolve(path.join(__dirname, '..', relPath));
  require.cache[fullPath] = {
    id: fullPath,
    filename: fullPath,
    loaded: true,
    exports: exportsObj,
  };
};

registerMock('config/redis.js', Object.assign(async () => mockRedis, { getRedisClient: () => mockRedis }));

registerMock('utils/discord.js', {
  sendDiscordWebhook: () => {},
  loginEmbed: () => ({}),
  registerEmbed: () => ({}),
  loginFailedEmbed: () => ({}),
  bannedEmbed: () => ({}),
  hwidMismatchEmbed: () => ({}),
  integrityFailureEmbed: () => ({}),
});

registerMock('models/Config.js', {
  get: async (key, def) => (key === 'MAINTENANCE_MODE' ? store.maintenanceMode : def),
});

registerMock('models/IPBan.js', {
  findOne: (filter) => wrapQuery(store.ipBans.find((b) => matchesFilter(b, filter)) || null),
  find: () => wrapQuery([]),
});

registerMock('models/AuditLog.js', {
  create: async (entry) => {
    const doc = { _id: oid(), ...entry };
    store.auditLogs.push(doc);
    return doc;
  },
  insertMany: async (entries) => {
    entries.forEach((e) => store.auditLogs.push({ _id: oid(), ...e }));
  },
});

registerMock('models/User.js', {
  findById: (id) => wrapQuery(store.users.find((u) => idEq(u._id, id)) || null),
});

registerMock('models/Application.js', {
  findOne: (filter) => wrapQuery(store.applications.find((a) => matchesFilter(a, filter)) || null),
  findById: (id) => wrapQuery(store.applications.find((a) => idEq(a._id, id)) || null),
  find: (filter) => wrapQuery(store.applications.filter((a) => matchesFilter(a, filter))),
});

registerMock('models/AppUser.js', {
  findOne: (filter) => wrapQuery(wrapAppUser(store.appUsers.find((u) => matchesFilter(u, filter)) || null)),
  findById: (id) => wrapQuery(wrapAppUser(store.appUsers.find((u) => idEq(u._id, id)) || null)),
  find: (filter) => wrapQuery(store.appUsers.filter((u) => matchesFilter(u, filter)).map(wrapAppUser)),
  create: async (data) => {
    const now = new Date();
    const hashedPassword = await bcrypt.hash(data.password, 4);
    const doc = wrapAppUser({
      _id: oid(),
      ...data,
      password: hashedPassword,
      hwidAffected: data.hwidAffected !== false,
      hwidResetCount: 0,
      failedLoginCount: 0,
      banned: false,
      paused: false,
      subscription: data.subscription || 'default',
      createdAt: now,
      updatedAt: now,
    });
    store.appUsers.push(doc);
    return doc;
  },
  updateMany: async (filter, update) => {
    let modifiedCount = 0;
    for (const u of store.appUsers) {
      if (matchesFilter(u, filter)) {
        if (update.$set) Object.assign(u, update.$set);
        if (update.$inc) {
          for (const [k, delta] of Object.entries(update.$inc)) {
            u[k] = (u[k] || 0) + delta;
          }
        }
        modifiedCount++;
      }
    }
    return { modifiedCount };
  },
  countDocuments: async (filter) => store.appUsers.filter((u) => matchesFilter(u, filter)).length,
});

const RealLicense = require('../models/License');
registerMock('models/License.js', {
  calcExpiry: RealLicense.calcExpiry,
  findOne: (filter) => wrapQuery(store.licenses.find((l) => matchesFilter(l, filter)) || null),
  findOneAndUpdate: async (filter, update) => {
    const lic = store.licenses.find((l) => matchesFilter(l, filter));
    if (!lic) return null;
    if (update.$set) Object.assign(lic, update.$set);
    return lic;
  },
  findByIdAndUpdate: async (id, update) => {
    const lic = store.licenses.find((l) => idEq(l._id, id));
    if (!lic) return null;
    const setObj = update.$set || update;
    Object.assign(lic, setObj);
    return lic;
  },
  find: (filter) => wrapQuery(store.licenses.filter((l) => matchesFilter(l, filter))),
});

registerMock('models/Session.js', {
  deleteMany: async (filter) => {
    const before = store.sessions.length;
    store.sessions = store.sessions.filter((s) => !matchesFilter(s, filter));
    return { deletedCount: before - store.sessions.length };
  },
});

registerMock('models/RuntimeValues.js', {
  findOne: () => wrapQuery(null),
});

registerMock('services/planService.js', {
  getUserPlanWithUsage: async () => ({ plan: { name: 'pro' } }),
});

const clientAuthRoutes = require('../routes/clientAuth');
const userRoutes = require('../routes/user');
const { sanitizeMiddleware } = require('../utils/sanitize');
const publicKeyPem = fs.readFileSync(path.join(__dirname, '..', 'config', 'keys', 'public.pem'), 'utf8');

// ─── Test Server & Helpers ────────────────────────────────────────────────────
let server;
let baseUrl;
let adminUser;
let adminToken;
let appA;
let appB;

const signClientPayload = (app, extraPayload = {}, { timestamp = Date.now(), nonce = crypto.randomBytes(16).toString('hex'), sorted = true } = {}) => {
  const bodyObj = sorted
    ? Object.keys(extraPayload).sort().reduce((acc, k) => { acc[k] = extraPayload[k]; return acc; }, {})
    : extraPayload;
  const dataToSign = `${app.name}${app.ownerId}${timestamp}${nonce}${JSON.stringify(bodyObj)}`;
  const signature = crypto.createHmac('sha256', app.appSecret).update(dataToSign).digest('hex');
  return {
    app_name: app.name,
    owner_id: app.ownerId,
    timestamp,
    nonce,
    signature,
    version: app.version,
    ...extraPayload,
  };
};

const verifySignedResponse = (json, appSecret, requestNonce) => {
  assert.ok(json.signature, 'Response must contain HMAC signature');
  assert.ok(json.rsa_sig, 'Response must contain RSA signature');

  const { signature, rsa_sig, ...data } = json;
  const payload = JSON.stringify(data) + requestNonce;

  const expectedHmac = crypto.createHmac('sha256', appSecret).update(payload).digest('hex');
  assert.equal(signature, expectedHmac, 'HMAC response signature must verify cleanly');

  const verifier = crypto.createVerify('SHA256');
  verifier.update(payload);
  const rsaValid = verifier.verify(publicKeyPem, rsa_sig, 'base64');
  assert.equal(rsaValid, true, 'RSA response signature must verify cleanly');

  return data;
};

const postJson = async (urlPath, body, headers = {}) => {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
};

test.before(async () => {
  const expressApp = express();
  expressApp.use(express.json({ limit: '10kb' }));
  expressApp.use(sanitizeMiddleware);
  expressApp.use('/api/client', clientAuthRoutes);
  expressApp.use('/api/users', userRoutes);

  await new Promise((resolve) => {
    server = http.createServer(expressApp);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.beforeEach(() => {
  mockRedis.reset();
  store.users = [];
  store.applications = [];
  store.appUsers = [];
  store.licenses = [];
  store.sessions = [];
  store.auditLogs = [];

  const ownerUserId = oid();
  const otherUserId = oid();

  adminUser = {
    _id: ownerUserId,
    email: 'owner@test.local',
    username: 'testowner',
    ownerId: 'OWNER12345',
  };
  store.users.push(adminUser);

  adminToken = jwt.sign({ userId: ownerUserId.toString() }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });

  appA = {
    _id: oid(),
    name: 'TestAppAlpha',
    ownerId: 'OWNER12345',
    appSecret: crypto.randomBytes(32).toString('hex'),
    version: '1.0',
    status: 'active',
    hwidLock: true,
    userId: ownerUserId,
    team: [],
    customMessages: {},
    save: async () => appA,
  };

  appB = {
    _id: oid(),
    name: 'TestAppBeta',
    ownerId: 'OTHER98765',
    appSecret: crypto.randomBytes(32).toString('hex'),
    version: '1.0',
    status: 'active',
    hwidLock: true,
    userId: otherUserId,
    team: [],
    customMessages: {},
    save: async () => appB,
  };

  store.applications.push(appA, appB);
});

// ─── Test 1: /init minimal + /register, /login, /license, /validate signed binding
test('Signed responses bind app_name & owner_id and verify via HMAC + RSA; /init remains minimal', async () => {
  // 1) /init stays minimal
  const initNonce = crypto.randomBytes(16).toString('hex');
  const initBody = signClientPayload(appA, {}, { nonce: initNonce });
  const initRes = await postJson('/api/client/init', initBody);
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.success, true);
  const initData = verifySignedResponse(initRes.json, appA.appSecret, initNonce);
  assert.equal('sessionToken' in initData, false);
  assert.equal('expiryDate' in initData, false);
  assert.equal('subscription' in initData, false);
  assert.equal('createdate' in initData, false);

  // Create two unused licenses for appA
  const regKey = 'REG-KEY-1111-2222';
  const licKey = 'LIC-KEY-3333-4444';
  store.licenses.push(
    { _id: oid(), key: regKey, applicationId: appA._id, expiryUnit: 'days', expiryDuration: 30, used: false, revoked: false, blacklisted: false },
    { _id: oid(), key: licKey, applicationId: appA._id, expiryUnit: 'lifetime', expiryDuration: null, used: false, revoked: false, blacklisted: false }
  );

  // 2) /register
  const regNonce = crypto.randomBytes(16).toString('hex');
  const regBody = signClientPayload(appA, {
    username: 'alice',
    password: 'password123',
    license_key: regKey,
    hwid: 'HWID-ALICE-1',
  }, { nonce: regNonce });
  const regRes = await postJson('/api/client/register', regBody);
  assert.equal(regRes.status, 201);
  const regData = verifySignedResponse(regRes.json, appA.appSecret, regNonce);
  assert.equal(regData.app_name, appA.name);
  assert.equal(regData.owner_id, appA.ownerId);
  assert.ok(regData.sessionToken);

  // 3) /login (also test raw JSON insertion-order signing compatibility like C++ SDK)
  const loginNonce = crypto.randomBytes(16).toString('hex');
  const loginBody = signClientPayload(appA, {
    username: 'alice',
    password: 'password123',
    hwid: 'HWID-ALICE-1',
  }, { nonce: loginNonce, sorted: false });
  const loginRes = await postJson('/api/client/login', loginBody);
  assert.equal(loginRes.status, 200);
  const loginData = verifySignedResponse(loginRes.json, appA.appSecret, loginNonce);
  assert.equal(loginData.app_name, appA.name);
  assert.equal(loginData.owner_id, appA.ownerId);
  assert.ok(loginData.sessionToken);

  // 4) /validate using login sessionToken
  const valNonce = crypto.randomBytes(16).toString('hex');
  const valBody = signClientPayload(appA, {
    session_token: loginData.sessionToken,
    hwid: 'HWID-ALICE-1',
  }, { nonce: valNonce });
  const valRes = await postJson('/api/client/validate', valBody);
  assert.equal(valRes.status, 200);
  const valData = verifySignedResponse(valRes.json, appA.appSecret, valNonce);
  assert.equal(valData.app_name, appA.name);
  assert.equal(valData.owner_id, appA.ownerId);

  // 5) /license (new key activation branch)
  const licNewNonce = crypto.randomBytes(16).toString('hex');
  const licNewBody = signClientPayload(appA, {
    key: licKey,
    hwid: 'HWID-LIC-1',
  }, { nonce: licNewNonce });
  const licNewRes = await postJson('/api/client/license', licNewBody);
  assert.equal(licNewRes.status, 201);
  const licNewData = verifySignedResponse(licNewRes.json, appA.appSecret, licNewNonce);
  assert.equal(licNewData.app_name, appA.name);
  assert.equal(licNewData.owner_id, appA.ownerId);
  assert.ok(licNewData.sessionToken);

  // 6) /license (already-used key login branch)
  const licUsedNonce = crypto.randomBytes(16).toString('hex');
  const licUsedBody = signClientPayload(appA, {
    key: licKey,
    hwid: 'HWID-LIC-1',
  }, { nonce: licUsedNonce });
  const licUsedRes = await postJson('/api/client/license', licUsedBody);
  assert.equal(licUsedRes.status, 200);
  const licUsedData = verifySignedResponse(licUsedRes.json, appA.appSecret, licUsedNonce);
  assert.equal(licUsedData.app_name, appA.name);
  assert.equal(licUsedData.owner_id, appA.ownerId);
  assert.ok(licUsedData.sessionToken);
  // 7) 1-char username & 1-char password registration + subsequent login
  const shortKey = 'SHORT-KEY-1111-2222';
  store.licenses.push({
    _id: oid(), key: shortKey, applicationId: appA._id, expiryUnit: 'days', expiryDuration: 30, used: false, revoked: false, blacklisted: false
  });
  const shortRegNonce = crypto.randomBytes(16).toString('hex');
  const shortRegRes = await postJson('/api/client/register', signClientPayload(appA, {
    username: '1',
    password: '1',
    license_key: shortKey,
    hwid: 'HWID-SHORT-1',
  }, { nonce: shortRegNonce }));
  assert.equal(shortRegRes.status, 201, JSON.stringify(shortRegRes.json));
  const shortRegData = verifySignedResponse(shortRegRes.json, appA.appSecret, shortRegNonce);
  assert.equal(shortRegData.username, '1');

  const shortLoginNonce = crypto.randomBytes(16).toString('hex');
  const shortLoginRes = await postJson('/api/client/login', signClientPayload(appA, {
    username: '1',
    password: '1',
    hwid: 'HWID-SHORT-1',
  }, { nonce: shortLoginNonce }));
  assert.equal(shortLoginRes.status, 200, JSON.stringify(shortLoginRes.json));
  verifySignedResponse(shortLoginRes.json, appA.appSecret, shortLoginNonce);
});

// ─── Test 2: Empty, missing, or invalid signature is rejected with 401 ───────
test('Requests with missing, empty, whitespace, or invalid signature are rejected with 401', async () => {
  const baseValid = signClientPayload(appA, {});

  // Missing signature
  const { signature: _omit, ...missingSigBody } = baseValid;
  const r1 = await postJson('/api/client/init', missingSigBody);
  assert.equal(r1.status, 401);
  assert.equal(r1.json.success, false);

  // Empty signature ""
  const r2 = await postJson('/api/client/init', { ...baseValid, nonce: 'n2', signature: '' });
  assert.equal(r2.status, 401);
  assert.equal(r2.json.success, false);

  // Whitespace signature "   "
  const r3 = await postJson('/api/client/init', { ...baseValid, nonce: 'n3', signature: '   ' });
  assert.equal(r3.status, 401);
  assert.equal(r3.json.success, false);

  // Invalid signature
  const r4 = await postJson('/api/client/init', {
    ...baseValid,
    nonce: 'n4',
    signature: '0'.repeat(64),
  });
  assert.equal(r4.status, 401);
  assert.equal(r4.json.success, false);
});

// ─── Test 3: Timestamp tolerance ±60_000 ms enforced ───────────────────────────
test('Requests outside +-60_000 ms timestamp tolerance are rejected', async () => {
  const now = Date.now();

  const expiredBody = signClientPayload(appA, {}, { timestamp: now - 61_000 });
  const rExpired = await postJson('/api/client/init', expiredBody);
  assert.equal(rExpired.status, 401);
  assert.equal(rExpired.json.success, false);

  const futureBody = signClientPayload(appA, {}, { timestamp: now + 61_000 });
  const rFuture = await postJson('/api/client/init', futureBody);
  assert.equal(rFuture.status, 401);
  assert.equal(rFuture.json.success, false);

  const withinBody = signClientPayload(appA, {}, { timestamp: now - 30_000 });
  const rWithin = await postJson('/api/client/init', withinBody);
  assert.equal(rWithin.status, 200);
  assert.equal(rWithin.json.success, true);
});

// ─── Test 4: Strict app_name + owner_id lookup (no single-field fallback) ────
test('Mismatched app_name + owner_id fails instead of resolving via single-field fallback', async () => {
  // Prime Redis cache with legitimate appA first
  const primeRes = await postJson('/api/client/init', signClientPayload(appA, {}));
  assert.equal(primeRes.status, 200);

  // Valid appA name + appB ownerId (must NOT resolve to appA or appB)
  const crossBody = signClientPayload({ ...appA, ownerId: appB.ownerId }, {});
  const rCross = await postJson('/api/client/init', crossBody);
  assert.equal(rCross.status, 401);
  assert.equal(rCross.json.success, false);

  // Valid appA name + unknown ownerId (must NOT fall back to name-only)
  const nameOnlyBody = signClientPayload({ ...appA, ownerId: 'UNKNOWN99999' }, {});
  const rNameOnly = await postJson('/api/client/init', nameOnlyBody);
  assert.equal(rNameOnly.status, 401);
  assert.equal(rNameOnly.json.success, false);

  // Wrong app_name + valid appA ownerId (must NOT fall back to ownerId-only)
  const ownerOnlyBody = signClientPayload({ ...appA, name: 'NonExistentAppName' }, {});
  const rOwnerOnly = await postJson('/api/client/init', ownerOnlyBody);
  assert.equal(rOwnerOnly.status, 401);
  assert.equal(rOwnerOnly.json.success, false);
});

// ─── Test 5: Single & bulk reset-hwid clears MongoDB hwid + Redis sessions ───
test('Single & bulk reset-hwid clears MongoDB hwid and Redis sessions, allowing new HWID login', async () => {
  // Register two users under appA
  store.licenses.push(
    { _id: oid(), key: 'KEY-USER-1', applicationId: appA._id, expiryUnit: 'days', expiryDuration: 30, used: false, revoked: false, blacklisted: false },
    { _id: oid(), key: 'KEY-USER-2', applicationId: appA._id, expiryUnit: 'days', expiryDuration: 30, used: false, revoked: false, blacklisted: false }
  );

  const rReg1 = await postJson('/api/client/register', signClientPayload(appA, {
    username: 'userone',
    password: 'password123',
    license_key: 'KEY-USER-1',
    hwid: 'HWID-OLD-1',
  }));
  assert.equal(rReg1.status, 201);
  const token1 = rReg1.json.sessionToken;

  const rReg2 = await postJson('/api/client/register', signClientPayload(appA, {
    username: 'usertwo',
    password: 'password123',
    license_key: 'KEY-USER-2',
    hwid: 'HWID-OLD-2',
  }));
  assert.equal(rReg2.status, 201);
  const token2 = rReg2.json.sessionToken;

  const user1 = store.appUsers.find((u) => u.username === 'userone');
  const user2 = store.appUsers.find((u) => u.username === 'usertwo');
  store.sessions.push(
    { _id: oid(), userId: user1._id, applicationId: appA._id, sessionToken: token1, hwid: 'HWID-OLD-1', ip: '127.0.0.1' },
    { _id: oid(), userId: user2._id, applicationId: appA._id, sessionToken: token2, hwid: 'HWID-OLD-2', ip: '127.0.0.1' }
  );

  // Confirm Redis sessions exist before reset
  assert.equal(await mockRedis.exists(`sess:${token1}`), 1);
  assert.equal(await mockRedis.exists(`user_sessions:${user1._id}:${appA._id}`), 1);
  assert.equal(await mockRedis.exists(`sess:${token2}`), 1);
  assert.equal(await mockRedis.exists(`user_sessions:${user2._id}:${appA._id}`), 1);

  // Login from new HWID before reset must fail with 403 HWID mismatch
  const preResetLogin = await postJson('/api/client/login', signClientPayload(appA, {
    username: 'userone',
    password: 'password123',
    hwid: 'HWID-NEW-1',
  }));
  assert.equal(preResetLogin.status, 403);

  // 1) Single reset-hwid for user1
  const singleResetRes = await postJson(
    `/api/users/${user1._id}/reset-hwid`,
    {},
    { Authorization: `Bearer ${adminToken}` }
  );
  assert.equal(singleResetRes.status, 200, JSON.stringify(singleResetRes.json));
  assert.equal(user1.hwid, null);
  assert.equal(await mockRedis.exists(`sess:${token1}`), 0);
  assert.equal(await mockRedis.exists(`user_sessions:${user1._id}:${appA._id}`), 0);
  assert.equal(store.sessions.some((s) => String(s.userId) === String(user1._id)), false);

  // Old session token1 must no longer validate
  const valOld1 = await postJson('/api/client/validate', signClientPayload(appA, {
    session_token: token1,
    hwid: 'HWID-OLD-1',
  }));
  assert.equal(valOld1.status, 401);

  // Subsequent login for user1 from new HWID succeeds
  const postResetLogin1 = await postJson('/api/client/login', signClientPayload(appA, {
    username: 'userone',
    password: 'password123',
    hwid: 'HWID-NEW-1',
  }));
  assert.equal(postResetLogin1.status, 200, JSON.stringify(postResetLogin1.json));
  assert.equal(user1.hwid, 'HWID-NEW-1');
  assert.ok(postResetLogin1.json.sessionToken);

  // 2) Bulk reset-hwid for user2
  const bulkResetRes = await postJson(
    `/api/users/application/${appA._id}/bulk`,
    { action: 'reset-hwid', userIds: [user2._id.toString()] },
    { Authorization: `Bearer ${adminToken}` }
  );
  assert.equal(bulkResetRes.status, 200, JSON.stringify(bulkResetRes.json));
  assert.equal(bulkResetRes.json.affected, 1);
  assert.equal(user2.hwid, null);
  assert.equal(await mockRedis.exists(`sess:${token2}`), 0);
  assert.equal(await mockRedis.exists(`user_sessions:${user2._id}:${appA._id}`), 0);
  assert.equal(store.sessions.some((s) => String(s.userId) === String(user2._id)), false);

  // Subsequent login for user2 from new HWID succeeds and validates cleanly
  const postResetLogin2 = await postJson('/api/client/login', signClientPayload(appA, {
    username: 'usertwo',
    password: 'password123',
    hwid: 'HWID-NEW-2',
  }));
  assert.equal(postResetLogin2.status, 200, JSON.stringify(postResetLogin2.json));
  assert.equal(user2.hwid, 'HWID-NEW-2');

  const valNew2 = await postJson('/api/client/validate', signClientPayload(appA, {
    session_token: postResetLogin2.json.sessionToken,
    hwid: 'HWID-NEW-2',
  }));
  assert.equal(valNew2.status, 200);
  assert.equal(valNew2.json.app_name, appA.name);
  assert.equal(valNew2.json.owner_id, appA.ownerId);
});
