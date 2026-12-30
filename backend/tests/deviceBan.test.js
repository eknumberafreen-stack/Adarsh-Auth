const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-jwt-secret-per-app-device-ban-32chars!';

const DeviceBan = require('../models/DeviceBan');
const Application = require('../models/Application');
const AppUser = require('../models/AppUser');
const Session = require('../models/Session');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const redisCfg = require('../config/redis');
const {
  checkDeviceBan,
  banDeviceRecord,
  clearDeviceBanCache,
  clearFailedLoginDeviceCounter,
  recordFailedLoginAndMaybeBanDevice,
  normalizeDeviceId,
  normalizeDeviceSignals,
} = require('../middleware/deviceBan');

const makeMockRedis = () => {
  const kv = new Map();
  const sets = new Map();
  const hashes = new Map();
  return {
    kv,
    sets,
    hashes,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async setEx(k, _ttl, v) { kv.set(k, String(v)); return 'OK'; },
    async incr(k) {
      const next = Number(kv.get(k) || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    async expire() { return 1; },
    async del(k) {
      const existed = kv.delete(k) || sets.delete(k) || hashes.delete(k);
      return existed ? 1 : 0;
    },
    async sAdd(k, v) {
      if (!sets.has(k)) sets.set(k, new Set());
      sets.get(k).add(String(v));
      return 1;
    },
    async sMembers(k) {
      return sets.has(k) ? Array.from(sets.get(k)) : [];
    },
    async hSet(k, obj) {
      hashes.set(k, { ...(hashes.get(k) || {}), ...obj });
      return 1;
    },
  };
};

const sameAppId = (a, b) => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return String(a) === String(b);
};

const matchesFilter = (doc, filter = {}) => {
  if (filter.$or && !filter.$or.some((clause) => matchesFilter(doc, clause))) {
    return false;
  }
  if ('applicationId' in filter) {
    const appCond = filter.applicationId;
    if (appCond && typeof appCond === 'object' && Array.isArray(appCond.$in)) {
      if (!appCond.$in.some((candidate) => sameAppId(doc.applicationId, candidate))) {
        return false;
      }
    } else if (!sameAppId(doc.applicationId, appCond)) {
      return false;
    }
  }
  if (filter.deviceId && doc.deviceId !== filter.deviceId) return false;
  if (filter.signals) {
    const docSigs = doc.signals || [];
    if (typeof filter.signals === 'string') {
      if (!docSigs.includes(filter.signals)) return false;
    } else if (Array.isArray(filter.signals.$in)) {
      if (!docSigs.some((s) => filter.signals.$in.includes(s))) return false;
    }
  }
  return true;
};

describe('Per-Application Hardware Device Ban System', () => {
  let banStore;
  let redis;
  const origGetRedis = redisCfg.getRedisClient;
  const origFindOne = DeviceBan.findOne;
  const origFind = DeviceBan.find;
  const origFindOneAndUpdate = DeviceBan.findOneAndUpdate;
  const origDeleteOne = DeviceBan.deleteOne;
  const origDeleteMany = DeviceBan.deleteMany;
  const origAuditCreate = AuditLog.create;

  const APP_COVER_ID = new mongoose.Types.ObjectId();
  const APP_AYUSH_ID = new mongoose.Types.ObjectId();

  beforeEach(() => {
    banStore = [];
    redis = makeMockRedis();
    redisCfg.getRedisClient = () => redis;

    DeviceBan.findOne = (filter) => {
      const found = banStore.find((d) => matchesFilter(d, filter)) || null;
      return {
        select() { return this; },
        lean: async () => (found ? { ...found } : null),
      };
    };

    DeviceBan.find = (filter = {}) => {
      const list = banStore.filter((d) => matchesFilter(d, filter));
      return {
        select() { return this; },
        sort() { return this; },
        lean: async () => list.map((d) => ({ ...d })),
      };
    };

    DeviceBan.findOneAndUpdate = async (filter, update) => {
      let doc = banStore.find(
        (d) => sameAppId(d.applicationId, filter.applicationId) && d.deviceId === filter.deviceId
      );
      if (!doc) {
        doc = {
          _id: new mongoose.Types.ObjectId(),
          applicationId: filter.applicationId ?? null,
          deviceId: filter.deviceId,
          signals: [],
          createdAt: new Date(),
        };
        banStore.push(doc);
      }
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$addToSet?.signals?.$each) {
        doc.signals = Array.from(new Set([...(doc.signals || []), ...update.$addToSet.signals.$each]));
      }
      return doc;
    };

    DeviceBan.deleteOne = async (filter) => {
      const idx = banStore.findIndex((d) => matchesFilter(d, filter));
      if (idx >= 0) {
        banStore.splice(idx, 1);
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    };

    DeviceBan.deleteMany = async (filter) => {
      const before = banStore.length;
      banStore = banStore.filter((d) => !matchesFilter(d, filter));
      return { deletedCount: before - banStore.length };
    };

    AuditLog.create = async () => ({});
  });

  afterEach(() => {
    redisCfg.getRedisClient = origGetRedis;
    DeviceBan.findOne = origFindOne;
    DeviceBan.find = origFind;
    DeviceBan.findOneAndUpdate = origFindOneAndUpdate;
    DeviceBan.deleteOne = origDeleteOne;
    DeviceBan.deleteMany = origDeleteMany;
    AuditLog.create = origAuditCreate;
  });

  const runMiddleware = (appId, clientBody, ip = '1.2.3.4') =>
    new Promise((resolve) => {
      const req = {
        clientBody,
        clientIp: ip,
        originalUrl: '/api/client/login',
        application: appId ? { _id: appId } : undefined,
      };
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(data) { this.body = data; resolve({ nextCalled: false, status: this.statusCode, body: this.body, req }); },
      };
      checkDeviceBan(req, res, () => resolve({ nextCalled: true, status: 200, req }));
    });

  test('schema enforces compound unique index { applicationId: 1, deviceId: 1 } and drops global unique deviceId', () => {
    const indexes = DeviceBan.schema.indexes();
    const hasCompoundUnique = indexes.some(
      ([fields, opts]) => fields.applicationId === 1 && fields.deviceId === 1 && opts?.unique === true
    );
    const hasGlobalDeviceUnique = indexes.some(
      ([fields, opts]) => Object.keys(fields).length === 1 && fields.deviceId === 1 && opts?.unique === true
    );
    assert.equal(hasCompoundUnique, true, 'Must define compound unique { applicationId: 1, deviceId: 1 } index');
    assert.equal(hasGlobalDeviceUnique, false, 'Must NOT have global unique index on deviceId');
    assert.notEqual(DeviceBan.schema.path('deviceId').options.unique, true);
  });

  test('normalize helpers strictly exclude cpu: signals and enforce caps', () => {
    assert.equal(normalizeDeviceId('  AB12CD34EF56  '), 'ab12cd34ef56');
    assert.equal(normalizeDeviceId('short'), null);
    assert.deepEqual(
      normalizeDeviceSignals([
        'MB:111111111111',
        'mb:111111111111',
        'cpu:999999999999',
        'CPU:abcdefabcdef',
        'bad',
        'disk:222222222222',
        'mac:333333333333',
      ]),
      ['mb:111111111111', 'disk:222222222222', 'mac:333333333333']
    );
    assert.deepEqual(
      normalizeDeviceSignals('mb:aaaaaaaaaaaa,cpu:cccccccccccc,disk:bbbbbbbbbbbb'),
      ['mb:aaaaaaaaaaaa', 'disk:bbbbbbbbbbbb']
    );
  });

  test('legacy clients without deviceId/deviceSignals pass through cleanly (zero lockout)', async () => {
    const r = await runMiddleware(APP_COVER_ID, { username: 'old_user', hwid: 'legacy_hwid_1234' });
    assert.equal(r.nextCalled, true);
  });

  test('strictly isolates bans per application while surviving Windows reset, VPN & new key in the banned app', async () => {
    const origMb = 'mb:1111111111111111';
    const origDisk = 'disk:2222222222222222';
    const origMac = 'mac:3333333333333333';
    const origDevice = 'dev_master_aaaaaaaaaaaaaaaa';

    // Ban physical PC ONLY in COVER EXE
    const savedCoverBan = await banDeviceRecord({
      applicationId: APP_COVER_ID,
      deviceId: origDevice,
      signals: [origMb, origDisk, origMac],
      username: 'cheater_cover',
      reason: 'Cheat crack attempt',
      redis,
    });
    assert.ok(savedCoverBan);
    assert.equal(banStore.length, 1);
    assert.equal(redis.kv.get(`devban:${APP_COVER_ID}:${origDevice}`), 'banned');
    assert.equal(redis.kv.get(`devban:${APP_AYUSH_ID}:${origDevice}`), undefined);

    // 1) COVER EXE: Same device, new IP/VPN, new username -> BLOCKED
    const coverBlocked1 = await runMiddleware(APP_COVER_ID, {
      device_id: origDevice,
      device_signals: `${origMb},${origDisk},${origMac}`,
      username: 'brand_new_account',
    }, '9.9.9.9');
    assert.equal(coverBlocked1.nextCalled, false);
    assert.equal(coverBlocked1.status, 403);
    assert.equal(coverBlocked1.body.deviceBanned, true);

    // 2) COVER EXE: Full Windows reset + new disk + new master deviceId, SAME motherboard SMBIOS -> BLOCKED
    const coverBlockedReset = await runMiddleware(APP_COVER_ID, {
      device_id: 'dev_after_reset_bbbbbbbb',
      device_signals: [origMb, 'disk:9999999999999999'],
      key: 'NEWLY-BOUGHT-LICENSE-KEY',
    }, '5.5.5.5');
    assert.equal(coverBlockedReset.nextCalled, false);
    assert.equal(coverBlockedReset.status, 403);
    assert.equal(coverBlockedReset.body.deviceBanned, true);

    // 3) AYUSH 999 (different application): EXACT SAME banned PC + anchors -> 100% ALLOWED!
    const ayushAllowed = await runMiddleware(APP_AYUSH_ID, {
      device_id: origDevice,
      device_signals: [origMb, origDisk, origMac],
      username: 'legit_in_ayush',
    }, '9.9.9.9');
    assert.equal(ayushAllowed.nextCalled, true, 'Device ban in COVER EXE must NEVER block AYUSH 999');

    // 4) Unban in COVER EXE -> COVER EXE allows again
    await DeviceBan.deleteOne({ applicationId: APP_COVER_ID, deviceId: origDevice });
    await clearDeviceBanCache(redis, [savedCoverBan], APP_COVER_ID);
    const coverAfterUnban = await runMiddleware(APP_COVER_ID, {
      device_id: origDevice,
      device_signals: [origMb, origDisk, origMac],
    });
    assert.equal(coverAfterUnban.nextCalled, true);
  });

  test('5-fail auto device ban and fail counters are strictly isolated per application', async () => {
    const testMb = 'mb:5555555555555555';
    const testDisk = 'disk:6666666666666666';

    // 5 consecutive failed logins in COVER EXE (even across Windows reset changing deviceId after fail #3)
    for (let i = 1; i <= 4; i++) {
      const resFail = await recordFailedLoginAndMaybeBanDevice({
        applicationId: APP_COVER_ID,
        deviceId: i <= 3 ? 'dev_brute_before_reset' : 'dev_brute_after_reset',
        signals: [testMb, testDisk],
        username: 'brute_user',
        reason: 'wrong_password',
        redis,
      });
      assert.equal(resFail.autoBanned, false);
      assert.equal(resFail.count, i);
    }

    const fifth = await recordFailedLoginAndMaybeBanDevice({
      applicationId: APP_COVER_ID,
      deviceId: 'dev_brute_after_reset',
      signals: [testMb, testDisk],
      username: 'brute_user',
      reason: 'wrong_password',
      redis,
    });
    assert.equal(fifth.autoBanned, true);
    assert.equal(fifth.count, 5);

    // Blocked in COVER EXE
    const blockedCover = await runMiddleware(APP_COVER_ID, {
      device_id: 'brand_new_windows_id_999',
      device_signals: [testMb, 'disk:0000000000000000'],
    });
    assert.equal(blockedCover.nextCalled, false);
    assert.equal(blockedCover.status, 403);

    // Still 100% allowed in AYUSH 999 with clean 0 fail counter
    const allowedAyush = await runMiddleware(APP_AYUSH_ID, {
      device_id: 'dev_brute_after_reset',
      device_signals: [testMb, testDisk],
    });
    assert.equal(allowedAyush.nextCalled, true);

    const ayushSingleTypo = await recordFailedLoginAndMaybeBanDevice({
      applicationId: APP_AYUSH_ID,
      deviceId: 'dev_brute_after_reset',
      signals: [testMb, testDisk],
      username: 'ayush_user',
      reason: 'wrong_password',
      redis,
    });
    assert.equal(ayushSingleTypo.count, 1);
    assert.equal(ayushSingleTypo.autoBanned, false);
  });

  test('Dashboard /api/users/device-bans routes scope per app, ban by Username (killing Redis sessions), and reset fail counters on unban', async () => {
    const origUserFindById = User.findById;
    const origAppFindById = Application.findById;
    const origAppUserFindOne = AppUser.findOne;
    const origSessionDeleteMany = Session.deleteMany;

    const ownerId = new mongoose.Types.ObjectId();
    const token = jwt.sign({ userId: String(ownerId) }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' });

    const appsById = new Map([
      [String(APP_COVER_ID), { _id: APP_COVER_ID, name: 'COVER EXE', userId: ownerId, team: [] }],
      [String(APP_AYUSH_ID), { _id: APP_AYUSH_ID, name: 'AYUSH 999', userId: ownerId, team: [] }],
    ]);

    const coverPlayerId = new mongoose.Types.ObjectId();
    const legacyPlayerId = new mongoose.Types.ObjectId();
    const mockUsers = [
      {
        _id: coverPlayerId,
        applicationId: APP_COVER_ID,
        username: '1', // 1-char username supported
        deviceId: 'dev_cover_player_998877665544',
        deviceSignals: ['mb:aaaa1111bbbb2222', 'disk:cccc3333dddd4444', 'mac:eeee5555ffff6666'],
      },
      {
        _id: legacyPlayerId,
        applicationId: APP_COVER_ID,
        username: 'legacy_no_fp',
        deviceId: null,
        deviceSignals: [],
      },
    ];

    let deletedSessionUserIds = [];

    User.findById = () => ({
      select: async () => ({ _id: ownerId, ownerId: 'TestOwner1', isSuspended: false }),
    });
    Application.findById = async (id) => appsById.get(String(id)) || null;
    AppUser.findOne = (filter) => ({
      select() { return this; },
      lean: async () => {
        return mockUsers.find((u) => {
          if (!sameAppId(u.applicationId, filter.applicationId)) return false;
          if (filter.username instanceof RegExp && !filter.username.test(u.username)) return false;
          if (filter.deviceId && u.deviceId !== filter.deviceId) return false;
          return true;
        }) || null;
      },
    });
    Session.deleteMany = async (filter) => {
      deletedSessionUserIds.push(String(filter.userId));
      return { deletedCount: 1 };
    };

    // Seed active Redis session + 3 prior failed logins for user '1'
    const sessToken = 'sess_active_token_cover_player';
    await redis.sAdd(`user_sessions:${coverPlayerId}:${APP_COVER_ID}`, sessToken);
    await redis.hSet(`sess:${sessToken}`, { userId: String(coverPlayerId) });
    for (let i = 0; i < 3; i++) {
      await recordFailedLoginAndMaybeBanDevice({
        applicationId: APP_COVER_ID,
        deviceId: mockUsers[0].deviceId,
        signals: mockUsers[0].deviceSignals,
        username: '1',
        reason: 'wrong_password',
        redis,
      });
    }

    // Also seed a ban in AYUSH 999 to verify per-app isolation in GET and DELETE
    await banDeviceRecord({
      applicationId: APP_AYUSH_ID,
      deviceId: 'dev_ayush_only_ban_12345678',
      signals: ['mb:9999888877776666'],
      username: 'ayush_cheater',
      reason: 'Ayush ban',
      redis,
    });

    const userRouter = require('../routes/user');
    const app = express();
    app.use(express.json());
    app.use('/api/users', userRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    const callApi = (method, urlPath, body) =>
      new Promise((resolve, reject) => {
        const raw = body ? JSON.stringify(body) : '';
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              ...(raw ? { 'Content-Length': Buffer.byteLength(raw) } : {}),
            },
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
      });

    try {
      // 1) Initially COVER EXE has 0 device bans (AYUSH 999 ban does NOT leak into COVER EXE)
      const listEmpty = await callApi('GET', `/api/users/device-bans?applicationId=${APP_COVER_ID}`);
      assert.equal(listEmpty.status, 200);
      assert.equal(listEmpty.body.bans.length, 0);

      // 2) Banning a user without recorded hardware fingerprint returns clear 400 error
      const noFpRes = await callApi('POST', '/api/users/device-bans', {
        applicationId: String(APP_COVER_ID),
        target: 'legacy_no_fp',
        reason: 'Test',
      });
      assert.equal(noFpRes.status, 400);
      assert.match(noFpRes.body.error, /has not logged in with a hardware-fingerprint client yet/i);

      // 3) Ban by Username ('1') in COVER EXE -> pulls deviceId + mb/disk/mac signals & purges Redis session!
      const banByUser = await callApi('POST', '/api/users/device-bans', {
        applicationId: String(APP_COVER_ID),
        target: '1',
        reason: 'Manual username device ban',
      });
      assert.equal(banByUser.status, 200);
      assert.equal(banByUser.body.ban.deviceId, 'dev_cover_player_998877665544');
      assert.deepEqual(banByUser.body.ban.signals, [
        'mb:aaaa1111bbbb2222',
        'disk:cccc3333dddd4444',
        'mac:eeee5555ffff6666',
      ]);
      assert.equal(deletedSessionUserIds.includes(String(coverPlayerId)), true);
      assert.equal(redis.hashes.has(`sess:${sessToken}`), false, 'Active Redis session must be deleted immediately');

      // 4) GET for COVER EXE shows 1 ban; GET for AYUSH 999 shows its own 1 ban
      const listCover = await callApi('GET', `/api/users/device-bans?applicationId=${APP_COVER_ID}`);
      assert.equal(listCover.body.bans.length, 1);
      assert.equal(listCover.body.bans[0].username, '1');

      const listAyush = await callApi('GET', `/api/users/device-bans?applicationId=${APP_AYUSH_ID}`);
      assert.equal(listAyush.body.bans.length, 1);
      assert.equal(listAyush.body.bans[0].username, 'ayush_cheater');

      // 5) Unbanning in COVER EXE removes ban cache AND resets Redis failed-login counters back to 0, leaving AYUSH 999 untouched
      const unbanRes = await callApi(
        'DELETE',
        `/api/users/device-bans/${encodeURIComponent('dev_cover_player_998877665544')}?applicationId=${APP_COVER_ID}`
      );
      assert.equal(unbanRes.status, 200);

      const nextFailAfterUnban = await recordFailedLoginAndMaybeBanDevice({
        applicationId: APP_COVER_ID,
        deviceId: mockUsers[0].deviceId,
        signals: mockUsers[0].deviceSignals,
        username: '1',
        reason: 'wrong_password',
        redis,
      });
      assert.equal(nextFailAfterUnban.count, 1, 'Unbanned device must start clean at fail count 1 (not 4)');

      const listAyushStillThere = await callApi('GET', `/api/users/device-bans?applicationId=${APP_AYUSH_ID}`);
      assert.equal(listAyushStillThere.body.bans.length, 1, 'Unbanning in COVER EXE must not affect AYUSH 999');
    } finally {
      server.close();
      User.findById = origUserFindById;
      Application.findById = origAppFindById;
      AppUser.findOne = origAppUserFindOne;
      Session.deleteMany = origSessionDeleteMany;
    }
  });
});
