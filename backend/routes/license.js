const express = require('express');
const License = require('../models/License');
const AppUser = require('../models/AppUser');
const Application = require('../models/Application');
const Session = require('../models/Session');
const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const { verifyToken, verifyAppAccess } = require('../middleware/auth');
const { validate, schemas } = require('../middleware/validation');
const { asyncHandler } = require('../middleware/errorHandler');
const { checkPlanLimit } = require('../middleware/planLimit');
const { cascadeLicenseAction } = require('../services/licenseCascade');
const { getSafeRedis, clearUserRedisSessions } = require('../services/userPause');

const router = express.Router();
const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildLicenseFilter = async (applicationId, { search = '', status = 'all', resellerUserId = null } = {}) => {
  const andClauses = [{ applicationId }];
  if (resellerUserId) {
    andClauses.push({ createdBy: resellerUserId });
  }

  const trimmedSearch = String(search || '').trim();
  if (trimmedSearch) {
    const regex = { $regex: escapeRegex(trimmedSearch), $options: 'i' };
    const matchedUsers = await AppUser.find({ applicationId, username: regex }).select('_id').lean();
    const matchedUserIds = matchedUsers.map((u) => u._id);
    andClauses.push({
      $or: [
        { key: regex },
        { note: regex },
        { discord: regex },
        ...(matchedUserIds.length > 0 ? [{ usedBy: { $in: matchedUserIds } }] : []),
      ],
    });
  }

  switch (String(status || 'all').toLowerCase()) {
    case 'available':
      andClauses.push({ used: false, revoked: { $ne: true }, blacklisted: { $ne: true }, paused: { $ne: true } });
      break;
    case 'used':
      andClauses.push({ used: true, revoked: { $ne: true }, blacklisted: { $ne: true }, paused: { $ne: true } });
      break;
    case 'paused':
      andClauses.push({ paused: true, blacklisted: { $ne: true } });
      break;
    case 'revoked':
      andClauses.push({ revoked: true, blacklisted: { $ne: true } });
      break;
    case 'blacklisted':
      andClauses.push({ blacklisted: true });
      break;
    default:
      break;
  }

  return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
};

// All routes require authentication
router.use(verifyToken);

// Generate licenses (max 10 per batch)
router.post('/generate',
  verifyAppAccess('manage_licenses'),
  checkPlanLimit('licensesPerApp'),
  asyncHandler(async (req, res) => {
  const { applicationId, count = 1, mask, subscriptionLevel, note, discord, expiryUnit, expiryDuration } = req.body;

  if (!applicationId || !expiryUnit) {
    return res.status(400).json({ error: 'applicationId and expiryUnit are required' });
  }

  const parsedCount = Number(count);
  if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 10) {
    return res.status(400).json({ error: 'Amount must be between 1 and 10 licenses at a time' });
  }

  const cleanMask = typeof mask === 'string' && mask.trim() ? mask.trim() : null;
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;
  const cleanDiscord = typeof discord === 'string' && discord.trim() ? discord.trim() : null;

  const licenses = [];
  const batchKeys = new Set();

  for (let i = 0; i < parsedCount; i++) {
    let key = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      const candidate = License.generateKey(cleanMask);
      if (batchKeys.has(candidate)) continue;
      const exists = await License.exists({ key: candidate });
      if (!exists) {
        key = candidate;
        batchKeys.add(candidate);
        break;
      }
    }
    if (!key) {
      return res.status(400).json({ error: 'Could not generate unique keys for that mask pattern. Add more # wildcards or leave mask shorter.' });
    }

    const expiryDate = expiryUnit !== 'lifetime'
      ? License.calcExpiry(expiryUnit, expiryDuration)
      : null;

    const license = await License.create({
      key,
      applicationId,
      mask: cleanMask,
      note: cleanNote,
      discord: cleanDiscord,
      subscriptionLevel: subscriptionLevel || 1,
      expiryUnit,
      expiryDuration: expiryUnit !== 'lifetime' ? expiryDuration : null,
      expiryDate,
      createdBy: req.userId // Track the reseller/owner who made this
    });
    licenses.push(license);
  }

  // Invalidate plan usage cache
  try {
    const { getRedisClient } = require('../config/redis');
    const redis = getRedisClient();
    await redis.del(`plan:usage:${req.userId}`);
  } catch (_) {}

  res.status(201).json({
    message: `${licenses.length} license(s) generated successfully`,
    licenses
  });
}))

// Get all licenses for application (with pagination, search & status filter)
router.get('/application/:applicationId', verifyAppAccess('manage_licenses'), asyncHandler(async (req, res) => {
  const { applicationId } = req.params;
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const search = req.query.search || '';
  const status = req.query.status || 'all';
  const skip = (page - 1) * limit;

  const resellerUserId = !req.isOwner && req.teamRole === 'reseller' ? req.userId : null;
  const filter = await buildLicenseFilter(applicationId, { search, status, resellerUserId });

  const [licenses, total] = await Promise.all([
    License.find(filter)
      .populate('usedBy', 'username paused pausedRemainingMs pausedExpiry expiryDate banned hwid hwidAffected')
      .populate('createdBy', 'username email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    License.countDocuments(filter)
  ]);

  res.json({
    licenses,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit)
    }
  });
}));

// --- Helper for License ID routes ---
const checkLicenseAccess = async (req, res) => {
  const license = await License.findById(req.params.id).populate('applicationId');
  if (!license) { res.status(404).json({ error: 'License not found' }); return null; }
  
  const app = license.applicationId;
  const isOwner = app.userId.toString() === req.userId.toString();
  const teamMember = app.team.find(m => m.userId.toString() === req.userId.toString());

  if (!isOwner) {
    if (!teamMember || !teamMember.permissions.includes('manage_licenses')) {
      res.status(403).json({ error: 'Access denied. Require manage_licenses permission.' });
      return null;
    }
    // Check if team member has expired
    if (teamMember.expiresAt && new Date(teamMember.expiresAt) < new Date()) {
      res.status(403).json({ error: 'Access denied. Your team member access has expired.' });
      return null;
    }
    // Resellers can only modify their own keys
    if (teamMember.role === 'reseller' && license.createdBy?.toString() !== req.userId.toString()) {
      res.status(403).json({ error: 'Access denied. Resellers can only modify their own licenses.' });
      return null;
    }
  }
  return license;
};

// Revoke license
router.post('/:id/revoke', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  // Cascade: ban the user created by this key and kill their sessions
  const cascade = await cascadeLicenseAction([license], 'ban', { reason: 'License revoked' });
  license.revoked = true;
  license.revokedAt = new Date();
  await license.save();
  res.json({ message: 'License revoked', license, ...cascade });
}));

// Unrevoke license
router.post('/:id/unrevoke', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  // Cascade: unban the user created by this key
  const cascade = await cascadeLicenseAction([license], 'unban');
  license.revoked = false;
  license.revokedAt = null;
  await license.save();
  res.json({ message: 'License unrevoked', license, ...cascade });
}));

// Pause license
router.post('/:id/pause', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  // Cascade: pause the user created by this key
  const cascade = await cascadeLicenseAction([license], 'pause');
  license.paused = true;
  await license.save();
  res.json({ message: 'License paused', ...cascade });
}));

// Unpause license
router.post('/:id/unpause', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  // Cascade: unpause the user created by this key
  const cascade = await cascadeLicenseAction([license], 'unpause');
  license.paused = false;
  await license.save();
  res.json({ message: 'License unpaused', ...cascade });
}));

// Blacklist license permanently
router.post('/:id/blacklist', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  const { reason = 'Manual blacklist' } = req.body;
  // Cascade: permanently ban the user created by this key
  const cascade = await cascadeLicenseAction([license], 'ban', {
    reason: `License blacklisted: ${reason}`,
    banMessage: 'Your license has been permanently banned.'
  });
  license.blacklist(reason);
  await license.save();
  res.json({ message: 'License permanently blacklisted', ...cascade });
}));

// Edit license
router.patch('/:id', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  const { note, discord, subscriptionLevel, expiryUnit, expiryDuration } = req.body;
  if (note !== undefined) license.note = typeof note === 'string' && note.trim() ? note.trim() : null;
  if (discord !== undefined) license.discord = typeof discord === 'string' && discord.trim() ? discord.trim() : null;
  if (subscriptionLevel !== undefined && subscriptionLevel !== null) {
    license.subscriptionLevel = subscriptionLevel;
  }
  if (expiryUnit) {
    license.expiryUnit = expiryUnit;
  }
  if (license.expiryUnit === 'lifetime') {
    license.expiryDuration = null;
    if (!license.used) license.expiryDate = null;
  } else if (expiryDuration !== undefined && expiryDuration !== null) {
    const parsedDuration = Number(expiryDuration);
    if (!Number.isInteger(parsedDuration) || parsedDuration < 1) {
      return res.status(400).json({ error: 'Duration must be a positive whole number' });
    }
    license.expiryDuration = parsedDuration;
    if (!license.used) {
      license.expiryDate = License.calcExpiry(license.expiryUnit, license.expiryDuration);
    }
  } else if (expiryUnit && !license.used && license.expiryDuration) {
    license.expiryDate = License.calcExpiry(license.expiryUnit, license.expiryDuration);
  }
  await license.save();
  res.json({ message: 'License updated', license });
}));

// Reset HWID for user bound to this license (mirrors Users HWID reset)
router.post('/:id/reset-hwid', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  if (!license.usedBy) {
    return res.status(400).json({ error: 'License has not been activated by a user yet' });
  }
  const user = await AppUser.findById(license.usedBy);
  if (!user) return res.status(404).json({ error: 'Linked user not found' });

  await user.resetHwid();
  await Session.deleteMany({ userId: user._id });
  await clearUserRedisSessions(getSafeRedis(), user._id, license.applicationId?._id || license.applicationId);

  res.json({ message: 'HWID reset successfully for license user' });
}));

// Force-close active sessions for user bound to this license
router.post('/:id/force-close', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;
  if (!license.usedBy) {
    return res.status(400).json({ error: 'License has not been activated by a user yet' });
  }
  const user = await AppUser.findById(license.usedBy);
  if (!user) return res.status(404).json({ error: 'Linked user not found' });

  const redis = getSafeRedis();
  if (!redis) return res.status(503).json({ error: 'Session store unavailable for crash command' });
  const appId = license.applicationId?._id || license.applicationId;
  const userKey = `user_sessions:${user._id}:${appId}`;
  const tokens = await redis.sMembers(userKey);
  if (!tokens || tokens.length === 0) {
    return res.status(404).json({ error: 'Linked user is not currently online' });
  }

  let sentCount = 0;
  const admin = await User.findById(req.userId).select('username email');
  const adminName = admin ? (admin.username || admin.email) : 'Admin';
  for (const token of tokens) {
    const session = await redis.hGetAll(`sess:${token}`);
    if (session && Object.keys(session).length > 0) {
      await redis.hSet(`sess:${token}`, 'forceClose', 'true');
      sentCount++;
      await AuditLog.create({
        applicationId: appId,
        userId: user._id,
        action: 'session_crashed',
        ip: req.ip || '127.0.0.1',
        severity: 'info',
        details: {
          event: 'session_crashed',
          crashedBy: adminName,
          crashedById: req.userId,
          clientUsername: user.username,
          hwid: session.hwid || user.hwid,
          clientIp: session.ip || user.lastIp,
          sessionToken: token,
        },
      }).catch(() => {});
    }
  }
  if (sentCount === 0) {
    return res.status(404).json({ error: 'Linked user is not currently online' });
  }
  res.json({ message: 'Crash command sent to linked user' });
}));

// Delete license
router.delete('/:id', asyncHandler(async (req, res) => {
  const license = await checkLicenseAccess(req, res);
  if (!license) return;

  const ownerId = license.applicationId?.userId;
  // Cascade: delete the user created by this key (and their sessions) first
  const cascade = await cascadeLicenseAction([license], 'delete');
  await License.deleteOne({ _id: license._id });

  // Invalidate plan usage cache
  if (ownerId) {
    try {
      const { getRedisClient } = require('../config/redis');
      const redis = getRedisClient();
      await redis.del(`plan:usage:${ownerId}`);
    } catch (_) {}
  }

  res.json({ message: 'License deleted successfully', ...cascade });
}));

// Delete all licenses for an application (OWNER/MANAGER ONLY)
router.delete('/application/:applicationId/all', verifyAppAccess('manage_licenses'), asyncHandler(async (req, res) => {
  const application = req.application;

  // Cascade: delete every user created by these keys
  const licenses = await License.find({ applicationId: application._id }).select('usedBy');
  const cascade = await cascadeLicenseAction(licenses, 'delete');
  await License.deleteMany({ applicationId: application._id });

  // Invalidate Redis plan usage cache
  try {
    const { getRedisClient } = require('../config/redis');
    const redis = getRedisClient();
    await redis.del(`plan:usage:${application.userId}`);
  } catch (_) {}

  res.json({ message: 'All application licenses deleted successfully', ...cascade });
}));

// Bulk action on licenses (OWNER/MANAGER ONLY — synced 2-way with Users)
router.post('/bulk-action', asyncHandler(async (req, res) => {
  const {
    licenseIds = [],
    action,
    applicationId,
    selectAllMatching = false,
    search = '',
    status = 'all',
    payload = {},
  } = req.body || {};

  if (!applicationId || !action) {
    return res.status(400).json({ error: 'action and applicationId are required' });
  }
  if (!selectAllMatching && (!Array.isArray(licenseIds) || licenseIds.length === 0)) {
    return res.status(400).json({ error: 'Select at least one license' });
  }

  // Verify access manually
  const app = await Application.findById(applicationId);
  if (!app) return res.status(404).json({ error: 'Application not found' });

  const isOwner = app.userId.toString() === req.userId.toString();
  const teamMember = app.team?.find(m => m.userId.toString() === req.userId.toString());
  if (!isOwner) {
    if (!teamMember || !teamMember.permissions.includes('manage_licenses')) {
      return res.status(403).json({ error: 'Access denied: Requires manage_licenses permission.' });
    }
  }

  const resellerUserId = !isOwner && teamMember?.role === 'reseller' ? req.userId : null;
  const query = selectAllMatching
    ? await buildLicenseFilter(applicationId, { search, status, resellerUserId })
    : {
        _id: { $in: licenseIds },
        applicationId,
        ...(resellerUserId ? { createdBy: resellerUserId } : {}),
      };

  const licenses = await License.find(query);
  if (licenses.length === 0) {
    return res.status(404).json({ error: 'No matching licenses found' });
  }
  const targetLicenseIds = licenses.map((l) => l._id);
  let cascade = { affectedUsers: 0 };

  if (action === 'delete') {
    cascade = await cascadeLicenseAction(licenses, 'delete');
    await License.deleteMany({ _id: { $in: targetLicenseIds }, applicationId });
  } else if (action === 'revoke') {
    cascade = await cascadeLicenseAction(licenses, 'ban', { reason: 'License revoked' });
    await License.updateMany(
      { _id: { $in: targetLicenseIds }, applicationId },
      { $set: { revoked: true, revokedAt: new Date() } }
    );
  } else if (action === 'unrevoke') {
    cascade = await cascadeLicenseAction(licenses, 'unban');
    await License.updateMany(
      { _id: { $in: targetLicenseIds }, applicationId },
      { $set: { revoked: false, revokedAt: null } }
    );
  } else if (action === 'pause') {
    cascade = await cascadeLicenseAction(licenses, 'pause');
    await License.updateMany(
      { _id: { $in: targetLicenseIds }, applicationId },
      { $set: { paused: true } }
    );
  } else if (action === 'unpause') {
    cascade = await cascadeLicenseAction(licenses, 'unpause');
    await License.updateMany(
      { _id: { $in: targetLicenseIds }, applicationId },
      { $set: { paused: false } }
    );
  } else if (action === 'reset-hwid') {
    cascade = await cascadeLicenseAction(licenses, 'reset-hwid');
  } else if (action === 'force-close') {
    cascade = await cascadeLicenseAction(licenses, 'force-close', { adminId: req.userId });
  } else if (action === 'extend-time') {
    const days = Number(payload.days) || 0;
    const hours = Number(payload.hours) || 0;
    const makeLifetime = Boolean(payload.makeLifetime);
    const addMs = (days * 24 + hours) * 60 * 60 * 1000;
    if (!makeLifetime && (!Number.isFinite(addMs) || addMs <= 0)) {
      return res.status(400).json({ error: 'Specify positive days/hours or select Lifetime' });
    }
    const now = Date.now();
    for (const lic of licenses) {
      if (makeLifetime) {
        lic.expiryUnit = 'lifetime';
        lic.expiryDuration = null;
        lic.expiryDate = null;
      } else if (lic.expiryUnit !== 'lifetime') {
        if (lic.used && lic.expiryDate) {
          const base = Math.max(new Date(lic.expiryDate).getTime(), now);
          lic.expiryDate = new Date(base + addMs);
        } else {
          // Unused timed license: extend duration cleanly in hours/days
          const unitMs = { hours: 3600_000, days: 86400_000, weeks: 7 * 86400_000, months: 30 * 86400_000 }[lic.expiryUnit] || 86400_000;
          const totalMs = (lic.expiryDuration || 0) * unitMs + addMs;
          lic.expiryUnit = 'hours';
          lic.expiryDuration = Math.max(1, Math.round(totalMs / 3600_000));
        }
      }
      await lic.save();
    }
    cascade = await cascadeLicenseAction(licenses, 'extend-time', { addMs, makeLifetime });
  } else {
    return res.status(400).json({ error: 'Invalid action' });
  }

  // Invalidate Redis plan usage cache
  try {
    const { getRedisClient } = require('../config/redis');
    const redis = getRedisClient();
    await redis.del(`plan:usage:${app.userId}`);
  } catch (_) {}

  res.json({
    message: `Bulk action '${action}' completed successfully`,
    affectedLicenses: targetLicenseIds.length,
    ...cascade,
  });
}));

module.exports = router;
