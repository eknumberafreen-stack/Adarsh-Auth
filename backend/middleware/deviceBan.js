/**
 * DEVICE BAN MIDDLEWARE
 * Rejects client API requests from banned physical devices (master deviceId OR
 * any hardware anchor signal: motherboard/SMBIOS, physical disk serial, CPU, permanent MAC).
 * Survives Windows reset, OS reinstall, IP/VPN change, new account, and new license key.
 *
 * Backward compatible: legacy clients that do not send deviceId/deviceSignals yet
 * pass through cleanly without getting locked out.
 */

const DeviceBan = require('../models/DeviceBan');
const AuditLog = require('../models/AuditLog');
const { getRedisClient } = require('../config/redis');

const DEVICE_BAN_CACHE_TTL_SEC = 300;
const MAX_SIGNALS = 12;

const getSafeRedis = () => {
  try {
    return getRedisClient();
  } catch {
    return null;
  }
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

const cacheKeysFor = (deviceId, signals = []) => {
  const keys = [];
  if (deviceId) keys.push(`devban:${deviceId}`);
  for (const sig of signals) {
    keys.push(`devsig:${sig}`);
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

  try {
    const redis = getSafeRedis();
    const keys = cacheKeysFor(deviceId, deviceSignals);

    if (redis && keys.length > 0) {
      const cachedValues = await Promise.all(keys.map((k) => redis.get(k).catch(() => null)));
      if (cachedValues.some((v) => v === 'banned')) {
        console.warn(`[deviceBan] Blocked cached banned device=${deviceId || deviceSignals[0]} path=${req.originalUrl}`);
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'This device has been permanently banned.'
        });
      }
      if (cachedValues.every((v) => v === 'ok')) {
        return next();
      }
    }

    // Indexed MongoDB lookup on master deviceId OR any hardware anchor signal
    const orClauses = [];
    if (deviceId) orClauses.push({ deviceId });
    if (deviceSignals.length > 0) orClauses.push({ signals: { $in: deviceSignals } });

    const ban = await DeviceBan.findOne({ $or: orClauses }).lean();

    if (ban) {
      if (redis && keys.length > 0) {
        await Promise.all(keys.map((k) => redis.setEx(k, DEVICE_BAN_CACHE_TTL_SEC, 'banned').catch(() => {})));
      }
      console.warn(`[deviceBan] Blocked banned device=${deviceId || deviceSignals[0]} matched=${ban.deviceId} reason="${ban.reason || 'Manual device ban'}"`);
      AuditLog.create({
        applicationId: req.application?._id || ban.applicationId || null,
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
        message: 'This device has been permanently banned.'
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

  const update = {
    $set: {
      deviceId: cleanId,
      reason: reason || 'Manual device ban',
      bannedBy,
      ...(applicationId ? { applicationId } : {}),
      ...(username ? { username } : {}),
    },
  };
  if (cleanSignals.length > 0) {
    update.$addToSet = { signals: { $each: cleanSignals } };
  }

  const ban = await DeviceBan.findOneAndUpdate(
    { deviceId: cleanId },
    update,
    { upsert: true, new: true }
  );

  if (redis) {
    const keys = cacheKeysFor(cleanId, cleanSignals);
    await Promise.all(keys.map((k) => redis.setEx(k, DEVICE_BAN_CACHE_TTL_SEC, 'banned').catch(() => {})));
  }

  return ban;
};

const clearDeviceBanCache = async (redis, banDocs) => {
  if (!redis || !banDocs || banDocs.length === 0) return;
  const keys = new Set();
  for (const ban of banDocs) {
    if (!ban) continue;
    for (const k of cacheKeysFor(ban.deviceId, ban.signals || [])) {
      keys.add(k);
    }
  }
  if (keys.size > 0) {
    await Promise.all(Array.from(keys).map((k) => redis.del(k).catch(() => {})));
  }
};

module.exports = {
  checkDeviceBan,
  banDeviceRecord,
  clearDeviceBanCache,
  normalizeDeviceId,
  normalizeDeviceSignals,
  extractDeviceFromBody,
};
