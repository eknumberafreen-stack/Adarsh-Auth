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
    assert.equal(licenseUpdates.length, 1);
    assert.equal(licenseUpdates[0].update.$set.expiryDate.getTime(), t1 + remaining24h);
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
