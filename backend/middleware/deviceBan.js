/**
 * DEVICE BAN MIDDLEWARE (Per-Application Scoped)
 * Rejects client API requests from banned physical devices (master deviceId OR
 * any hardware anchor signal: motherboard/SMBIOS, physical disk serial, permanent MAC)
 * scoped strictly to the target application (plus legacy applicationId: null bans).
 * Survives Windows reset, OS reinstall, IP/VPN change, new account, and new license key.
 *
 * Backward compatible: legacy clients that do not send deviceId/deviceSignals yet
 * pass through cleanly without getting locked out.
 */

const mongoose = require('mongoose');
const DeviceBan = require('../models/DeviceBan');
const AuditLog = require('../models/AuditLog');
const { getRedisClient } = require('../config/redis');

const DEVICE_BAN_CACHE_TTL_SEC = 300;
const AUTO_BAN_FAIL_THRESHOLD = 5;
const AUTO_BAN_FAIL_WINDOW_SEC = 24 * 60 * 60;
const MAX_SIGNALS = 12;

const getSafeRedis = () => {
  try {
    return getRedisClient();
  } catch {
    return null;
  }
};

const resolveSafeAppId = (applicationId) => {
  if (!applicationId) return null;
  const raw = applicationId._id || applicationId;
  return mongoose.Types.ObjectId.isValid(String(raw)) ? raw : null;
};

const resolveAppScopeKey = (applicationId) => {
  const safe = resolveSafeAppId(applicationId);
  return safe ? String(safe) : 'global';
};

const normalizeDeviceId = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 8 || trimmed.length > 160) return null;
  return trimmed;
};

const normalizeDeviceSignals = (raw) => {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' && raw.trim() ? raw.split(',') : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase();
    if (clean.length < 10 || clean.length > 160) continue;
    // Never store/match non-unique CPU model strings as standalone ban signals.
    if (clean.startsWith('cpu:')) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_SIGNALS) break;
  }
  return out;
};

const extractDeviceFromBody = (body) => {
  if (!body || typeof body !== 'object') {
    return { deviceId: null, deviceSignals: [] };
  }
  const deviceId = normalizeDeviceId(body.deviceId ?? body.device_id);
  const deviceSignals = normalizeDeviceSignals(body.deviceSignals ?? body.device_signals);
  return { deviceId, deviceSignals };
};

const cacheKeysFor = (applicationId, deviceId, signals = []) => {
  const scope = resolveAppScopeKey(applicationId);
  const keys = [];
  if (deviceId) keys.push(`devban:${scope}:${deviceId}`);
  for (const sig of signals) {
    keys.push(`devsig:${scope}:${sig}`);
  }
  return keys;
};

const checkDeviceBan = async (req, res, next) => {
  const { deviceId, deviceSignals } = extractDeviceFromBody(req.clientBody);
  req.deviceId = deviceId;
  req.deviceSignals = deviceSignals;

  // Backward compatibility: older clients without hardware deviceId/signals pass through.
  if (!deviceId && deviceSignals.length === 0) {
    return next();
  }

  const appId = resolveSafeAppId(req.application?._id);

  try {
    const redis = getSafeRedis();
    const keys = cacheKeysFor(appId, deviceId, deviceSignals);

    if (redis && keys.length > 0) {
      const cachedValues = await Promise.all(keys.map((k) => redis.get(k).catch(() => null)));
      if (cachedValues.some((v) => v === 'banned')) {
        console.warn(`[deviceBan] Blocked cached banned device=${deviceId || deviceSignals[0]} app=${resolveAppScopeKey(appId)} path=${req.originalUrl}`);
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'You are not allowed to access this service [ERR: AC-206].'
        });
      }
      if (cachedValues.every((v) => v === 'ok')) {
        return next();
      }
    }

    // Indexed MongoDB lookup scoped to this application (plus legacy applicationId: null records if any exist)
    const orClauses = [];
    if (deviceId) orClauses.push({ deviceId });
    if (deviceSignals.length > 0) orClauses.push({ signals: { $in: deviceSignals } });

    const scopeQuery = appId
      ? { applicationId: { $in: [appId, null] }, $or: orClauses }
      : { applicationId: null, $or: orClauses };

    const ban = await DeviceBan.findOne(scopeQuery).lean();

    if (ban) {
      if (redis && keys.length > 0) {
        await Promise.all(keys.map((k) => redis.setEx(k, DEVICE_BAN_CACHE_TTL_SEC, 'banned').catch(() => {})));
      }
      console.warn(`[deviceBan] Blocked banned device=${deviceId || deviceSignals[0]} app=${resolveAppScopeKey(appId)} matched=${ban.deviceId} reason="${ban.reason || 'Manual device ban'}"`);
      AuditLog.create({
        applicationId: appId || ban.applicationId || null,
        action: 'suspicious_activity',
        ip: req.clientIp || req.ip || null,
        severity: 'critical',
        details: {
          reason: 'banned_device_attempt',
          deviceId: deviceId || null,
          matchedBanId: ban.deviceId,
          banReason: ban.reason
        }
      }).catch(() => {});
      return res.status(403).json({
        success: false,
        banned: true,
        deviceBanned: true,
        message: 'You are not allowed to access this service [ERR: AC-206].'
      });
    }

    if (redis && keys.length > 0) {
      await Promise.all(keys.map((k) => redis.setEx(k, DEVICE_BAN_CACHE_TTL_SEC, 'ok').catch(() => {})));
    }
    return next();
  } catch (err) {
    // Fail open — never lock out legitimate users if Redis/DB is temporarily unavailable
    console.error('[deviceBan] Error:', err.message);
    return next();
  }
};

const banDeviceRecord = async ({
  deviceId,
  signals = [],
  username = null,
  reason = 'Manual device ban',
  bannedBy = null,
  applicationId = null,
  redis = getSafeRedis(),
}) => {
  const cleanId = normalizeDeviceId(deviceId);
  const cleanSignals = normalizeDeviceSignals(signals);
  if (!cleanId) return null;

  const safeBannedBy = bannedBy && mongoose.Types.ObjectId.isValid(String(bannedBy)) ? bannedBy : null;
  const safeAppId = resolveSafeAppId(applicationId);

  const update = {
    $set: {
      applicationId: safeAppId,
      deviceId: cleanId,
      reason: reason || 'Manual device ban',
      bannedBy: safeBannedBy,
      ...(username ? { username } : {}),
    },
  };
  if (cleanSignals.length > 0) {
    update.$addToSet = { signals: { $each: cleanSignals } };
  }

  const ban = await DeviceBan.findOneAndUpdate(
    { applicationId: safeAppId, deviceId: cleanId },
    update,
    { upsert: true, new: true }
  );

  if (redis) {
    const keys = cacheKeysFor(safeAppId, cleanId, cleanSignals);
    await Promise.all(keys.map((k) => redis.setEx(k, DEVICE_BAN_CACHE_TTL_SEC, 'banned').catch(() => {})));
  }

  return ban;
};

const clearDeviceBanCache = async (redis, banDocs, fallbackApplicationId = null) => {
  if (!redis || !banDocs || banDocs.length === 0) return;
  const keys = new Set();
  for (const ban of banDocs) {
    if (!ban) continue;
    const docAppId = ban.applicationId !== undefined && ban.applicationId !== null
      ? ban.applicationId
      : fallbackApplicationId;
    for (const k of cacheKeysFor(docAppId, ban.deviceId, ban.signals || [])) {
      keys.add(k);
    }
    if (!ban.applicationId && fallbackApplicationId) {
      for (const k of cacheKeysFor(null, ban.deviceId, ban.signals || [])) {
        keys.add(k);
      }
    }
  }
  if (keys.size > 0) {
    await Promise.all(Array.from(keys).map((k) => redis.del(k).catch(() => {})));
  }
};

const failKeysFor = (applicationId, deviceId, signals = []) => {
  const scope = resolveAppScopeKey(applicationId);
  const keys = [];
  if (deviceId) keys.push(`devfail:${scope}:id:${deviceId}`);
  for (const sig of signals) {
    keys.push(`devfail:${scope}:sig:${sig}`);
  }
  return keys;
};

const clearFailedLoginDeviceCounter = async ({
  applicationId = null,
  deviceId,
  signals = [],
  redis = getSafeRedis(),
}) => {
  const cleanId = normalizeDeviceId(deviceId);
  const cleanSignals = normalizeDeviceSignals(signals);
  const keys = failKeysFor(applicationId, cleanId, cleanSignals);
  if (!redis || keys.length === 0) return;
  await Promise.all(keys.map((k) => redis.del(k).catch(() => {})));
};

const recordFailedLoginAndMaybeBanDevice = async ({
  deviceId,
  signals = [],
  username = null,
  reason = 'failed_login',
  applicationId = null,
  ip = null,
  redis = getSafeRedis(),
}) => {
  const cleanId = normalizeDeviceId(deviceId);
  const cleanSignals = normalizeDeviceSignals(signals);
  if (!cleanId && cleanSignals.length === 0) {
    return { count: 0, autoBanned: false, ban: null };
  }

  const safeAppId = resolveSafeAppId(applicationId);
  const keys = failKeysFor(safeAppId, cleanId, cleanSignals);
  let maxCount = 0;

  if (redis && keys.length > 0 && typeof redis.incr === 'function') {
    try {
      const counts = await Promise.all(
        keys.map(async (k) => {
          const next = Number(await redis.incr(k));
          if (next === 1 && typeof redis.expire === 'function') {
            await redis.expire(k, AUTO_BAN_FAIL_WINDOW_SEC).catch(() => {});
          }
          return next;
        })
      );
      maxCount = Math.max(0, ...counts);
    } catch (err) {
      console.error('[deviceBan] Failed login counter error:', err.message);
    }
  }

  if (maxCount >= AUTO_BAN_FAIL_THRESHOLD) {
    const masterId = cleanId || cleanSignals[0];
    const banReason = `Auto-banned: ${maxCount} failed login attempts (${reason})`;
    const ban = await banDeviceRecord({
      deviceId: masterId,
      signals: cleanSignals,
      username: username || null,
      reason: banReason,
      bannedBy: 'auto_fail_guard',
      applicationId: safeAppId,
      redis,
    });
    await clearFailedLoginDeviceCounter({ applicationId: safeAppId, deviceId: cleanId, signals: cleanSignals, redis });
    AuditLog.create({
      applicationId: safeAppId,
      action: 'suspicious_activity',
      ip: ip || null,
      severity: 'critical',
      details: {
        reason: 'auto_device_ban_failed_logins',
        deviceId: masterId,
        signalCount: cleanSignals.length,
        failCount: maxCount,
        trigger: reason,
        username: username || null,
      },
    }).catch(() => {});
    return { count: maxCount, autoBanned: true, ban };
  }

  return { count: maxCount, autoBanned: false, ban: null };
};

module.exports = {
  AUTO_BAN_FAIL_THRESHOLD,
  checkDeviceBan,
  banDeviceRecord,
  clearDeviceBanCache,
  clearFailedLoginDeviceCounter,
  recordFailedLoginAndMaybeBanDevice,
  normalizeDeviceId,
  normalizeDeviceSignals,
  extractDeviceFromBody,
  cacheKeysFor,
  failKeysFor,
};
