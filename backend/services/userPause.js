const Session = require('../models/Session');
const License = require('../models/License');

const getSafeRedis = () => {
  try {
    const { getRedisClient } = require('../config/redis');
    return getRedisClient();
  } catch {
    return null;
  }
};

const clearUserRedisSessions = async (redis, userId, appId) => {
  if (!redis || !userId || !appId) return;
  try {
    const normalizedAppId = appId._id || appId;
    const userKey = `user_sessions:${userId}:${normalizedAppId}`;
    const tokens = await redis.sMembers(userKey);
    if (tokens && tokens.length > 0) {
      await Promise.all(tokens.map((token) => redis.del(`sess:${token}`).catch(() => {})));
    }
    await redis.del(userKey);
  } catch (err) {
    console.warn('[userPause] Redis warning during session cleanup:', err.message);
  }
};

const computePausedRemainingMs = (expiryDate, nowMs = Date.now()) => {
  if (expiryDate === null || expiryDate === undefined) {
    return null; // Lifetime subscription
  }
  const expiryMs = new Date(expiryDate).getTime();
  if (!Number.isFinite(expiryMs)) return null;
  return Math.max(0, expiryMs - nowMs);
};

const computeRestoredExpiry = (user, nowMs = Date.now()) => {
  // New freeze-aware records store exact remaining milliseconds
  if (typeof user.pausedRemainingMs === 'number' && Number.isFinite(user.pausedRemainingMs)) {
    if (user.pausedRemainingMs <= 0) {
      // Preserve expired state if user had 0ms remaining when paused
      const backupMs = user.pausedExpiry ? new Date(user.pausedExpiry).getTime() : NaN;
      return Number.isFinite(backupMs) && backupMs < nowMs
        ? new Date(backupMs)
        : new Date(nowMs - 1000);
    }
    return new Date(nowMs + user.pausedRemainingMs);
  }

  // Lifetime subscription paused (both null)
  if (user.pausedRemainingMs === null && !user.pausedExpiry) {
    return null;
  }

  // Legacy fallback for accounts paused before pausedRemainingMs existed
  return user.pausedExpiry || null;
};

/**
 * Pauses unpaused users, freezing their remaining time and killing active Mongo + Redis sessions.
 */
async function pauseUsers(users, redis = getSafeRedis(), nowMs = Date.now()) {
  const unpaused = (users || []).filter((u) => !u.paused);
  if (unpaused.length === 0) return 0;

  const pausedAt = new Date(nowMs);
  const blockExpiry = new Date(nowMs - 1000);

  await Promise.all(
    unpaused.map(async (u) => {
      const appId = u.applicationId?._id || u.applicationId;
      u.paused = true;
      u.pausedAt = pausedAt;
      u.pausedRemainingMs = computePausedRemainingMs(u.expiryDate, nowMs);
      u.pausedExpiry = u.expiryDate || null;
      u.expiryDate = blockExpiry;
      await u.save();
      if (typeof License.updateMany === 'function') {
        await License.updateMany(
          { usedBy: u._id, applicationId: appId },
          { $set: { paused: true } }
        );
      }
    })
  );

  const ids = unpaused.map((u) => u._id);
  await Session.deleteMany({ userId: { $in: ids } });
  await Promise.all(
    unpaused.map((u) => clearUserRedisSessions(redis, u._id, u.applicationId))
  );

  return unpaused.length;
}

/**
 * Unpauses paused users, extending expiryDate forward by the exact remaining time frozen at pause.
 */
async function unpauseUsers(users, nowMs = Date.now()) {
  const paused = (users || []).filter((u) => u.paused);
  if (paused.length === 0) return 0;

  await Promise.all(
    paused.map(async (u) => {
      const restoredExpiry = computeRestoredExpiry(u, nowMs);
      const appId = u.applicationId?._id || u.applicationId;
      u.paused = false;
      u.pausedAt = null;
      u.pausedRemainingMs = null;
      u.pausedExpiry = null;
      u.expiryDate = restoredExpiry;
      await u.save();
      if (typeof License.updateMany === 'function') {
        await License.updateMany(
          { usedBy: u._id, applicationId: appId },
          { $set: { paused: false, expiryDate: restoredExpiry } }
        );
      }
    })
  );

  return paused.length;
}

module.exports = {
  getSafeRedis,
  clearUserRedisSessions,
  computePausedRemainingMs,
  computeRestoredExpiry,
  pauseUsers,
  unpauseUsers,
};
