const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const mongoose = require('mongoose');

const Application = require('../models/Application');
const AppUser = require('../models/AppUser');
const License = require('../models/License');
const DeviceBan = require('../models/DeviceBan');
const Config = require('../models/Config');
const redisMod = require('../config/redis');

// Mock Redis before requiring clientAuth router
const kv = new Map();
const hashes = new Map();
const sets = new Map();

const mockRedis = {
  async get(k) { return kv.has(k) ? kv.get(k) : null; },
  async setEx(k, _ttl, v) { kv.set(k, String(v)); return 'OK'; },
  async exists(k) { return kv.has(k) || hashes.has(k) ? 1 : 0; },
  async incr(k) {
    const next = Number(kv.get(k) || 0) + 1;
    kv.set(k, String(next));
    return next;
  },
  async expire() { return 1; },
  async hGetAll(k) { return hashes.has(k) ? { ...hashes.get(k) } : {}; },
  async del(k) { kv.delete(k); hashes.delete(k); sets.delete(k); return 1; },
  async sRem(k, v) { if (sets.has(k)) sets.get(k).delete(v); return 1; },
  async sMembers(k) { return sets.has(k) ? Array.from(sets.get(k)) : []; },
};

redisMod.getRedisClient = () => mockRedis;
Config.get = async () => false;

// Ephemeral Ed25519 keypair for testing /api/client/admin-device-ban without exposing real keys
const adminEdPair = crypto.generateKeyPairSync('ed25519');
const rawPub32 = adminEdPair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
process.env.ADMIN_DEVICE_BAN_ED25519_PUB_B64 = rawPub32.toString('base64');

const clientAuthRouter = require('../routes/clientAuth');

const APP_ID = new mongoose.Types.ObjectId();
const USER_ID = new mongoose.Types.ObjectId();
const APP_NAME = 'TEST APP';
const OWNER_ID = 'TestOwnerId1234';
const APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HWID = 'HWID-TEST-PC-00112233';
const SESSION_TOKEN = 'a'.repeat(64);

const pubKeyPem = fs.readFileSync(path.join(__dirname, '..', 'config', 'keys', 'public.pem'), 'utf8');

let mockApp;
let mockUser;
let mockBlacklisted;
let mockDeviceBanned;
let lastDeviceBanFilter;

const makeQuery = (val) => ({
  select() { return this; },
  lean: async () => val,
  then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
});

Application.findOne = () => makeQuery(mockApp);
AppUser.findById = () => makeQuery(mockUser);
License.exists = async () => (mockBlacklisted ? { _id: new mongoose.Types.ObjectId() } : null);
DeviceBan.exists = async (filter) => {
  lastDeviceBanFilter = filter;
  return mockDeviceBanned ? { _id: new mongoose.Types.ObjectId() } : null;
};

function postJson(port, body, sigOverride) {
  const ts = body.timestamp ?? String(Date.now());
  const nonce = body.nonce ?? crypto.randomBytes(12).toString('hex');
  const payload = {
    app_name: APP_NAME,
    owner_id: OWNER_ID,
    session_token: SESSION_TOKEN,
    hwid: HWID,
    timestamp: ts,
    nonce,
    ...body,
  };
  const sigInput = `S2S_VERIFY_V1|${payload.app_name}|${payload.owner_id}|${payload.timestamp}|${payload.nonce}|${payload.session_token}|${payload.hwid}`;
  const sig = sigOverride ?? crypto.createHmac('sha256', APP_SECRET).update(sigInput).digest('hex');

  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/client/s2s-verify',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          'X-S2S-Sig': sig,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data), nonce: payload.nonce }));
      }
    );
    req.on('error', reject);
    req.write(raw);
    req.end();
  });
}

describe('POST /api/client/s2s-verify live Cloudflare S2S verification', () => {
  let server;
  let port;

  beforeEach(async () => {
    kv.clear();
    hashes.clear();
    sets.clear();
    mockBlacklisted = false;
    mockDeviceBanned = false;
    mockApp = {
      _id: APP_ID,
      name: APP_NAME,
      ownerId: OWNER_ID,
      appSecret: APP_SECRET,
      status: 'active',
      hwidLock: true,
    };
    mockUser = {
      _id: USER_ID,
      username: 'legit_player',
      banned: false,
      paused: false,
      expiryDate: new Date(Date.now() + 86_400_000),
      hwid: HWID,
      hwidAffected: true,
      deviceId: 'dev_clean_1234567890',
      deviceSignals: [],
    };
    hashes.set(`sess:${SESSION_TOKEN}`, {
      userId: String(USER_ID),
      applicationId: String(APP_ID),
      hwid: HWID,
      ip: '1.2.3.4',
      lastHeartbeat: String(Date.now()),
    });

    if (!server) {
      const app = express();
      app.use(express.json());
      app.use('/api/client', clientAuthRouter);
      await new Promise((r) => {
        server = app.listen(0, '127.0.0.1', () => {
          port = server.address().port;
          r();
        });
      });
    }
  });

  test('returns RSA-2048 signed active=true for valid live session', async () => {
    const res = await postJson(port, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.active, true);
    assert.equal(res.body.username, 'legit_player');
    assert.ok(res.body.rsa_sig && res.body.signature);

    // Verify RSA-2048 signature exactly as Cloudflare Worker verifies it
    const { signature, rsa_sig, ...unsigned } = res.body;
    const verify = crypto.createVerify('SHA256');
    verify.update(JSON.stringify(unsigned) + res.nonce);
    assert.equal(verify.verify(pubKeyPem, rsa_sig, 'base64'), true);
  });

  test('rejects invalid HMAC signature and replayed nonces', async () => {
    const bad = await postJson(port, {}, '0'.repeat(64));
    assert.equal(bad.status, 401);
    assert.equal(bad.body.code, 'BAD_SIGNATURE');

    const fixedNonce = 'fixed_nonce_replay_test_1234';
    const first = await postJson(port, { nonce: fixedNonce });
    assert.equal(first.status, 200);
    const replay = await postJson(port, { nonce: fixedNonce });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.code, 'REPLAY');
  });

  test('immediately blocks banned, paused, force-closed, blacklisted, HWID-mismatched, device-banned, and timed-out sessions', async () => {
    mockUser.banned = true;
    mockUser.banMessage = 'Cracking detected';
    let r = await postJson(port, {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'USER_BANNED');
    assert.equal(hashes.has(`sess:${SESSION_TOKEN}`), false, 'Banned session must be purged from Redis');

    // Restore session and test paused
    mockUser.banned = false;
    mockUser.paused = true;
    hashes.set(`sess:${SESSION_TOKEN}`, { userId: String(USER_ID), applicationId: String(APP_ID), hwid: HWID, lastHeartbeat: String(Date.now()) });
    r = await postJson(port, {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'USER_PAUSED');

    // Force close
    mockUser.paused = false;
    hashes.set(`sess:${SESSION_TOKEN}`, { userId: String(USER_ID), applicationId: String(APP_ID), hwid: HWID, forceClose: 'true', lastHeartbeat: String(Date.now()) });
    r = await postJson(port, {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FORCE_CLOSED');

    // Heartbeat timeout (>90s)
    hashes.set(`sess:${SESSION_TOKEN}`, { userId: String(USER_ID), applicationId: String(APP_ID), hwid: HWID, lastHeartbeat: String(Date.now() - 95_000) });
    r = await postJson(port, {});
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'HEARTBEAT_TIMEOUT');

    // Blacklisted license
    mockBlacklisted = true;
    hashes.set(`sess:${SESSION_TOKEN}`, { userId: String(USER_ID), applicationId: String(APP_ID), hwid: HWID, lastHeartbeat: String(Date.now()) });
    r = await postJson(port, {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'LICENSE_REVOKED');

    // HWID mismatch
    mockBlacklisted = false;
    hashes.set(`sess:${SESSION_TOKEN}`, { userId: String(USER_ID), applicationId: String(APP_ID), hwid: HWID, lastHeartbeat: String(Date.now()) });
    r = await postJson(port, { hwid: 'OTHER-HWID-999999' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'HWID_MISMATCH');

    // Device ban (scoped strictly to application._id + legacy null records)
    mockDeviceBanned = true;
    lastDeviceBanFilter = null;
    r = await postJson(port, {});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'DEVICE_BANNED');
    assert.ok(lastDeviceBanFilter, 'DeviceBan.exists must be queried with per-app filter');
    assert.deepEqual(
      lastDeviceBanFilter.applicationId.$in.map((v) => (v ? String(v) : null)),
      [String(APP_ID), null],
      's2s-verify DeviceBan lookup must scope to current application._id (plus legacy null)'
    );
  });

  test('POST /api/client/admin-device-ban supports Ed25519 signed list/ban/unban with optional appName filter', async () => {
    const Session = require('../models/Session');
    const AuditLog = require('../models/AuditLog');
    const origAppUserFindOne = AppUser.findOne;
    const origDevBanFind = DeviceBan.find;
    const origDevBanUpsert = DeviceBan.findOneAndUpdate;
    const origDevBanDeleteMany = DeviceBan.deleteMany;
    const origSessionDeleteMany = Session.deleteMany;
    const origAuditCreate = AuditLog.create;

    const OTHER_APP_ID = new mongoose.Types.ObjectId();
    const adminBanStore = [
      {
        _id: new mongoose.Types.ObjectId(),
        applicationId: OTHER_APP_ID,
        deviceId: 'dev_other_app_999999999',
        signals: ['mb:999999999999'],
        username: 'other_app_user',
        reason: 'Other app ban',
        createdAt: new Date(),
      },
    ];

    AppUser.findOne = (filter) =>
      makeQuery(
        String(filter.applicationId) === String(APP_ID)
          ? {
              _id: USER_ID,
              username: 'legit_player',
              applicationId: APP_ID,
              deviceId: 'dev_clean_1234567890',
              deviceSignals: ['mb:1234567890ab', 'disk:abcdef123456'],
            }
          : null
      );

    DeviceBan.find = (filter = {}) => {
      const filtered = adminBanStore.filter((b) =>
        filter.applicationId ? String(b.applicationId) === String(filter.applicationId) : true
      );
      return {
        sort() { return this; },
        limit() { return this; },
        select() { return this; },
        lean: async () => filtered.map((x) => ({ ...x })),
      };
    };

    DeviceBan.findOneAndUpdate = async (filter, update) => {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        applicationId: filter.applicationId,
        deviceId: filter.deviceId,
        signals: update.$addToSet?.signals?.$each || [],
        ...(update.$set || {}),
        createdAt: new Date(),
      };
      adminBanStore.push(doc);
      return doc;
    };

    DeviceBan.deleteMany = async (filter) => {
      const ids = new Set((filter._id?.$in || []).map(String));
      for (let i = adminBanStore.length - 1; i >= 0; i--) {
        if (ids.has(String(adminBanStore[i]._id))) adminBanStore.splice(i, 1);
      }
      return { deletedCount: ids.size };
    };

    Session.deleteMany = async () => ({ deletedCount: 1 });
    AuditLog.create = async () => ({});

    const postAdmin = (body) => {
      const tsRaw = String(Date.now());
      const nonce = crypto.randomBytes(12).toString('hex');
      const cleanAction = String(body.action || 'list').trim().toLowerCase();
      const cleanTarget = String(body.deviceId || '').trim().toLowerCase();
      const cleanUser = String(body.username || '').trim();
      const canonical = `ADARSH_DEVBAN_ADMIN_V1|${cleanAction}|${cleanTarget}|${cleanUser}|${tsRaw}|${nonce}`;
      const sigB64 = crypto.sign(null, Buffer.from(canonical, 'utf8'), adminEdPair.privateKey).toString('base64');
      const raw = JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/client/admin-device-ban',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(raw),
              'x-admin-ts': tsRaw,
              'x-admin-nonce': nonce,
              'x-admin-ed-sig': sigB64,
            },
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on('error', reject);
        req.write(raw);
        req.end();
      });
    };

    try {
      // 1) List scoped by appName -> excludes OTHER_APP_ID ban
      const listBefore = await postAdmin({ action: 'list', appName: APP_NAME });
      assert.equal(listBefore.status, 200);
      assert.equal(listBefore.body.count, 0);

      // 2) Ban by username scoped to appName
      const banRes = await postAdmin({
        action: 'ban',
        username: 'legit_player',
        appName: APP_NAME,
        reason: 'Ed25519 admin ban test',
      });
      assert.equal(banRes.status, 200);
      assert.equal(String(banRes.body.ban.applicationId), String(APP_ID));
      assert.equal(banRes.body.ban.deviceId, 'dev_clean_1234567890');

      const listAfterBan = await postAdmin({ action: 'list', appName: APP_NAME });
      assert.equal(listAfterBan.body.count, 1);

      // 3) Unban scoped to appName leaves OTHER_APP_ID ban intact
      const unbanRes = await postAdmin({
        action: 'unban',
        deviceId: 'dev_clean_1234567890',
        appName: APP_NAME,
      });
      assert.equal(unbanRes.status, 200);
      assert.equal(unbanRes.body.removedCount, 1);
      assert.equal(adminBanStore.length, 1);
      assert.equal(String(adminBanStore[0].applicationId), String(OTHER_APP_ID));
    } finally {
      AppUser.findOne = origAppUserFindOne;
      DeviceBan.find = origDevBanFind;
      DeviceBan.findOneAndUpdate = origDevBanUpsert;
      DeviceBan.deleteMany = origDevBanDeleteMany;
      Session.deleteMany = origSessionDeleteMany;
      AuditLog.create = origAuditCreate;
      server.close();
    }
  });
});
