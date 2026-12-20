const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.JWT_ACCESS_SECRET = 'test_access_secret_isolated';
process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_isolated';
process.env.JWT_ACCESS_EXPIRY = '15m';
process.env.JWT_REFRESH_EXPIRY = '7d';

const User = require('../models/User');
const Session = require('../models/Session');
const License = require('../models/License');
const {
  issueDashboardTokens,
  hasValidStoredRefreshToken,
  revokeDashboardRefreshToken,
} = require('../utils/dashboardTokens');
const {
  pauseUsers,
  unpauseUsers,
  computePausedRemainingMs,
  computeRestoredExpiry,
} = require('../services/userPause');

const oid = () => new mongoose.Types.ObjectId();

describe('Dashboard session persistence & multi-tab refresh tokens', () => {
  const userStore = new Map();

  beforeEach(() => {
    userStore.clear();
    User.updateOne = async (filter, update) => {
      const doc = userStore.get(String(filter._id));
      if (!doc) return { modifiedCount: 0 };
      if (filter.refreshToken && doc.refreshToken !== filter.refreshToken) {
        return { modifiedCount: 0 };
      }
      if (update.$set) {
        Object.assign(doc, update.$set);
      }
      if (update.$pull?.refreshTokens) {
        doc.refreshTokens = (doc.refreshTokens || []).filter((t) => t !== update.$pull.refreshTokens);
      }
      return { modifiedCount: 1 };
    };
  });

  test('issues 30d access token & 365d refresh token and keeps concurrent tab tokens valid', async () => {
    const uid = oid();
    const user = { _id: uid, email: 'owner@test.com', refreshToken: null, refreshTokens: [] };
    userStore.set(String(uid), user);

    const t1 = await issueDashboardTokens(user, { payloadExtra: { email: user.email } });
    const decodedAccess = jwt.verify(t1.accessToken, process.env.JWT_ACCESS_SECRET);
    const decodedRefresh = jwt.verify(t1.refreshToken, process.env.JWT_REFRESH_SECRET);

    const accessLifeDays = (decodedAccess.exp - decodedAccess.iat) / 86400;
    const refreshLifeDays = (decodedRefresh.exp - decodedRefresh.iat) / 86400;
    assert.ok(accessLifeDays >= 29, `Expected >=29d access TTL, got ${accessLifeDays}`);
    assert.ok(refreshLifeDays >= 364, `Expected >=364d refresh TTL, got ${refreshLifeDays}`);

    // Simulate concurrent tab/login issuing t2
    const t2 = await issueDashboardTokens(user);
    assert.equal(hasValidStoredRefreshToken(user, t1.refreshToken), true, 'First tab refresh token stays valid');
    assert.equal(hasValidStoredRefreshToken(user, t2.refreshToken), true, 'Second tab refresh token stays valid');

    // Explicit logout of one token revokes only that session
    await revokeDashboardRefreshToken(uid, t1.refreshToken);
    assert.equal(hasValidStoredRefreshToken(user, t1.refreshToken), false);
    assert.equal(hasValidStoredRefreshToken(user, t2.refreshToken), true);

    // Full logout revokes all
    await revokeDashboardRefreshToken(uid, null);
    assert.equal(hasValidStoredRefreshToken(user, t2.refreshToken), false);
  });

  test('preserves backward compatibility for existing single-refreshToken dashboard users', () => {
    const legacyUser = {
      _id: oid(),
      refreshToken: 'legacy_single_token',
      refreshTokens: undefined,
    };
    assert.equal(hasValidStoredRefreshToken(legacyUser, 'legacy_single_token'), true);
    assert.equal(hasValidStoredRefreshToken(legacyUser, 'wrong_token'), false);
  });
});

describe('Time-freezing pause / unpause system', () => {
  const deletedMongoSessionUserIds = [];
  const licenseUpdates = [];
  const redisSets = new Map();
  const redisKeys = new Map();

  const mockRedis = {
    async sMembers(k) { return Array.from(redisSets.get(k) || []); },
    async del(k) {
      const existed = redisKeys.delete(k) || redisSets.delete(k);
      return existed ? 1 : 0;
    },
  };

  beforeEach(() => {
    deletedMongoSessionUserIds.length = 0;
    licenseUpdates.length = 0;
    redisSets.clear();
    redisKeys.clear();

    Session.deleteMany = async (filter) => {
      const ids = filter?.userId?.$in || [];
      deletedMongoSessionUserIds.push(...ids.map(String));
      return { deletedCount: ids.length };
    };
    License.updateMany = async (filter, update) => {
      licenseUpdates.push({ filter, update });
      return { modifiedCount: 1 };
    };
  });

  test('freezes remaining time on pause and extends expiry forward on unpause + clears Redis/Mongo sessions', async () => {
    const appId = oid();
    const uid = oid();
    const t0 = new Date('2026-12-20T12:00:00.000Z').getTime();
    const remaining24h = 24 * 60 * 60 * 1000;
    const originalExpiry = new Date(t0 + remaining24h);

    const user = {
      _id: uid,
      applicationId: appId,
      paused: false,
      pausedAt: null,
      pausedRemainingMs: null,
      pausedExpiry: null,
      expiryDate: originalExpiry,
      async save() { return this; },
    };

    // Seed active Redis session
    const sessToken = 'tok_active_123';
    redisKeys.set(`sess:${sessToken}`, '1');
    redisSets.set(`user_sessions:${uid}:${appId}`, new Set([sessToken]));

    // 1. Pause at t0
    const pausedCount = await pauseUsers([user], mockRedis, t0);
    assert.equal(pausedCount, 1);
    assert.equal(user.paused, true);
    assert.equal(user.pausedAt.getTime(), t0);
    assert.equal(user.pausedRemainingMs, remaining24h);
    assert.ok(user.expiryDate.getTime() < t0, 'Active expiryDate must be moved into past while paused');
    assert.deepEqual(deletedMongoSessionUserIds, [String(uid)]);
    assert.equal(redisKeys.has(`sess:${sessToken}`), false);
    assert.equal(redisSets.has(`user_sessions:${uid}:${appId}`), false);

    // 2. Unpause 3 days later at t1 -> user must still get full 24h from t1
    const t1 = t0 + 3 * 24 * 60 * 60 * 1000;
    const unpausedCount = await unpauseUsers([user], t1);
    assert.equal(unpausedCount, 1);
    assert.equal(user.paused, false);
    assert.equal(user.pausedAt, null);
    assert.equal(user.pausedRemainingMs, null);
    assert.equal(user.pausedExpiry, null);
    assert.equal(user.expiryDate.getTime(), t1 + remaining24h);
    assert.equal(licenseUpdates.length, 2);
    assert.equal(licenseUpdates[0].update.$set.paused, true);
    assert.equal(licenseUpdates[1].update.$set.paused, false);
    assert.equal(licenseUpdates[1].update.$set.expiryDate.getTime(), t1 + remaining24h);
  });

  test('preserves Lifetime subscriptions across pause and unpause', async () => {
    const appId = oid();
    const uid = oid();
    const t0 = Date.now();
    const user = {
      _id: uid,
      applicationId: appId,
      paused: false,
      pausedAt: null,
      pausedRemainingMs: null,
      pausedExpiry: null,
      expiryDate: null,
      async save() { return this; },
    };

    await pauseUsers([user], mockRedis, t0);
    assert.equal(user.paused, true);
    assert.equal(user.pausedRemainingMs, null);
    assert.equal(user.pausedExpiry, null);

    await unpauseUsers([user], t0 + 500_000);
    assert.equal(user.paused, false);
    assert.equal(user.expiryDate, null);
  });

  test('keeps legacy pre-update paused users working cleanly without breaking', async () => {
    const appId = oid();
    const uid = oid();
    const legacyBackup = new Date('2027-01-10T00:00:00.000Z');
    const legacyUser = {
      _id: uid,
      applicationId: appId,
      paused: true,
      pausedExpiry: legacyBackup,
      expiryDate: new Date('2026-12-01T00:00:00.000Z'),
      async save() { return this; },
    };

    await unpauseUsers([legacyUser], Date.now());
    assert.equal(legacyUser.paused, false);
    assert.equal(legacyUser.expiryDate.getTime(), legacyBackup.getTime());
  });

  test('keeps already-expired users expired across pause and unpause', () => {
    const t0 = new Date('2026-12-20T12:00:00.000Z').getTime();
    const pastExpiry = new Date(t0 - 3600_000);
    assert.equal(computePausedRemainingMs(pastExpiry, t0), 0);

    const restored = computeRestoredExpiry({
      pausedRemainingMs: 0,
      pausedExpiry: pastExpiry,
    }, t0 + 86400_000);
    assert.equal(restored.getTime(), pastExpiry.getTime());
  });
});

describe('HTTP router integration for /api/auth/refresh & /api/users/:id/(un)pause', () => {
  test('POST /api/auth/refresh keeps concurrent tabs valid and PATCH /:id/pause -> /:id/unpause freezes & restores remaining expiry', async () => {
    const ownerId = oid();
    const appId = oid();
    const appUserId = oid();
    const ownerUser = {
      _id: ownerId,
      email: 'owner@example.com',
      ownerId: 'OWNER12345',
      refreshToken: null,
      refreshTokens: [],
    };
    const appDoc = {
      _id: appId,
      userId: ownerId,
      team: [],
      name: 'TEST APP',
    };
    const appUserDoc = {
      _id: appUserId,
      username: 'sub_user',
      applicationId: appDoc,
      paused: false,
      pausedAt: null,
      pausedRemainingMs: null,
      pausedExpiry: null,
      expiryDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      async save() { return this; },
    };

    const Application = require('../models/Application');
    const AppUser = require('../models/AppUser');
    const origUserFindById = User.findById;
    const origUserUpdateOne = User.updateOne;
    const origAppUserFindById = AppUser.findById;
    const origAppUserFind = AppUser.find;
    const origAppFindById = Application.findById;

    User.findById = (id) => {
      const matched = String(id) === String(ownerId) ? ownerUser : null;
      return {
        select() { return Promise.resolve(matched); },
        then(res, rej) { return Promise.resolve(matched).then(res, rej); },
      };
    };
    User.updateOne = async (filter, update) => {
      if (String(filter._id) !== String(ownerId)) return { modifiedCount: 0 };
      if (update.$set) Object.assign(ownerUser, update.$set);
      if (update.$pull?.refreshTokens) {
        ownerUser.refreshTokens = (ownerUser.refreshTokens || []).filter((t) => t !== update.$pull.refreshTokens);
      }
      return { modifiedCount: 1 };
    };
    AppUser.findById = (id) => ({
      populate() {
        return Promise.resolve(String(id) === String(appUserId) ? appUserDoc : null);
      },
    });
    AppUser.find = () => Promise.resolve([appUserDoc]);
    Application.findById = async (id) => (String(id) === String(appId) ? appDoc : null);
    Session.deleteMany = async () => ({ deletedCount: 0 });
    License.updateMany = async () => ({ modifiedCount: 0 });

    const authRouter = require('../routes/auth');
    const userRouter = require('../routes/user');
    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use((req, _res, next) => { req.cookies = {}; next(); });
    expressApp.use('/api/auth', authRouter);
    expressApp.use('/api/users', userRouter);

    const server = http.createServer(expressApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const callJson = (method, route, body, token = null) =>
      new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        if (data) headers['Content-Length'] = Buffer.byteLength(data);
        const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : {} }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
      });

    try {
      const initial = await issueDashboardTokens(ownerUser);
      // 1) Refresh from Tab 1 and then Tab 2 with SAME initial refreshToken -> BOTH succeed (no false 401 kickout)
      const r1 = await callJson('POST', '/api/auth/refresh', { refreshToken: initial.refreshToken });
      assert.equal(r1.status, 200);
      assert.ok(r1.json.accessToken && r1.json.refreshToken);

      const r2 = await callJson('POST', '/api/auth/refresh', { refreshToken: initial.refreshToken });
      assert.equal(r2.status, 200);

      // 2) Pause user via HTTP route -> freezes ~2 days remaining
      const pauseRes = await callJson('PATCH', `/api/users/${appUserId}/pause`, null, r1.json.accessToken);
      assert.equal(pauseRes.status, 200);
      assert.equal(appUserDoc.paused, true);
      assert.ok(appUserDoc.pausedRemainingMs > 47 * 3600_000 && appUserDoc.pausedRemainingMs <= 48 * 3600_000 + 5000);

      // 3) Bulk extend-time +24h while paused increases frozen remaining duration to ~72h
      const extRes = await callJson(
        'POST',
        `/api/users/application/${appId}/bulk`,
        { action: 'extend-time', userIds: [String(appUserId)], payload: { days: 1, hours: 0 } },
        r1.json.accessToken
      );
      assert.equal(extRes.status, 200);
      assert.ok(appUserDoc.pausedRemainingMs > 71 * 3600_000);

      // 4) Unpause via HTTP route -> restores ~72h forward from now
      const beforeUnpause = Date.now();
      const unpauseRes = await callJson('PATCH', `/api/users/${appUserId}/unpause`, null, r1.json.accessToken);
      assert.equal(unpauseRes.status, 200);
      assert.equal(appUserDoc.paused, false);
      assert.ok(appUserDoc.expiryDate.getTime() >= beforeUnpause + 71 * 3600_000);
    } finally {
      server.close();
      User.findById = origUserFindById;
      User.updateOne = origUserUpdateOne;
      AppUser.findById = origAppUserFindById;
      AppUser.find = origAppUserFind;
      Application.findById = origAppFindById;
    }
  });
});

describe('License upgrades: 4x4 format, mask prefix/wildcards, max-10, discord & 2-way sync', () => {
  test('License.generateKey returns 16-char 4x4 hex format by default and handles masks uniquely', () => {
    const defKey = License.generateKey();
    assert.match(defKey, /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/);
    assert.equal(defKey.length, 19);

    // Mask without # uses prefix + 2 unique 4-char blocks so multi-key generation works
    const pref1 = License.generateKey('Adarsh');
    const pref2 = License.generateKey('Adarsh');
    assert.match(pref1, /^ADARSH-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.match(pref2, /^ADARSH-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.notEqual(pref1, pref2);

    // Mask with # replaces wildcards in uppercase
    const wild = License.generateKey('AD-####-####');
    assert.match(wild, /^AD-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // Batch of 10 default keys are all distinct
    const batch = new Set(Array.from({ length: 10 }, () => License.generateKey()));
    assert.equal(batch.size, 10);
  });

  test('pauseUsers and unpauseUsers sync paused state and restored expiry onto linked License', async () => {
    const appId = oid();
    const userId = oid();
    const origUpdateMany = License.updateMany;
    const origDeleteMany = Session.deleteMany;
    const licenseUpdates = [];

    License.updateMany = async (filter, update) => {
      licenseUpdates.push({ filter, update });
      return { modifiedCount: 1 };
    };
    Session.deleteMany = async () => ({ deletedCount: 1 });

    const user = {
      _id: userId,
      applicationId: appId,
      paused: false,
      pausedAt: null,
      pausedRemainingMs: null,
      pausedExpiry: null,
      expiryDate: new Date(1_700_000_000_000 + 36 * 3600_000),
      async save() { return this; },
    };

    try {
      await pauseUsers([user], null, 1_700_000_000_000);
      assert.equal(licenseUpdates.length, 1);
      assert.deepEqual(licenseUpdates[0].update.$set, { paused: true });

      const unpauseTime = 1_700_050_000_000;
      await unpauseUsers([user], unpauseTime);
      assert.equal(licenseUpdates.length, 2);
      assert.equal(licenseUpdates[1].update.$set.paused, false);
      assert.equal(
        licenseUpdates[1].update.$set.expiryDate.getTime(),
        unpauseTime + 36 * 3600_000
      );
    } finally {
      License.updateMany = origUpdateMany;
      Session.deleteMany = origDeleteMany;
    }
  });

  test('HTTP /api/licenses/generate, /application search/status, /:id/reset-hwid, and /bulk-action work end-to-end', async () => {
    const ownerId = oid();
    const appId = oid();
    const userId = oid();
    const licId = oid();

    const ownerUser = {
      _id: ownerId,
      ownerId: 'OWNER12345',
      username: 'owner',
      email: 'owner@test.local',
      isActive: true,
      sessionVersion: 0,
      refreshTokens: [],
      async save() { return this; },
      plan: {
        name: 'enterprise',
        limits: { applications: -1, usersPerApp: -1, licensesPerApp: -1 },
        features: {},
      },
    };
    const appDoc = {
      _id: appId,
      userId: ownerId,
      team: [],
      name: 'COVER EXE',
    };
    const appUserDoc = {
      _id: userId,
      username: 'buyer_user',
      applicationId: appId,
      hwid: 'OLD-HWID-1234',
      paused: false,
      pausedAt: null,
      pausedRemainingMs: null,
      pausedExpiry: null,
      expiryDate: new Date(Date.now() + 2 * 86400_000),
      async resetHwid() { this.hwid = null; return this; },
      async save() { return this; },
    };

    const licenseDocs = [
      {
        _id: licId,
        key: '29D6-F96E-B6EE-A817-4147-003A-F7C2-8363', // Existing old 8-segment format stays valid
        applicationId: appDoc,
        used: true,
        usedBy: userId,
        revoked: false,
        blacklisted: false,
        paused: false,
        discord: 'adarsh_buyer#0001',
        note: 'vip',
        expiryUnit: 'days',
        expiryDuration: 2,
        expiryDate: appUserDoc.expiryDate,
        createdAt: new Date(),
        async save() { return this; },
      },
    ];

    const redisSets = new Map([[`user_sessions:${userId}:${appId}`, new Set(['tok-abc'])]]);
    const redisHashes = new Map([['sess:tok-abc', { hwid: 'OLD-HWID-1234', ip: '1.2.3.4' }]]);
    const mockRedis = {
      async get() { return null; },
      async del(k) { redisSets.delete(k); redisHashes.delete(k); return 1; },
      async sMembers(k) { return Array.from(redisSets.get(k) || []); },
      async hGetAll(k) { return redisHashes.get(k) || {}; },
      async hSet(k, f, v) { const h = redisHashes.get(k) || {}; h[f] = v; redisHashes.set(k, h); return 1; },
    };

    const Application = require('../models/Application');
    const AppUser = require('../models/AppUser');
    const redisCfg = require('../config/redis');

    const orig = {
      UserFindById: User.findById,
      UserUpdateOne: User.updateOne,
      AppFindById: Application.findById,
      AppUserFind: AppUser.find,
      AppUserFindById: AppUser.findById,
      AppUserUpdateMany: AppUser.updateMany,
      LicExists: License.exists,
      LicCreate: License.create,
      LicFind: License.find,
      LicCount: License.countDocuments,
      LicFindById: License.findById,
      LicUpdateMany: License.updateMany,
      SessDeleteMany: Session.deleteMany,
      GetRedisClient: redisCfg.getRedisClient,
    };

    User.findById = (id) => {
      const matched = String(id) === String(ownerId) ? ownerUser : null;
      const chain = {
        select() { return Promise.resolve(matched); },
        populate() { return Promise.resolve(matched); },
        then(res, rej) { return Promise.resolve(matched).then(res, rej); },
      };
      return chain;
    };
    User.updateOne = async (filter, update) => {
      if (String(filter._id) !== String(ownerId)) return { modifiedCount: 0 };
      if (update.$set) Object.assign(ownerUser, update.$set);
      return { modifiedCount: 1 };
    };
    Application.findById = async (id) => (String(id) === String(appId) ? appDoc : null);
    AppUser.find = (query = {}) => {
      const matches = [appUserDoc].filter((u) => {
        if (query._id?.$in) return query._id.$in.some((id) => String(id) === String(u._id));
        if (query.username?.$regex) return new RegExp(query.username.$regex, 'i').test(u.username);
        return true;
      });
      const chain = {
        select() { return chain; },
        lean() { return Promise.resolve(matches); },
        then(res, rej) { return Promise.resolve(matches).then(res, rej); },
      };
      return chain;
    };
    AppUser.findById = async (id) => (String(id?._id || id) === String(userId) ? appUserDoc : null);
    AppUser.updateMany = async (_filter, update) => {
      if (update.$set) Object.assign(appUserDoc, update.$set);
      return { modifiedCount: 1 };
    };
    License.exists = async ({ key }) => licenseDocs.some((l) => l.key === key) ? { _id: licId } : null;
    License.countDocuments = async () => licenseDocs.length;
    License.create = async (data) => {
      const doc = { _id: oid(), used: false, revoked: false, blacklisted: false, paused: false, createdAt: new Date(), ...data, async save() { return this; } };
      licenseDocs.push(doc);
      return doc;
    };
    License.find = (filter = {}) => {
      let rows = licenseDocs.filter((l) => {
        if (filter._id?.$in) return filter._id.$in.some((id) => String(id) === String(l._id));
        if (filter.$and) {
          for (const clause of filter.$and) {
            if (clause.paused === true && !l.paused) return false;
            if (clause.used === false && l.used) return false;
            if (clause.$or) {
              const hit = clause.$or.some((cond) => {
                if (cond.discord?.$regex) return new RegExp(cond.discord.$regex, 'i').test(l.discord || '');
                if (cond.key?.$regex) return new RegExp(cond.key.$regex, 'i').test(l.key || '');
                if (cond.note?.$regex) return new RegExp(cond.note.$regex, 'i').test(l.note || '');
                return false;
              });
              if (!hit) return false;
            }
          }
        }
        return true;
      });
      const chain = {
        select() { return chain; },
        populate() { return chain; },
        sort() { return chain; },
        skip() { return chain; },
        limit() { return chain; },
        lean() { return chain; },
        then(res, rej) { return Promise.resolve(rows).then(res, rej); },
      };
      return chain;
    };
    License.findById = (id) => ({
      populate() {
        return Promise.resolve(licenseDocs.find((l) => String(l._id) === String(id)) || null);
      },
    });
    License.updateMany = async (filter, update) => {
      for (const l of licenseDocs) {
        const matchIds = !filter._id?.$in || filter._id.$in.some((id) => String(id) === String(l._id));
        if (matchIds && update.$set) Object.assign(l, update.$set);
      }
      return { modifiedCount: 1 };
    };
    Session.deleteMany = async () => ({ deletedCount: 1 });
    redisCfg.getRedisClient = () => mockRedis;

    delete require.cache[require.resolve('../routes/license')];
    const licenseRouter = require('../routes/license');
    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use((req, _res, next) => { req.cookies = {}; next(); });
    expressApp.use('/api/licenses', licenseRouter);
    const server = http.createServer(expressApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const callJson = (method, route, body, token) =>
      new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
        if (data) headers['Content-Length'] = Buffer.byteLength(data);
        const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : {} }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
      });

    try {
      const tokens = await issueDashboardTokens(ownerUser);

      // 1) Reject >10 keys
      const tooMany = await callJson(
        'POST',
        '/api/licenses/generate',
        { applicationId: String(appId), count: 11, expiryUnit: 'days', expiryDuration: 7 },
        tokens.accessToken
      );
      assert.equal(tooMany.status, 400);

      // 2) Generate 5 keys with mask='Adarsh' and discord='buyer#9999'
      const gen = await callJson(
        'POST',
        '/api/licenses/generate',
        { applicationId: String(appId), count: 5, mask: 'Adarsh', discord: 'buyer#9999', expiryUnit: 'days', expiryDuration: 7 },
        tokens.accessToken
      );
      assert.equal(gen.status, 201);
      assert.equal(gen.json.licenses.length, 5);
      const uniqueKeys = new Set(gen.json.licenses.map((l) => l.key));
      assert.equal(uniqueKeys.size, 5);
      for (const l of gen.json.licenses) {
        assert.match(l.key, /^ADARSH-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        assert.equal(l.discord, 'buyer#9999');
      }

      // 3) Search licenses by discord handle & status=available
      const searchRes = await callJson(
        'GET',
        `/api/licenses/application/${appId}?search=buyer%239999&status=available&limit=10`,
        null,
        tokens.accessToken
      );
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.json.licenses.length, 5);

      // 4) Reset HWID directly from Licenses route clears Mongo HWID + Redis session
      const rHwid = await callJson('POST', `/api/licenses/${licId}/reset-hwid`, null, tokens.accessToken);
      assert.equal(rHwid.status, 200);
      assert.equal(appUserDoc.hwid, null);
      assert.equal(redisSets.size, 0);
      assert.equal(redisHashes.size, 0);

      // 5) Bulk pause -> extend-time -> unpause synced across License and AppUser
      const bPause = await callJson(
        'POST',
        '/api/licenses/bulk-action',
        { applicationId: String(appId), licenseIds: [String(licId)], action: 'pause' },
        tokens.accessToken
      );
      assert.equal(bPause.status, 200);
      assert.equal(licenseDocs[0].paused, true);
      assert.equal(appUserDoc.paused, true);
      assert.ok(appUserDoc.pausedRemainingMs > 47 * 3600_000);

      const bExtend = await callJson(
        'POST',
        '/api/licenses/bulk-action',
        { applicationId: String(appId), licenseIds: [String(licId)], action: 'extend-time', payload: { days: 1, hours: 0 } },
        tokens.accessToken
      );
      assert.equal(bExtend.status, 200);
      assert.ok(appUserDoc.pausedRemainingMs > 71 * 3600_000);

      const beforeUnpause = Date.now();
      const bUnpause = await callJson(
        'POST',
        '/api/licenses/bulk-action',
        { applicationId: String(appId), licenseIds: [String(licId)], action: 'unpause' },
        tokens.accessToken
      );
      assert.equal(bUnpause.status, 200);
      assert.equal(licenseDocs[0].paused, false);
      assert.equal(appUserDoc.paused, false);
      assert.ok(appUserDoc.expiryDate.getTime() >= beforeUnpause + 71 * 3600_000);
    } finally {
      server.close();
      User.findById = orig.UserFindById;
      User.updateOne = orig.UserUpdateOne;
      Application.findById = orig.AppFindById;
      AppUser.find = orig.AppUserFind;
      AppUser.findById = orig.AppUserFindById;
      AppUser.updateMany = orig.AppUserUpdateMany;
      License.exists = orig.LicExists;
      License.create = orig.LicCreate;
      License.find = orig.LicFind;
      License.countDocuments = orig.LicCount;
      License.findById = orig.LicFindById;
      License.updateMany = orig.LicUpdateMany;
      Session.deleteMany = orig.SessDeleteMany;
      redisCfg.getRedisClient = orig.GetRedisClient;
    }
  });
});
