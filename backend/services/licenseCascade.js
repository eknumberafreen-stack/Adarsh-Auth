/**
 * LICENSE → USER CASCADE
 *
 * Every license action is mirrored onto the AppUser that was created when the
 * key was first activated (License.usedBy). This keeps keys and users in sync:
 *
 *   delete  → linked user + all their sessions are deleted
 *   ban     → linked user is banned and their sessions are killed
 *   unban   → linked user is unbanned
 *   pause   → linked user is paused (expiry backed up) and sessions killed
 *   unpause → linked user is unpaused (expiry restored)
 */

const AppUser = require('../models/AppUser');
const Session = require('../models/Session');
const Application = require('../models/Application');
const {
  getSafeRedis,
  clearUserRedisSessions,
  pauseUsers,
  unpauseUsers,
} = require('./userPause');

const clearRedisSessions = clearUserRedisSessions;

const killUserSessions = async (redis, users) => {
  if (!users.length) return;
  await Session.deleteMany({ userId: { $in: users.map((u) => u._id) } });
  for (const user of users) {
    await clearRedisSessions(redis, user._id, user.applicationId);
  }
};

const syncAppUserCount = async (appId) => {
  if (!appId) return;
  try {
    const count = await AppUser.countDocuments({ applicationId: appId });
    await Application.updateOne({ _id: appId }, { $set: { userCount: count } });
  } catch (err) {
    console.warn('[licenseCascade] Failed to sync user count:', err.message);
  }
};

/**
 * Apply a license action to every user bound to the given licenses.
 *
 * @param {Array} licenses  License documents/objects (only `usedBy` is required)
 * @param {'delete'|'ban'|'unban'|'pause'|'unpause'} action
 * @param {{ reason?: string, banMessage?: string }} [options]
 * @returns {Promise<{ affectedUsers: number }>}
 */
const cascadeLicenseAction = async (licenses, action, options = {}) => {
  const usedByIds = [...new Set(
    (licenses || [])
      .map((license) => (license && license.usedBy ? String(license.usedBy) : null))
      .filter(Boolean)
  )];

  if (!usedByIds.length) return { affectedUsers: 0 };

  const users = await AppUser.find({ _id: { $in: usedByIds } });
  if (!users.length) return { affectedUsers: 0 };

  const userIds = users.map((u) => u._id);
  const appIds = [...new Set(users.map((u) => (u.applicationId ? String(u.applicationId) : null)).filter(Boolean))];
  const redis = getSafeRedis();

  switch (action) {
    case 'delete':
      await AppUser.deleteMany({ _id: { $in: userIds } });
      await killUserSessions(redis, users);
      for (const appId of appIds) await syncAppUserCount(appId);
      break;

    case 'ban':
      await AppUser.updateMany(
        { _id: { $in: userIds } },
        {
          $set: {
            banned: true,
            bannedAt: new Date(),
            banReason: options.reason || 'License banned',
            banMessage: options.banMessage || null
          }
        }
      );
      await killUserSessions(redis, users);
      break;

    case 'unban':
      await AppUser.updateMany(
        { _id: { $in: userIds } },
        { $set: { banned: false, bannedAt: null, banReason: null, banMessage: null } }
      );
      break;

    case 'pause':
      await pauseUsers(users, redis);
      break;

    case 'unpause':
      await unpauseUsers(users);
      break;

    default:
      return { affectedUsers: 0 };
  }

  return { affectedUsers: userIds.length };
};

module.exports = { cascadeLicenseAction };
