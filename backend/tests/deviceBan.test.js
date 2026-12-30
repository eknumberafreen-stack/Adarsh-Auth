const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const DeviceBan = require('../models/DeviceBan');
const AuditLog = require('../models/AuditLog');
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
  return {
    kv,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async setEx(k, _ttl, v) { kv.set(k, String(v)); return 'OK'; },
    async incr(k) {
      const next = Number(kv.get(k) || 0) + 1;
      kv.set(k, String(next));
      return next;
    },
    async expire() { return 1; },
    async del(k) { return kv.delete(k) ? 1 : 0; },
  };
};

describe('Device Ban system (survives Windows reset, VPN, new account & new key)', () => {
  let banStore;
  let redis;
  const origFindOne = DeviceBan.findOne;
  const origFindOneAndUpdate = DeviceBan.findOneAndUpdate;
  const origAuditCreate = AuditLog.create;

  beforeEach(() => {
    banStore = [];
    redis = makeMockRedis();

    const matches = (doc, filter) => {
      if (filter.$or) return filter.$or.some((c) => matches(doc, c));
      if (filter.deviceId && doc.deviceId !== filter.deviceId) return false;
      if (filter.signals?.$in) {
        return (doc.signals || []).some((s) => filter.signals.$in.includes(s));
      }
      return true;
    };

    DeviceBan.findOne = (filter) => ({
      lean: async () => banStore.find((d) => matches(d, filter)) || null,
    });
    DeviceBan.findOneAndUpdate = async (filter, update) => {
      let doc = banStore.find((d) => d.deviceId === filter.deviceId);
      if (!doc) {
        doc = { _id: new mongoose.Types.ObjectId(), deviceId: filter.deviceId, signals: [], createdAt: new Date() };
        banStore.push(doc);
      }
      if (update.$set) Object.assign(doc, update.$set);
      if (update.$addToSet?.signals?.$each) {
        doc.signals = Array.from(new Set([...(doc.signals || []), ...update.$addToSet.signals.$each]));
      }
      return doc;
    };
    AuditLog.create = async () => ({});
  });

  const runMiddleware = (clientBody, ip = '1.2.3.4') =>
    new Promise((resolve) => {
      const req = { clientBody, clientIp: ip, originalUrl: '/api/client/login', application: { _id: new mongoose.Types.ObjectId() } };
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(data) { this.body = data; resolve({ nextCalled: false, status: this.statusCode, body: this.body, req }); },
      };
      checkDeviceBan(req, res, () => resolve({ nextCalled: true, status: 200, req }));
    });

  test('normalize helpers filter junk and enforce caps', () => {
    assert.equal(normalizeDeviceId('  AB12CD34EF56  '), 'ab12cd34ef56');
    assert.equal(normalizeDeviceId('short'), null);
    assert.deepEqual(
      normalizeDeviceSignals(['MB:111111111111', 'mb:111111111111', 'cpu:999999999999', 'bad', 'disk:222222222222']),
      ['mb:111111111111', 'disk:222222222222']
    );
    assert.deepEqual(
      normalizeDeviceSignals('mb:aaaaaaaaaaaa,disk:bbbbbbbbbbbb'),
      ['mb:aaaaaaaaaaaa', 'disk:bbbbbbbbbbbb']
    );
  });

  test('legacy clients without deviceId/deviceSignals pass through cleanly (zero lockout)', async () => {
    const redisCfg = require('../config/redis');
    const origGetRedis = redisCfg.getRedisClient;
    redisCfg.getRedisClient = () => redis;
    try {
      const r = await runMiddleware({ username: 'old_user', hwid: 'legacy_hwid_1234' });
      assert.equal(r.nextCalled, true);
    } finally {
      redisCfg.getRedisClient = origGetRedis;
    }
  });

  test('bans by master deviceId AND by individual hardware anchors after Windows reset / VPN / new key', async () => {
    const redisCfg = require('../config/redis');
    const origGetRedis = redisCfg.getRedisClient;
    redisCfg.getRedisClient = () => redis;
    try {
      const origMb = 'mb:1111111111111111';
      const origDisk = 'disk:2222222222222222';
      const origDevice = 'dev_master_aaaaaaaaaaaaaaaa';

      // Ban original PC
      const saved = await banDeviceRecord({
        deviceId: origDevice,
        signals: [origMb, origDisk],
        username: 'cheater',
        reason: 'Cheat crack attempt',
        redis,
      });
      assert.ok(saved);
      assert.equal(banStore.length, 1);

      // 1) Same device, new IP/VPN, new username -> BLOCKED
      const r1 = await runMiddleware({
        device_id: origDevice,
        device_signals: `${origMb},${origDisk}`,
        username: 'brand_new_account',
      }, '9.9.9.9');
      assert.equal(r1.nextCalled, false);
      assert.equal(r1.status, 403);
      assert.equal(r1.body.deviceBanned, true);

      // 2) Full Windows reset + changed disk + brand-new master deviceId, SAME motherboard SMBIOS -> BLOCKED
      const r2 = await runMiddleware({
        device_id: 'dev_after_reset_bbbbbbbb',
        device_signals: [origMb, 'disk:9999999999999999'],
        key: 'NEWLY-BOUGHT-LICENSE-KEY',
      }, '5.5.5.5');
      assert.equal(r2.nextCalled, false);
      assert.equal(r2.status, 403);
      assert.equal(r2.body.deviceBanned, true);

      // 3) Completely different legitimate PC -> ALLOWED
      const r3 = await runMiddleware({
        device_id: 'legit_pc_cccccccccccccccc',
        device_signals: ['mb:7777777777777777', 'disk:8888888888888888'],
      }, '5.5.5.5');
      assert.equal(r3.nextCalled, true);

      // 4) Unban + clear Redis cache -> previously banned PC is allowed again
      banStore.length = 0;
      await clearDeviceBanCache(redis, [saved]);
      const r4 = await runMiddleware({
        device_id: origDevice,
        device_signals: [origMb, origDisk],
      });
      assert.equal(r4.nextCalled, true);

      // 5) 5 failed logins auto-ban permanently across anchors (even if Windows reset changes deviceId mid-way),
      //    and successful login resets the counter cleanly.
      const testMb = 'mb:5555555555555555';
      const testDisk = 'disk:6666666666666666';
      for (let i = 1; i <= 3; i++) {
        const resFail = await recordFailedLoginAndMaybeBanDevice({
          deviceId: 'dev_reset_test_11111111',
          signals: [testMb, testDisk],
          username: 'brute_user',
          reason: 'wrong_password',
          redis,
        });
        assert.equal(resFail.autoBanned, false);
        assert.equal(resFail.count, i);
      }
      // Successful login resets counter back to 0
      await clearFailedLoginDeviceCounter({ deviceId: 'dev_reset_test_11111111', signals: [testMb, testDisk], redis });

      // Now 5 consecutive fails trigger permanent ban (even when deviceId changes after fail #3)
      for (let i = 1; i <= 4; i++) {
        const resFail = await recordFailedLoginAndMaybeBanDevice({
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
        deviceId: 'dev_brute_after_reset',
        signals: [testMb, testDisk],
        username: 'brute_user',
        reason: 'wrong_password',
        redis,
      });
      assert.equal(fifth.autoBanned, true);
      assert.equal(fifth.count, 5);

      const blockedAfter5 = await runMiddleware({
        device_id: 'brand_new_windows_id_999',
        device_signals: [testMb, 'disk:0000000000000000'],
      });
      assert.equal(blockedAfter5.nextCalled, false);
      assert.equal(blockedAfter5.status, 403);
      assert.equal(blockedAfter5.body.deviceBanned, true);
    } finally {
      redisCfg.getRedisClient = origGetRedis;
      DeviceBan.findOne = origFindOne;
      DeviceBan.findOneAndUpdate = origFindOneAndUpdate;
      AuditLog.create = origAuditCreate;
    }
  });
});
