const express = require('express');
const mongoose = require('mongoose');
const AppUser = require('../models/AppUser');
const License = require('../models/License');
const Session = require('../models/Session');
const DeviceBan = require('../models/DeviceBan');
const AuditLog = require('../models/AuditLog');
const Application = require('../models/Application');
const User = require('../models/User');
const { verifyToken, verifyAppAccess } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { getRedisClient } = require('../config/redis');
const { checkPlanLimit } = require('../middleware/planLimit');
const {
  banDeviceRecord,
  clearDeviceBanCache,
  clearFailedLoginDeviceCounter,
  normalizeDeviceId,
  normalizeDeviceSignals,
} = require('../middleware/deviceBan');
const {
  getSafeRedis,
  clearUserRedisSessions,
  pauseUsers,
  unpauseUsers,
} = require('../services/userPause');

const router = express.Router();
router.use(verifyToken);

const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Shared user filter builder so paginated list and bulk operations match identically
const buildUserFilter = (applicationId, { search = '', status = 'all' } = {}) => {
  const andClauses = [{ applicationId }];
  const trimmedSearch = String(search || '').trim();
  if (trimmedSearch) {
    const regex = { $regex: escapeRegex(trimmedSearch), $options: 'i' };
    andClauses.push({
      $or: [
        { username: regex },
        { email: regex },
        { hwid: regex },
        { deviceId: regex },
        { lastIp: regex }
      ]
    });
  }

  const now = new Date();
  switch (String(status || 'all').toLowerCase()) {
    case 'banned':
      andClauses.push({ banned: true });
      break;
    case 'paused':
      andClauses.push({ banned: { $ne: true }, paused: true });
      break;
    case 'expired':
      andClauses.push({
        banned: { $ne: true },
        paused: { $ne: true },
        expiryDate: { $ne: null, $lt: now }
      });
      break;
    case 'active':
      andClauses.push({
        banned: { $ne: true },
        paused: { $ne: true },
        $or: [{ expiryDate: null }, { expiryDate: { $gte: now } }]
      });
      break;
    default:
      break;
  }

  return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
};

// Helper to verify user permissions when we only have the AppUser document
const verifyUserActionAccess = async (req, res, appUser, requiredPermission) => {
  const application = appUser.applicationId; // Assumes populated
  if (!application) return false;

  // 1. Is Owner?
  if (application.userId.toString() === req.userId.toString()) {
    req.isOwner = true;
    return true;
  }

  // 2. Is Team Member?
  const member = application.team?.find(m => m.userId.toString() === req.userId.toString());
  if (member) {
    // Check if team member has expired
    if (member.expiresAt && new Date(member.expiresAt) < new Date()) {
      return false; // Access expired
    }

    req.isOwner = false;
    req.teamRole = member.role;
    req.teamPermissions = member.permissions;

    if (requiredPermission && !member.permissions.includes(requiredPermission)) {
      return false; // Lacks specific permission
    }
    return true; // Has access
  }

  return false; // Not owner, not team member
};

// ─── Get online status for all users of an application ───────────────────────
const onlineStatusCache = new Map();
const ONLINE_STATUS_CACHE_TTL_MS = 2_500;

router.get('/application/:applicationId/online-status', verifyAppAccess(), asyncHandler(async (req, res) => {
  const redis = getRedisClient();
  const appId = req.params.applicationId;
  const now = Date.now();
  const cached = onlineStatusCache.get(appId);
  if (cached && now - cached.ts < ONLINE_STATUS_CACHE_TTL_MS) {
    return res.json({ online: cached.online });
  }

  // Get all users in this app to know which user IDs to check
  const users = await AppUser.find({ applicationId: appId }).select('_id').lean();

  const HEARTBEAT_TIMEOUT_MS = 30_000; // 30s — generous since heartbeat is 3s
  const onlineUserIds = [];

  await Promise.all(users.map(async (user) => {
    const userKey = `user_sessions:${user._id}:${appId}`;
    const tokens = await redis.sMembers(userKey);
    if (!tokens || tokens.length === 0) return;

    for (const token of tokens) {
      const session = await redis.hGetAll(`sess:${token}`);
      if (!session || !session.lastHeartbeat) continue;

      const timeSince = now - parseInt(session.lastHeartbeat, 10);
      if (timeSince <= HEARTBEAT_TIMEOUT_MS) {
        onlineUserIds.push({
          userId: user._id.toString(),
          ping: session.ping || null
        });
        break; // Count user as online if at least one session is active
      }
    }
  }));

  if (onlineStatusCache.size > 500) onlineStatusCache.clear();
  onlineStatusCache.set(appId, { ts: now, online: onlineUserIds });
  res.json({ online: onlineUserIds });
}));

// ─── Get all users for application (with pagination, search & status filter) ─

router.get('/application/:applicationId', verifyAppAccess(), asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
  const search = req.query.search || '';
  const status = req.query.status || 'all';
  const skip = (page - 1) * limit;

  const filter = buildUserFilter(req.params.applicationId, { search, status });

  const [users, total] = await Promise.all([
    AppUser.find(filter)
      .select('-password')
      .populate('createdBy', 'username email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    AppUser.countDocuments(filter)
  ]);

  res.json({ 
    users,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit)
    }
  });
}));

// ─── Bulk user actions (pause, unpause, reset-hwid, force-close, bans, extend, delete)
router.post('/application/:applicationId/bulk', verifyAppAccess('manage_users'), asyncHandler(async (req, res) => {
  const {
    action,
    userIds = [],
    selectAllMatching = false,
    search = '',
    status = 'all',
    payload = {}
  } = req.body || {};

  const allowedActions = [
    'pause',
    'unpause',
    'reset-hwid',
    'force-close',
    'soft-ban',
    'ban',
    'unban',
    'extend-time',
    'delete'
  ];

  if (!allowedActions.includes(action)) {
    return res.status(400).json({ error: `Invalid bulk action: ${action}` });
  }

  if (!selectAllMatching && (!Array.isArray(userIds) || userIds.length === 0)) {
    return res.status(400).json({ error: 'Select at least one user to perform bulk action' });
  }

  const validUserIds = selectAllMatching
    ? []
    : [...new Set(userIds.map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id));

  if (!selectAllMatching && validUserIds.length === 0) {
    return res.status(400).json({ error: 'No valid user IDs provided' });
  }

  const appId = req.params.applicationId;
  const targetFilter = selectAllMatching
    ? buildUserFilter(appId, { search, status })
    : { _id: { $in: validUserIds }, applicationId: appId };

  const targetUsers = await AppUser.find(targetFilter);
  if (targetUsers.length === 0) {
    return res.status(404).json({ error: 'No matching users found in this application' });
  }

  const targetIds = targetUsers.map(u => u._id);
  const redis = getSafeRedis();
  let affected = 0;
  let extra = {};

  switch (action) {
    case 'pause': {
      affected = await pauseUsers(targetUsers, redis);
      extra = { skippedAlreadyPaused: targetUsers.length - affected };
      break;
    }

    case 'unpause': {
      affected = await unpauseUsers(targetUsers);
      extra = { skippedNotPaused: targetUsers.length - affected };
      break;
    }

    case 'reset-hwid': {
      const result = await AppUser.updateMany(
        { _id: { $in: targetIds }, applicationId: appId },
        { $set: { hwid: null }, $inc: { hwidResetCount: 1 } }
      );
      await Session.deleteMany({ userId: { $in: targetIds } });
      await Promise.all(targetIds.map((uid) => clearUserRedisSessions(redis, uid, appId)));
      affected = result.modifiedCount ?? targetIds.length;
      break;
    }

    case 'force-close': {
      if (!redis) {
        return res.status(503).json({ error: 'Session store unavailable for crash command' });
      }
      const admin = await User.findById(req.userId).select('username email');
      const adminName = admin ? (admin.username || admin.email) : 'Admin';
      let crashedUsers = 0;
      let sessionsClosed = 0;

      for (const user of targetUsers) {
        const userKey = `user_sessions:${user._id}:${appId}`;
        const tokens = await redis.sMembers(userKey);
        if (!tokens || tokens.length === 0) continue;

        let userHadActive = false;
        for (const token of tokens) {
          const session = await redis.hGetAll(`sess:${token}`);
          if (session && Object.keys(session).length > 0) {
            await redis.hSet(`sess:${token}`, 'forceClose', 'true');
            userHadActive = true;
            sessionsClosed++;
            try {
              await AuditLog.create({
                applicationId: appId,
                userId: user._id,
                action: 'session_crashed',
                ip: req.ip || '127.0.0.1',
                severity: 'info',
                details: {
                  event: 'session_crashed_bulk',
                  crashedBy: adminName,
                  crashedById: req.userId,
                  clientUsername: user.username,
                  hwid: session.hwid || user.hwid,
                  clientIp: session.ip || user.lastIp,
                  sessionToken: token
                }
              });
            } catch (logErr) {
              console.error('Failed to log bulk session crash:', logErr);
            }
          }
        }
        if (userHadActive) crashedUsers++;
      }

      if (crashedUsers === 0) {
        return res.status(404).json({ error: 'None of the selected users are currently online' });
      }
      affected = crashedUsers;
      extra = {
        sessionsClosed,
        offlineSkipped: targetUsers.length - crashedUsers
      };
      break;
    }

    case 'soft-ban':
    case 'ban': {
      const isSoftBan = action === 'soft-ban';
      const reason = String(payload.reason || (isSoftBan ? 'Soft ban (bulk)' : 'Manual ban (bulk)')).trim();
      const banMessage = isSoftBan ? null : (payload.banMessage || null);
      const banDevice = !isSoftBan && Boolean(payload.banDevice);

      await AppUser.updateMany(
        { _id: { $in: targetIds }, applicationId: appId },
        {
          $set: {
            banned: true,
            bannedAt: new Date(),
            banReason: reason,
            banMessage
          }
        }
      );

      let licensesBlacklisted = 0;
      if (!isSoftBan) {
        const licenses = await License.find({
          usedBy: { $in: targetIds },
          applicationId: appId
        });
        for (const license of licenses) {
          license.blacklist(reason);
          await license.save();
        }
        licensesBlacklisted = licenses.length;
      }

      await Session.deleteMany({ userId: { $in: targetIds } });
      await Promise.all(targetUsers.map((u) => clearUserRedisSessions(redis, u._id, appId)));

      let devicesBanned = 0;
      if (banDevice) {
        for (const u of targetUsers) {
          const targetDeviceId = u.deviceId || u.hwid;
          if (!targetDeviceId) continue;
          const record = await banDeviceRecord({
            deviceId: targetDeviceId,
            signals: u.deviceSignals || [],
            username: u.username,
            reason: `Bulk user ban: ${reason}`,
            bannedBy: req.userId,
            applicationId: appId,
            redis,
          });
          if (record) devicesBanned++;
        }
      }

      await AuditLog.insertMany(
        targetUsers.map(u => ({
          applicationId: appId,
          userId: u._id,
          action: 'login_failed',
          ip: req.ip || '127.0.0.1',
          severity: isSoftBan ? 'warning' : 'critical',
          details: {
            event: isSoftBan ? 'user_soft_banned_bulk' : 'user_permanent_banned_bulk',
            reason,
            deviceBanned: banDevice && Boolean(u.deviceId || u.hwid)
          }
        }))
      );

      affected = targetUsers.length;
      extra = { licensesBlacklisted, devicesBanned };
      break;
    }

    case 'unban': {
      await AppUser.updateMany(
        { _id: { $in: targetIds }, applicationId: appId },
        {
          $set: {
            banned: false,
            bannedAt: null,
            banReason: null,
            banMessage: null
          }
        }
      );
      affected = targetUsers.length;
      break;
    }

    case 'extend-time': {
      const days = Number(payload.days) || 0;
      const hours = Number(payload.hours) || 0;
      const makeLifetime = Boolean(payload.makeLifetime);
      const addMs = (days * 24 + hours) * 60 * 60 * 1000;

      if (!makeLifetime && (!Number.isFinite(addMs) || addMs <= 0)) {
        return res.status(400).json({ error: 'Specify positive days/hours or select Lifetime' });
      }

      let updated = 0;
      let skippedLifetime = 0;
      const now = Date.now();

      for (const u of targetUsers) {
        if (u.paused) {
          const isLifetimePaused = u.pausedRemainingMs === null && !u.pausedExpiry;
          if (isLifetimePaused) {
            skippedLifetime++;
            continue;
          }
          if (makeLifetime) {
            u.pausedRemainingMs = null;
            u.pausedExpiry = null;
          } else {
            const currentRemainingMs =
              typeof u.pausedRemainingMs === 'number' && Number.isFinite(u.pausedRemainingMs)
                ? Math.max(0, u.pausedRemainingMs)
                : Math.max(0, (u.pausedExpiry ? new Date(u.pausedExpiry).getTime() : now) - now);
            const nextRemainingMs = currentRemainingMs + addMs;
            u.pausedRemainingMs = nextRemainingMs;
            u.pausedExpiry = new Date(now + nextRemainingMs);
          }
          await u.save();
          if (makeLifetime) {
            await License.updateMany({ usedBy: u._id, applicationId: appId }, { $set: { expiryUnit: 'lifetime', expiryDuration: null, expiryDate: null } });
          }
          updated++;
          continue;
        }

        if (u.expiryDate === null) {
          skippedLifetime++;
          continue;
        }
        if (makeLifetime) {
          u.expiryDate = null;
          await u.save();
          await License.updateMany({ usedBy: u._id, applicationId: appId }, { $set: { expiryUnit: 'lifetime', expiryDuration: null, expiryDate: null } });
        } else {
          const base = Math.max(new Date(u.expiryDate).getTime(), now);
          u.expiryDate = new Date(base + addMs);
          await u.save();
          await License.updateMany({ usedBy: u._id, applicationId: appId }, { $set: { expiryDate: u.expiryDate } });
        }
        updated++;
      }

      affected = updated;
      extra = { skippedLifetime };
      break;
    }

    case 'delete': {
      const delRes = await AppUser.deleteMany({ _id: { $in: targetIds }, applicationId: appId });
      await Session.deleteMany({ userId: { $in: targetIds } });
      await Promise.all(targetIds.map((uid) => clearUserRedisSessions(redis, uid, appId)));
      req.application.userCount = await AppUser.countDocuments({ applicationId: appId });
      await req.application.save();
      affected = delRes.deletedCount ?? targetIds.length;
      break;
    }
  }

  res.json({
    message: `Bulk action '${action}' completed`,
    action,
    totalMatched: targetUsers.length,
    affected,
    ...extra
  });
}));

// ─── Create user directly from dashboard ─────────────────────────────────────
router.post('/create',
  verifyAppAccess('manage_users'),
  (req, res, next) => { req.params.id = req.body.applicationId; next(); },
  checkPlanLimit('usersPerApp'),
  asyncHandler(async (req, res) => {
    const { username, password, email, subscription, expiryDate, hwidAffected, applicationId } = req.body;

    if (!username || !password || !applicationId) {
      return res.status(400).json({ error: 'username, password and applicationId are required' });
    }

    if (expiryDate) {
      const d = new Date(expiryDate);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid expiration date' });

      // Strict date check: Prevent rollover (e.g. April 31 -> May 1)
      const digits = expiryDate.match(/\d+/g);
      if (digits && digits.length >= 3) {
        let y = parseInt(digits[0]), m = parseInt(digits[1]), day = parseInt(digits[2]);
        if (y < 1000 && parseInt(digits[2]) > 1000) { // DD-MM-YYYY
          day = parseInt(digits[0]); m = parseInt(digits[1]); y = parseInt(digits[2]);
        }
        if (d.getFullYear() !== y || (d.getMonth() + 1) !== m || d.getDate() !== day) {
          return res.status(400).json({ error: 'The selected date does not exist (e.g. April 31st)' });
        }
      }

      if (d <= new Date()) return res.status(400).json({ error: 'Expiration date must be in the future' });
    }

    const application = req.application; // from verifyAppAccess

    const existing = await AppUser.findOne({ username, applicationId });
    if (existing) return res.status(400).json({ error: 'Username already exists' });

    const user = await AppUser.create({
      username,
      password,
      email: email || null,
      subscription: subscription || 'default',
      applicationId,
      expiryDate: expiryDate ? new Date(expiryDate) : null,
      hwidAffected: hwidAffected !== false,
      createdBy: req.userId
    });

    application.userCount = await AppUser.countDocuments({ applicationId });
    await application.save();

    res.status(201).json({ message: 'User created successfully', user });
  }));

// ─── Per-Application Device Ban management (placed before /:id routes to avoid Express param collisions)
const looksLikeDirectDeviceIdentifier = (val) => {
  if (typeof val !== 'string') return false;
  const clean = val.trim().toLowerCase();
  if (/^(mb|disk|mac):[a-f0-9]{10,}$/.test(clean)) return true;
  if (/^[a-f0-9]{24,160}$/.test(clean)) return true;
  if (clean.startsWith('dev_') && clean.length >= 12) return true;
  return clean.length >= 24;
};

router.get('/device-bans', verifyAppAccess(), asyncHandler(async (req, res) => {
  const appId = req.application._id;
  const bans = await DeviceBan.find({ applicationId: appId }).sort({ createdAt: -1 }).lean();
  res.json({ bans });
}));

router.post('/device-bans', verifyAppAccess('manage_users'), asyncHandler(async (req, res) => {
  const appId = req.application._id;
  const redis = getSafeRedis();
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim()
    : 'Manual device ban';

  const rawTarget = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
  const explicitUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const explicitDeviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim() : '';
  const lookupInput = rawTarget || explicitUsername || explicitDeviceId;

  if (!lookupInput) {
    return res.status(400).json({ error: 'Enter a Username or Device ID to ban.' });
  }

  let deviceId = null;
  let signals = normalizeDeviceSignals(req.body?.signals);
  let resolvedUsername = explicitUsername || null;
  let matchedUser = null;

  // 1. Check if input matches an AppUser username in the selected application
  const userByUsername = await AppUser.findOne({
    applicationId: appId,
    username: new RegExp(`^${escapeRegex(lookupInput)}$`, 'i'),
  }).select('_id username deviceId deviceSignals').lean();

  if (userByUsername) {
    matchedUser = userByUsername;
    resolvedUsername = userByUsername.username;
    deviceId = normalizeDeviceId(userByUsername.deviceId);
    signals = normalizeDeviceSignals([...(userByUsername.deviceSignals || []), ...signals]);

    if (!deviceId && signals.length === 0) {
      return res.status(400).json({
        error: `User '${userByUsername.username}' has not logged in with a hardware-fingerprint client yet.`,
      });
    }
  } else if (explicitUsername && !explicitDeviceId && !rawTarget) {
    return res.status(404).json({
      error: `User '${explicitUsername}' not found in ${req.application.name}.`,
    });
  } else {
    // 2. Not a username in this app — treat as Device ID (and attach user info/kill sessions if a user in this app owns it)
    if (rawTarget && !explicitDeviceId && !looksLikeDirectDeviceIdentifier(rawTarget)) {
      return res.status(404).json({
        error: `User '${rawTarget}' not found in ${req.application.name} (or enter a valid full Device ID).`,
      });
    }

    deviceId = normalizeDeviceId(explicitDeviceId || rawTarget);
    if (!deviceId && signals.length === 0) {
      return res.status(400).json({ error: 'Valid Username or Device ID (min 8 chars) is required.' });
    }

    if (deviceId) {
      const userByDevice = await AppUser.findOne({
        applicationId: appId,
        deviceId,
      }).select('_id username deviceId deviceSignals').lean();
      if (userByDevice) {
        matchedUser = userByDevice;
        resolvedUsername = resolvedUsername || userByDevice.username;
        signals = normalizeDeviceSignals([...(userByDevice.deviceSignals || []), ...signals]);
      }
    }
  }

  if (matchedUser) {
    await Session.deleteMany({ userId: matchedUser._id });
    await clearUserRedisSessions(redis, matchedUser._id, appId);
  }

  const ban = await banDeviceRecord({
    deviceId: deviceId || signals[0],
    signals,
    username: resolvedUsername,
    reason,
    bannedBy: req.userId,
    applicationId: appId,
    redis,
  });

  res.json({
    message: matchedUser
      ? `Permanently banned physical device for '${matchedUser.username}'`
      : 'Device banned permanently',
    ban,
  });
}));

router.delete('/device-bans', verifyAppAccess('manage_users'), asyncHandler(async (req, res) => {
  const appId = req.application._id;
  const redis = getSafeRedis();
  const toDelete = await DeviceBan.find({ applicationId: appId }).select('applicationId deviceId signals').lean();

  if (toDelete.length > 0) {
    await DeviceBan.deleteMany({ applicationId: appId });
    await clearDeviceBanCache(redis, toDelete, appId);
    await Promise.all(
      toDelete.map((doc) =>
        clearFailedLoginDeviceCounter({
          applicationId: appId,
          deviceId: doc.deviceId,
          signals: doc.signals || [],
          redis,
        })
      )
    );
  }

  res.json({ message: `Cleared ${toDelete.length} device ban(s)`, cleared: toDelete.length });
}));

router.delete('/device-bans/:deviceId', verifyAppAccess('manage_users'), asyncHandler(async (req, res) => {
  const appId = req.application._id;
  const redis = getSafeRedis();
  const deviceId = normalizeDeviceId(decodeURIComponent(req.params.deviceId || ''));
  if (!deviceId) return res.status(400).json({ error: 'Invalid deviceId' });

  const existing = await DeviceBan.findOne({ applicationId: appId, deviceId })
    .select('applicationId deviceId signals')
    .lean();

  if (existing) {
    await DeviceBan.deleteOne({ applicationId: appId, deviceId });
    await clearDeviceBanCache(redis, [existing], appId);
    await clearFailedLoginDeviceCounter({
      applicationId: appId,
      deviceId: existing.deviceId,
      signals: existing.signals || [],
      redis,
    });
  } else {
    await clearFailedLoginDeviceCounter({
      applicationId: appId,
      deviceId,
      signals: [],
      redis,
    });
  }

  res.json({ message: 'Device ban removed', deviceId });
}));

// ─── BAN (soft or permanent) ──────────────────────────────────────────────────
router.post('/:id/ban', asyncHandler(async (req, res) => {
  const { reason = 'Manual ban', banDevice = false, banMessage = '', softBan = false } = req.body;

  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  // 1. Ban user
  user.banned = true;
  user.bannedAt = new Date();
  user.banReason = reason;
  user.banMessage = banMessage || null;
  await user.save();

  let blacklistedCount = 0;

  // 2. Permanent ban → blacklist licenses (survives PC reset)
  if (!softBan) {
    const licenses = await License.find({
      usedBy: user._id,
      applicationId: user.applicationId._id
    });
    for (const license of licenses) {
      license.blacklist(reason);
      await license.save();
    }
    blacklistedCount = licenses.length;
  }

  // 3. Kill all active Mongo + Redis sessions immediately
  const redis = getSafeRedis();
  await Session.deleteMany({ userId: user._id });
  await clearUserRedisSessions(redis, user._id, user.applicationId._id);

  // 4. Optionally ban physical device (master deviceId + hardware anchors; falls back to legacy hwid if client hasn't migrated yet)
  let deviceWasBanned = false;
  const targetDeviceId = user.deviceId || user.hwid;
  if (banDevice && targetDeviceId) {
    const record = await banDeviceRecord({
      deviceId: targetDeviceId,
      signals: user.deviceSignals || [],
      username: user.username,
      reason: `User ban: ${reason}`,
      bannedBy: req.userId,
      applicationId: user.applicationId._id,
      redis,
    });
    deviceWasBanned = Boolean(record);
  }

  await AuditLog.create({
    applicationId: user.applicationId._id,
    userId: user._id,
    action: 'login_failed',
    ip: req.ip,
    severity: softBan ? 'warning' : 'critical',
    details: {
      event: softBan ? 'user_soft_banned' : 'user_permanent_banned',
      reason,
      licensesBlacklisted: blacklistedCount,
      deviceBanned: deviceWasBanned
    }
  });

  res.json({
    message: softBan ? 'User soft banned (PC reset = access)' : 'User permanently banned',
    licensesBlacklisted: blacklistedCount,
    deviceBanned: deviceWasBanned
  });
}));

// ─── Edit user ────────────────────────────────────────────────────────────────
router.patch('/:id/edit', asyncHandler(async (req, res) => {
  const { username, email, subscription, expiryDate, hwidAffected } = req.body;
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  if (expiryDate) {
    const d = new Date(expiryDate);
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid expiration date' });

    // Strict date check: Prevent rollover
    const digits = expiryDate.match(/\d+/g);
    if (digits && digits.length >= 3) {
      let y = parseInt(digits[0]), m = parseInt(digits[1]), day = parseInt(digits[2]);
      if (y < 1000 && parseInt(digits[2]) > 1000) { // DD-MM-YYYY
        day = parseInt(digits[0]); m = parseInt(digits[1]); y = parseInt(digits[2]);
      }
      if (d.getFullYear() !== y || (d.getMonth() + 1) !== m || d.getDate() !== day) {
        return res.status(400).json({ error: 'The selected date does not exist (e.g. April 31st)' });
      }
    }

    if (d <= new Date()) return res.status(400).json({ error: 'Expiration date must be in the future' });
  }

  if (username) user.username = username;
  if (email !== undefined) user.email = email || null;
  if (subscription) user.subscription = subscription;
  if (expiryDate !== undefined) {
    const nextExpiry = expiryDate ? new Date(expiryDate) : null;
    if (user.paused) {
      user.pausedExpiry = nextExpiry;
      user.pausedRemainingMs = nextExpiry ? Math.max(0, nextExpiry.getTime() - Date.now()) : null;
    } else {
      user.expiryDate = nextExpiry;
    }
  }
  if (hwidAffected !== undefined) user.hwidAffected = hwidAffected;
  await user.save();
  res.json({ message: 'User updated', user });
}));

// ─── Pause user ───────────────────────────────────────────────────────────────
router.patch('/:id/pause', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  await pauseUsers([user], getSafeRedis());
  res.json({ message: 'User paused', user });
}));

// ─── Unpause user ─────────────────────────────────────────────────────────────
router.patch('/:id/unpause', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  await unpauseUsers([user]);
  res.json({ message: 'User unpaused', user });
}));

// ─── Unban user ───────────────────────────────────────────────────────────────
router.post('/:id/unban', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  user.banned = false;
  user.bannedAt = null;
  user.banReason = null;
  user.banMessage = null;
  await user.save();

  res.json({ message: 'User unbanned successfully' });
}));

// ─── Reset HWID ───────────────────────────────────────────────────────────────
router.post('/:id/reset-hwid', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  await user.resetHwid();
  await Session.deleteMany({ userId: user._id });

  const redis = getSafeRedis();
  const appId = user.applicationId?._id || user.applicationId;
  await clearUserRedisSessions(redis, user._id, appId);

  res.json({ message: 'HWID reset successfully' });
}));

// ─── Force Close User Executable ──────────────────────────────────────────────
router.post('/:id/force-close', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  const redis = require('../config/redis').getRedisClient();
  const userKey = `user_sessions:${user._id}:${user.applicationId._id}`;
  const tokens = await redis.sMembers(userKey);
  
  if (tokens && tokens.length > 0) {
    let sentCount = 0;
    for (const token of tokens) {
      const session = await redis.hGetAll(`sess:${token}`);
      if (session && Object.keys(session).length > 0) {
        await redis.hSet(`sess:${token}`, 'forceClose', 'true');
        sentCount++;

        // Log the crash action
        try {
          const admin = await User.findById(req.userId).select('username email');
          const adminName = admin ? (admin.username || admin.email) : 'Admin';

          await AuditLog.create({
            applicationId: user.applicationId._id,
            userId: user._id,
            action: 'session_crashed',
            ip: req.ip || '127.0.0.1',
            severity: 'info',
            details: {
              event: 'session_crashed',
              crashedBy: adminName,
              crashedById: req.userId,
              clientUsername: user.username,
              hwid: session ? session.hwid : user.hwid,
              clientIp: session ? session.ip : user.lastIp,
              sessionToken: token
            }
          });
        } catch (logErr) {
          console.error('Failed to log session crash:', logErr);
        }
      }
    }
    if (sentCount > 0) {
      return res.json({ message: 'Crash command sent successfully to all active sessions' });
    }
  }

  res.status(404).json({ error: 'User is not currently online' });
}));

// ─── Delete user ──────────────────────────────────────────────────────────────
router.delete('/:id', asyncHandler(async (req, res) => {
  const user = await AppUser.findById(req.params.id).populate('applicationId');
  if (!user) return res.status(404).json({ error: 'User not found' });

  const hasAccess = await verifyUserActionAccess(req, res, user, 'manage_users');
  if (!hasAccess) return res.status(403).json({ error: 'Access denied: You need manage_users permission.' });

  const appId = user.applicationId._id;
  await Promise.all([
    AppUser.deleteOne({ _id: user._id }),
    Session.deleteMany({ userId: user._id })
  ]);

  if (user.applicationId) {
    user.applicationId.userCount = await AppUser.countDocuments({ applicationId: appId });
    await user.applicationId.save();
  }

  res.json({ message: 'User deleted successfully' });
}));

module.exports = router;
