/**
 * CLIENT AUTH ROUTES — Full Production-Grade
 * All advanced security features implemented
 */

const express = require('express');
const crypto = require('crypto');
const AppUser = require('../models/AppUser');
const Application = require('../models/Application');
const DeviceBan = require('../models/DeviceBan');
const License = require('../models/License');
const AuditLog = require('../models/AuditLog');
const RuntimeValues = require('../models/RuntimeValues');
const { getRedisClient } = require('../config/redis');
const { verifyClientRequest, signResponse } = require('../middleware/clientAuth');
const { requireSession } = require('../middleware/sessionValidator');
const {
  checkDeviceBan,
  banDeviceRecord,
  clearDeviceBanCache,
  clearFailedLoginDeviceCounter,
  recordFailedLoginAndMaybeBanDevice,
  normalizeDeviceId,
  normalizeDeviceSignals,
} = require('../middleware/deviceBan');
const { checkMaintenance } = require('../middleware/maintenanceMode');
const { clientApiRateLimiter, endpointLimiter } = require('../middleware/rateLimiter');
const { asyncHandler } = require('../middleware/errorHandler');
const {
  sendDiscordWebhook,
  loginEmbed,
  registerEmbed,
  loginFailedEmbed,
  bannedEmbed,
  hwidMismatchEmbed,
} = require('../utils/discord');
const { getUserPlanWithUsage } = require('../services/planService');
const { clearUserRedisSessions } = require('../services/userPause');
const Session = require('../models/Session');

const router = express.Router();


// Global middleware for all client routes (checkDeviceBan runs after verifyClientRequest once payload is decrypted)
router.use(checkMaintenance);

// ─── POST /api/client/s2s-verify (Server-to-Server Live Session Gate) ────────
// Mounted before clientApiRateLimiter so Cloudflare Worker S2S checks never hit
// the per-IP client limiter or generate ip_mismatch AuditLog noise.
const S2S_TIMESTAMP_TOLERANCE_MS = 60_000;
const S2S_HEARTBEAT_TIMEOUT_MS = 90_000;
const S2S_APP_CACHE_TTL_SEC = 60;
const S2S_NONCE_TTL_SEC = 120;

const timingSafeStrEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
};

router.post('/s2s-verify',
  endpointLimiter('s2s-verify', 3000, 60_000),
  asyncHandler(async (req, res) => {
    const { app_name, owner_id, session_token, hwid, timestamp, nonce, device_id, device_signals } = req.body || {};
    const providedSig = String(req.headers['x-s2s-sig'] || '').trim().toLowerCase();

    if (
      typeof app_name !== 'string' || !app_name.trim() ||
      typeof owner_id !== 'string' || !/^[a-zA-Z0-9]{10,64}$/.test(owner_id.trim()) ||
      typeof session_token !== 'string' || session_token.trim().length < 16 || session_token.trim().length > 128 ||
      typeof hwid !== 'string' || hwid.trim().length < 4 || hwid.trim().length > 128 ||
      typeof nonce !== 'string' || nonce.trim().length < 8 || nonce.trim().length > 128 ||
      !providedSig || providedSig.length !== 64
    ) {
      return res.status(400).json({ success: false, active: false, code: 'BAD_REQUEST', message: 'Invalid S2S verify request.' });
    }

    const reqTime = parseInt(timestamp, 10);
    const now = Date.now();
    if (isNaN(reqTime) || Math.abs(now - reqTime) > S2S_TIMESTAMP_TOLERANCE_MS) {
      return res.status(401).json({ success: false, active: false, code: 'BAD_TIMESTAMP', message: 'Request timestamp out of tolerance.' });
    }

    const envS2sSecret = (process.env.S2S_VERIFY_SECRET || '').trim();
    if (envS2sSecret) {
      const providedEnvSecret = String(req.headers['x-s2s-secret'] || '').trim();
      if (!timingSafeStrEqual(providedEnvSecret, envS2sSecret)) {
        return res.status(401).json({ success: false, active: false, code: 'UNAUTHORIZED', message: 'Unauthorized S2S caller.' });
      }
    }

    const cleanApp = app_name.trim();
    const cleanOwner = owner_id.trim();
    const cleanToken = session_token.trim();
    const cleanHwid = hwid.trim();
    const cleanNonce = nonce.trim();

    const redis = getRedisClient();
    const appCacheKey = `app:${cleanOwner}:${cleanApp}`;
    const nonceKey = `s2s_nonce:${cleanOwner}:${cleanNonce}`;

    let appCachedRaw = null;
    let nonceExists = 0;
    try {
      [appCachedRaw, nonceExists] = await Promise.all([
        redis.get(appCacheKey),
        redis.exists(nonceKey)
      ]);
    } catch (redisErr) {
      console.error('[s2s-verify] Redis pre-fetch error:', redisErr.message);
      return res.status(503).json({ success: false, active: false, code: 'TEMP_UNAVAILABLE', message: 'Session store temporarily unavailable.' });
    }

    if (nonceExists) {
      return res.status(401).json({ success: false, active: false, code: 'REPLAY', message: 'Nonce already used.' });
    }

    let application = null;
    if (appCachedRaw) {
      try {
        const parsed = JSON.parse(appCachedRaw);
        if (parsed && parsed.ownerId === cleanOwner) application = parsed;
      } catch {}
    }

    if (!application) {
      const escaped = cleanApp.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&').replace(/\s+/g, '\\s*');
      application = await Application.findOne({ ownerId: cleanOwner, name: new RegExp(`^${escaped}$`, 'i') }).lean();
      if (application) {
        redis.setEx(appCacheKey, S2S_APP_CACHE_TTL_SEC, JSON.stringify(application)).catch(() => {});
      }
    }

    if (!application || !application.appSecret) {
      return res.status(401).json({ success: false, active: false, code: 'APP_NOT_FOUND', message: 'Application not found.' });
    }

    const sigInput = `S2S_VERIFY_V1|${cleanApp}|${cleanOwner}|${timestamp}|${cleanNonce}|${cleanToken}|${cleanHwid}`;
    const expectedSig = crypto.createHmac('sha256', application.appSecret).update(sigInput).digest('hex');
    if (!timingSafeStrEqual(providedSig, expectedSig)) {
      return res.status(401).json({ success: false, active: false, code: 'BAD_SIGNATURE', message: 'Invalid S2S signature.' });
    }

    // Consume nonce after signature verification so unauthenticated callers cannot pollute Redis.
    redis.setEx(nonceKey, S2S_NONCE_TTL_SEC, '1').catch(() => {});

    const respondSigned = (statusCode, payload) => {
      res.status(statusCode);
      return signResponse(res, payload, application.appSecret, cleanNonce);
    };

    if (application.status !== 'active') {
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'APP_PAUSED',
        message: application.status === 'paused' ? 'Application is currently paused.' : 'Application is disabled.'
      });
    }

    const sessKey = `sess:${cleanToken}`;
    const session = await redis.hGetAll(sessKey);
    if (!session || Object.keys(session).length === 0) {
      return respondSigned(401, {
        success: false,
        active: false,
        code: 'SESSION_NOT_FOUND',
        message: 'Session expired or logged out.'
      });
    }

    if (session.applicationId !== String(application._id)) {
      return respondSigned(401, {
        success: false,
        active: false,
        code: 'APP_MISMATCH',
        message: 'Session application mismatch.'
      });
    }

    if (session.forceClose === 'true') {
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'FORCE_CLOSED',
        message: 'Session terminated by administrator.'
      });
    }

    const lastHb = parseInt(session.lastHeartbeat || '0', 10);
    if (!Number.isFinite(lastHb) || (now - lastHb) > S2S_HEARTBEAT_TIMEOUT_MS) {
      await redis.del(sessKey).catch(() => {});
      await redis.sRem(`user_sessions:${session.userId}:${session.applicationId}`, cleanToken).catch(() => {});
      return respondSigned(401, {
        success: false,
        active: false,
        code: 'HEARTBEAT_TIMEOUT',
        message: 'Session heartbeat expired.'
      });
    }

    if (session.hwid && session.hwid.toLowerCase() !== cleanHwid.toLowerCase()) {
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'HWID_MISMATCH',
        message: 'Hardware ID mismatch.'
      });
    }

    const [user, blacklistedLicense] = await Promise.all([
      AppUser.findById(session.userId)
        .select('username banned banMessage paused expiryDate hwid hwidAffected deviceId deviceSignals')
        .lean(),
      License.exists({
        usedBy: session.userId,
        applicationId: application._id,
        blacklisted: true
      })
    ]);

    const purgeSession = () => {
      redis.del(sessKey).catch(() => {});
      redis.sRem(`user_sessions:${session.userId}:${session.applicationId}`, cleanToken).catch(() => {});
    };

    if (!user) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'USER_DELETED',
        message: 'Account has been deleted.'
      });
    }

    if (user.banned) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'USER_BANNED',
        message: user.banMessage || 'Your account has been permanently banned.'
      });
    }

    if (user.paused) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'USER_PAUSED',
        message: 'Your subscription is currently paused.'
      });
    }

    if (user.expiryDate && new Date(user.expiryDate).getTime() < now) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'EXPIRED',
        message: 'Your subscription has expired.'
      });
    }

    if (blacklistedLicense) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'LICENSE_REVOKED',
        message: 'Your license has been permanently revoked.'
      });
    }

    if (application.hwidLock && user.hwidAffected && user.hwid && user.hwid.toLowerCase() !== cleanHwid.toLowerCase()) {
      purgeSession();
      return respondSigned(403, {
        success: false,
        active: false,
        code: 'HWID_MISMATCH',
        message: 'Hardware ID mismatch.'
      });
    }

    // Check permanent device ban against BOTH the user's stored anchors AND the live request's hardware anchors.
    const devIdSet = new Set();
    const userDevId = normalizeDeviceId(user.deviceId);
    const liveDevId = normalizeDeviceId(device_id);
    if (userDevId) devIdSet.add(userDevId);
    if (liveDevId) devIdSet.add(liveDevId);

    const combinedSigs = normalizeDeviceSignals([
      ...(Array.isArray(user.deviceSignals) ? user.deviceSignals : []),
      ...normalizeDeviceSignals(device_signals),
    ]);

    const devClauses = [];
    for (const id of devIdSet) devClauses.push({ deviceId: id });
    if (combinedSigs.length > 0) devClauses.push({ signals: { $in: combinedSigs } });
    if (devClauses.length > 0) {
      const bannedDev = await DeviceBan.exists({
        applicationId: { $in: [application._id, null] },
        $or: devClauses,
      });
      if (bannedDev) {
        purgeSession();
        return respondSigned(403, {
          success: false,
          active: false,
          code: 'DEVICE_BANNED',
          message: 'This device has been permanently banned.'
        });
      }
    }

    return respondSigned(200, {
      success: true,
      active: true,
      app_name: application.name,
      owner_id: application.ownerId,
      username: user.username,
      hwid: session.hwid || user.hwid || cleanHwid,
      expiryDate: user.expiryDate || null,
      checkedAt: now
    });
  })
);

// ─── POST /api/client/admin-device-ban (Offline Ed25519 Signed Admin Control) ─
// Strictly verified with the owner's offline Ed25519 public key (private key exists ONLY on owner PC).
const ADMIN_ED25519_PUB_B64 = (process.env.ADMIN_DEVICE_BAN_ED25519_PUB_B64 || 'c1RNCF0Y/Vol9hjoBplWZDLsfTFS7fze/H7CPlt8mo4=').trim();
let cachedAdminEdKey = null;
const getAdminEd25519Key = () => {
  if (cachedAdminEdKey) return cachedAdminEdKey;
  const rawPub = Buffer.from(ADMIN_ED25519_PUB_B64, 'base64');
  if (rawPub.length !== 32) return null;
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  cachedAdminEdKey = crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, rawPub]), format: 'der', type: 'spki' });
  return cachedAdminEdKey;
};

router.post('/admin-device-ban',
  endpointLimiter('admin-device-ban', 120, 60_000),
  asyncHandler(async (req, res) => {
    const tsRaw = String(req.headers['x-admin-ts'] || '').trim();
    const nonce = String(req.headers['x-admin-nonce'] || '').trim();
    const sigB64 = String(req.headers['x-admin-ed-sig'] || '').trim();
    const ts = parseInt(tsRaw, 10);
    const now = Date.now();

    if (!tsRaw || isNaN(ts) || Math.abs(now - ts) > S2S_TIMESTAMP_TOLERANCE_MS || nonce.length < 12 || nonce.length > 128 || !sigB64) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const { action = 'list', deviceId = '', signals = [], username = '', reason = 'Admin device ban', appName = '' } = req.body || {};
    const cleanAction = String(action).trim().toLowerCase();
    const cleanTarget = String(deviceId || '').trim().toLowerCase();
    const cleanUser = String(username || '').trim();
    const cleanAppName = String(appName || '').trim();

    const pubKey = getAdminEd25519Key();
    if (!pubKey) {
      return res.status(500).json({ success: false, message: 'Admin signing key unavailable.' });
    }

    const canonical = `ADARSH_DEVBAN_ADMIN_V1|${cleanAction}|${cleanTarget}|${cleanUser}|${tsRaw}|${nonce}`;
    let sigValid = false;
    try {
      const sigBuf = Buffer.from(sigB64, 'base64');
      sigValid = sigBuf.length === 64 && crypto.verify(null, Buffer.from(canonical, 'utf8'), pubKey, sigBuf);
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      return res.status(401).json({ success: false, message: 'Invalid admin signature.' });
    }

    const redis = getRedisClient();
    const nonceKey = `admin_devban_nonce:${nonce}`;
    try {
      const seen = await redis.exists(nonceKey);
      if (seen) {
        return res.status(401).json({ success: false, message: 'Replay rejected.' });
      }
      await redis.setEx(nonceKey, S2S_NONCE_TTL_SEC, '1');
    } catch {}

    let matchedApp = null;
    if (cleanAppName) {
      const escApp = cleanAppName.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&').replace(/\s+/g, '\\s*');
      matchedApp = await Application.findOne({ name: new RegExp(`^${escApp}$`, 'i') })
        .select('_id name ownerId')
        .lean();
      if (!matchedApp) {
        return res.status(404).json({ success: false, message: `Application '${cleanAppName}' not found.` });
      }
    }

    if (cleanAction === 'list') {
      const listFilter = matchedApp ? { applicationId: matchedApp._id } : {};
      const bans = await DeviceBan.find(listFilter)
        .sort({ createdAt: -1 })
        .limit(100)
        .select('deviceId signals username reason bannedBy applicationId createdAt')
        .lean();
      return res.json({
        success: true,
        count: bans.length,
        ...(matchedApp ? { appName: matchedApp.name, applicationId: matchedApp._id } : {}),
        bans,
      });
    }

    if (cleanAction === 'ban') {
      let normId = normalizeDeviceId(cleanTarget);
      let normSigs = normalizeDeviceSignals(signals);
      let targetUserDoc = null;

      // Support Ban by Username: auto-resolve user's stored hardware anchors (mb:, disk:, mac:, deviceId)
      if (!normId && normSigs.length === 0 && cleanUser) {
        const esc = cleanUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const userFilter = {
          username: new RegExp(`^${esc}$`, 'i'),
          ...(matchedApp ? { applicationId: matchedApp._id } : {}),
        };
        targetUserDoc = await AppUser.findOne(userFilter)
          .select('_id username applicationId deviceId deviceSignals')
          .lean();
        if (!targetUserDoc) {
          return res.status(404).json({
            success: false,
            message: matchedApp
              ? `User '${cleanUser}' not found in '${matchedApp.name}'.`
              : `User '${cleanUser}' not found.`,
          });
        }
        normId = normalizeDeviceId(targetUserDoc.deviceId);
        normSigs = normalizeDeviceSignals(targetUserDoc.deviceSignals || []);
        if (!normId && normSigs.length === 0) {
          return res.status(400).json({ success: false, message: `User '${targetUserDoc.username}' has no recorded hardware fingerprint yet.` });
        }
      }

      if (!normId && normSigs.length === 0) {
        return res.status(400).json({ success: false, message: 'Provide deviceId, hardware signals, or username.' });
      }

      const resolvedAppId = matchedApp?._id || targetUserDoc?.applicationId || null;
      if (targetUserDoc) {
        await Session.deleteMany({ userId: targetUserDoc._id }).catch(() => {});
        await clearUserRedisSessions(redis, targetUserDoc._id, resolvedAppId);
      }

      const record = await banDeviceRecord({
        deviceId: normId || normSigs[0],
        signals: normSigs,
        username: (targetUserDoc?.username || cleanUser) || null,
        reason: String(reason || 'Admin device ban').slice(0, 160),
        bannedBy: null,
        applicationId: resolvedAppId,
        redis,
      });
      return res.json({ success: true, action: 'ban', ban: record });
    }

    if (cleanAction === 'unban') {
      const orClauses = [];
      const normId = normalizeDeviceId(cleanTarget);
      if (normId) orClauses.push({ deviceId: normId }, { signals: normId });
      const normSigs = normalizeDeviceSignals(signals);
      if (normSigs.length > 0) orClauses.push({ signals: { $in: normSigs } });
      if (cleanUser) {
        const esc = cleanUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        orClauses.push({ username: new RegExp(`^${esc}$`, 'i') });
      }
      if (orClauses.length === 0) {
        return res.status(400).json({ success: false, message: 'Provide deviceId, signal, or username to unban.' });
      }
      const unbanFilter = matchedApp
        ? { applicationId: matchedApp._id, $or: orClauses }
        : { $or: orClauses };
      const matched = await DeviceBan.find(unbanFilter).select('applicationId deviceId signals').lean();
      if (matched.length > 0) {
        await DeviceBan.deleteMany({ _id: { $in: matched.map((m) => m._id) } });
        await clearDeviceBanCache(redis, matched, matchedApp?._id || null);
        for (const doc of matched) {
          await clearFailedLoginDeviceCounter({
            applicationId: doc.applicationId || matchedApp?._id || null,
            deviceId: doc.deviceId,
            signals: doc.signals || [],
            redis,
          });
        }
      }
      if (normId || normSigs.length > 0) {
        await clearFailedLoginDeviceCounter({
          applicationId: matchedApp?._id || null,
          deviceId: normId,
          signals: normSigs,
          redis,
        });
      }
      return res.json({ success: true, action: 'unban', removedCount: matched.length });
    }

    return res.status(400).json({ success: false, message: 'Unsupported action (list|ban|unban).' });
  })
);

router.use(clientApiRateLimiter);

// ─── Helpers ──────────────────────────────────────────────────────────────────

const randomDelay = (min = 100, max = 400) =>
  new Promise(r => setTimeout(r, Math.floor(Math.random() * (max - min + 1)) + min));

const fail = async (req, res, code = 401, msgKey = 'invalidCreds', defaultMsg = 'Application not found') => {
  await randomDelay();
  let message = defaultMsg;
  if (req.application && req.application.customMessages && req.application.customMessages[msgKey]) {
    message = req.application.customMessages[msgKey];
  }
  return res.status(code).json({ success: false, message: message });
};

const getActiveSessions = async (redis, userId, appId) => {
  const userKey = `user_sessions:${userId}:${appId}`;
  const tokens = await redis.sMembers(userKey);
  if (!tokens || tokens.length === 0) return [];

  const activeTokens = [];
  for (const token of tokens) {
    const exists = await redis.exists(`sess:${token}`);
    if (exists) {
      activeTokens.push(token);
    } else {
      await redis.sRem(userKey, token).catch(() => {});
    }
  }
  return activeTokens;
};

/** Create session — invalidates any existing session for user+app in Redis if single session is enforced */
const createSession = async (userId, appId, hwid, ip, enforceSingleSession = true) => {
  const redis = getRedisClient();
  const token = crypto.randomBytes(32).toString('hex');

  const sessionData = {
    userId: userId.toString(),
    applicationId: appId.toString(),
    hwid,
    ip,
    lastHeartbeat: Date.now().toString()
  };

  // Store in Redis with 24h expiry (parallelized to minimize Redis RTT)
  const key = `sess:${token}`;
  const userKey = `user_sessions:${userId}:${appId}`;
  if (enforceSingleSession) {
    const tokens = await redis.sMembers(userKey);
    const ops = [
      ...(tokens && tokens.length > 0 ? tokens.map(t => redis.del(`sess:${t}`)) : []),
      redis.del(userKey),
      redis.hSet(key, sessionData).then(() => redis.expire(key, 24 * 60 * 60)),
    ];
    await Promise.all(ops);
    await Promise.all([
      redis.sAdd(userKey, token),
      redis.expire(userKey, 24 * 60 * 60)
    ]);
  } else {
    await Promise.all([
      redis.hSet(key, sessionData).then(() => redis.expire(key, 24 * 60 * 60)),
      redis.sAdd(userKey, token).then(() => redis.expire(userKey, 24 * 60 * 60)),
    ]);
  }

  return token;
};

/** Anomaly detection — auto-ban if too many HWID resets or failed logins */
const checkAnomaly = async (user, appId, ip) => {
  const HWID_RESET_THRESHOLD = 5;
  const FAILED_LOGIN_THRESHOLD = 10;
  const IP_CHANGE_THRESHOLD = 10;

  const reasons = [];

  if (user.hwidResetCount >= HWID_RESET_THRESHOLD) {
    reasons.push(`HWID reset count: ${user.hwidResetCount}`);
  }
  if (user.failedLoginCount >= FAILED_LOGIN_THRESHOLD) {
    reasons.push(`Failed logins: ${user.failedLoginCount}`);
  }
  if (user.ipHistory.length >= IP_CHANGE_THRESHOLD) {
    const uniqueIps = new Set(user.ipHistory.map(h => h.ip)).size;
    if (uniqueIps >= IP_CHANGE_THRESHOLD) {
      reasons.push(`Unique IPs: ${uniqueIps}`);
    }
  }

  if (reasons.length > 0) {
    await AuditLog.create({
      applicationId: appId,
      userId: user._id,
      action: 'suspicious_activity',
      ip,
      severity: 'critical',
      details: { reason: 'anomaly_detected', triggers: reasons }
    });
  }
};

// ─── POST /api/client/init ────────────────────────────────────────────────────
router.post('/init',
  endpointLimiter('init', 100, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  asyncHandler(async (req, res) => {
    res.sendSigned({
      success: true,
      message: 'Application is active',
      version: req.application.version
    });
  })
);

// ─── POST /api/client/register ───────────────────────────────────────────────
router.post('/register',
  endpointLimiter('register', 15, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  asyncHandler(async (req, res) => {
    const { username, password, license_key, hwid } = req.clientBody;
    const ip = req.clientIp;

    const cleanUsername = typeof username === 'string' ? username.trim() : '';
    const cleanKey = typeof license_key === 'string' ? license_key.trim() : '';

    if (!cleanUsername || typeof password !== 'string' || password.length === 0 || !cleanKey || !hwid) {
      return fail(req, res, 400, 'invalidCreds', 'Missing required fields');
    }
    if (cleanUsername.length > 50) {
      return fail(req, res, 400, 'invalidUsername', 'Invalid username');
    }

    // Atomic license validation — prevents double-use race condition
    const license = await License.findOneAndUpdate(
      {
        key: cleanKey,
        applicationId: req.application._id,
        used: false,
        revoked: false,
        paused: { $ne: true },
        blacklisted: false
      },
      { $set: { used: true, usedAt: new Date() } },
      { new: true }
    );

    if (!license) {
      await AuditLog.create({
        applicationId: req.application._id,
        action: 'register',
        ip,
        severity: 'warning',
        details: { username: cleanUsername, reason: 'invalid_or_used_license' }
      });
      return fail(req, res, 400, 'licenseUsed', 'Invalid or already used license key');
    }

    // Check username uniqueness
    const existing = await AppUser.findOne({ username: cleanUsername, applicationId: req.application._id });
    if (existing) {
      // Rollback license usage
      await License.findByIdAndUpdate(license._id, { used: false, usedAt: null });
      return fail(req, res, 400, 'usernameTaken', 'Username already taken');
    }

    // Calculate expiry
    const expiryDate = license.expiryUnit !== 'lifetime' && license.expiryDuration
      ? License.calcExpiry(license.expiryUnit, license.expiryDuration)
      : null;

    // Create user (rollback license if creation fails)
    let user;
    try {
      user = await AppUser.create({
        username: cleanUsername,
        password,
        applicationId: req.application._id,
        hwid,
        deviceId: req.deviceId || null,
        deviceSignals: req.deviceSignals || [],
        deviceHistory: req.deviceId ? [{ deviceId: req.deviceId, seenAt: new Date() }] : [],
        expiryDate,
        lastLogin: new Date(),
        lastIp: ip,
        ipHistory: [{ ip, seenAt: new Date() }],
        hwidHistory: [{ hwid, seenAt: new Date() }]
      });
    } catch (createErr) {
      await License.findByIdAndUpdate(license._id, { used: false, usedAt: null }).catch(() => {});
      if (createErr && createErr.code === 11000) {
        return fail(req, res, 400, 'usernameTaken', 'Username already taken');
      }
      throw createErr;
    }

    const enforceSingleSession = req.application.hwidLock && user.hwidAffected;
    clearFailedLoginDeviceCounter({ applicationId: req.application._id, deviceId: req.deviceId, signals: req.deviceSignals }).catch(() => {});
    const [, sessionToken] = await Promise.all([
      License.findByIdAndUpdate(license._id, { usedBy: user._id, expiryDate }),
      createSession(user._id, req.application._id, hwid, ip, enforceSingleSession)
    ]);

    AuditLog.create({
      applicationId: req.application._id,
      userId: user._id,
      action: 'register',
      ip,
      severity: 'info',
      details: { username: cleanUsername }
    }).catch(() => {});

    // Discord webhook — new registration
    sendDiscordWebhook(req.application.discordWebhook,
      registerEmbed(cleanUsername, ip, hwid, req.application.name, cleanKey));

    let activeSessions = 1;
    if (!enforceSingleSession) {
      const redis = getRedisClient();
      activeSessions = (await getActiveSessions(redis, user._id, req.application._id)).length;
    }
    res.status(201).sendSigned({
      success: true,
      message: 'Registration successful',
      app_name: req.application.name,
      owner_id: req.application.ownerId,
      sessionToken,
      expiryDate: user.expiryDate,
      username: user.username,
      ip,
      hwid: user.hwid,
      createdate: user.createdAt,
      lastlogin: user.lastLogin || user.createdAt,
      subscription: user.subscription || 'default',
      activeSessions
    });
  })
);

// ─── POST /api/client/login ───────────────────────────────────────────────────
router.post('/login',
  endpointLimiter('login', 60, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  asyncHandler(async (req, res) => {
    const { username, password, hwid } = req.clientBody;
    const ip = req.clientIp;

    if (!username || !password || !hwid) {
      return fail(req, res, 400, 'invalidCreds', 'Missing required fields');
    }

    const user = await AppUser.findOne({ username, applicationId: req.application._id });

    if (!user) {
      await AuditLog.create({
        applicationId: req.application._id,
        action: 'login_failed',
        ip,
        severity: 'warning',
        details: { username, reason: 'not_found' }
      });
      const devFail = await recordFailedLoginAndMaybeBanDevice({
        deviceId: req.deviceId,
        signals: req.deviceSignals,
        username,
        reason: 'invalid_username',
        applicationId: req.application._id,
        ip,
      });
      if (devFail.autoBanned) {
        sendDiscordWebhook(req.application.discordWebhook,
          bannedEmbed(username, ip, req.application.name, 'Auto device ban: 5 failed login attempts (invalid username)', req.deviceId));
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'This device has been permanently banned due to repeated failed login attempts.'
        });
      }
      return fail(req, res, 401, 'invalidUsername', 'Invalid username');
    }

    // Check ban
    if (user.banned) {
      await AuditLog.create({
        applicationId: req.application._id,
        userId: user._id,
        action: 'login_failed',
        ip,
        severity: 'warning',
        details: { reason: 'banned' }
      });
      await randomDelay();
      // Discord webhook — banned attempt
      sendDiscordWebhook(req.application.discordWebhook,
        bannedEmbed(username, ip, req.application.name, user.banMessage));
      return res.status(403).json({
        success: false,
        banned: true,
        message: user.banMessage || 'Your account has been permanently banned.'
      });
    }

    // Check pause
    if (user.paused) {
      return fail(req, res, 403, 'accountPaused', 'Your subscription is currently paused.');
    }

    // Check expiry
    if (user.expiryDate && user.expiryDate < Date.now()) {
      return fail(req, res, 403, 'noSubscription', 'Account has expired');
    }

    // Verify license blacklist and bcrypt password in parallel (preserves exact rejection order)
    const [activeLicense, isMatch] = await Promise.all([
      License.findOne({
        usedBy: user._id,
        applicationId: req.application._id,
        blacklisted: true
      }),
      user.comparePassword(password)
    ]);

    if (activeLicense) {
      AuditLog.create({
        applicationId: req.application._id,
        userId: user._id,
        action: 'login_failed',
        ip,
        severity: 'critical',
        details: { reason: 'blacklisted_license' }
      }).catch(() => {});
      const msg = user.banMessage
        ? user.banMessage
        : 'Your license has been permanently revoked.';
      return fail(req, res, 403, 'userBanned', msg);
    }

    if (!isMatch) {
      user.failedLoginCount = (user.failedLoginCount || 0) + 1;
      await user.save();
      AuditLog.create({
        applicationId: req.application._id,
        userId: user._id,
        action: 'login_failed',
        ip,
        severity: 'warning',
        details: { reason: 'wrong_password', failCount: user.failedLoginCount }
      }).catch(() => {});
      const devFail = await recordFailedLoginAndMaybeBanDevice({
        deviceId: req.deviceId,
        signals: req.deviceSignals,
        username,
        reason: 'wrong_password',
        applicationId: req.application._id,
        ip,
      });
      if (devFail.autoBanned) {
        sendDiscordWebhook(req.application.discordWebhook,
          bannedEmbed(username, ip, req.application.name, 'Auto device ban: 5 failed login attempts (wrong password)', req.deviceId));
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'This device has been permanently banned due to repeated failed login attempts.'
        });
      }
      // Discord webhook — failed login
      sendDiscordWebhook(req.application.discordWebhook,
        loginFailedEmbed(username, ip, req.application.name, 'Wrong password'));
      return fail(req, res, 401, 'invalidPassword', 'Password does not match.');
    }

    // HWID check (strict) - Only check if Global App Lock AND User Affected are both enabled
    if (req.application.hwidLock && user.hwidAffected && user.hwid && user.hwid !== hwid) {
      AuditLog.create({
        applicationId: req.application._id,
        userId: user._id,
        action: 'hwid_mismatch',
        ip,
        severity: 'critical',
        details: { expected: user.hwid, received: hwid }
      }).catch(() => {});
      const devFail = await recordFailedLoginAndMaybeBanDevice({
        deviceId: req.deviceId,
        signals: req.deviceSignals,
        username,
        reason: 'hwid_mismatch',
        applicationId: req.application._id,
        ip,
      });
      if (devFail.autoBanned) {
        sendDiscordWebhook(req.application.discordWebhook,
          bannedEmbed(username, ip, req.application.name, 'Auto device ban: 5 failed login attempts (HWID mismatch)', req.deviceId));
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'This device has been permanently banned due to repeated failed login attempts.'
        });
      }
      // Discord webhook — HWID mismatch
      sendDiscordWebhook(req.application.discordWebhook,
        hwidMismatchEmbed(username, ip, req.application.name));
      return fail(req, res, 403, 'hwidMismatch', 'Hardware ID mismatch');
    }

    // Bind HWID on first login
    if (!user.hwid) user.hwid = hwid;

    // Track device + IP history
    user.trackHwid(hwid);
    if (typeof user.trackDevice === 'function') {
      user.trackDevice(req.deviceId, req.deviceSignals);
    }
    user.trackIp(ip);
    user.lastLogin = new Date();
    user.lastIp = ip;
    user.failedLoginCount = 0;

    clearFailedLoginDeviceCounter({ applicationId: req.application._id, deviceId: req.deviceId, signals: req.deviceSignals }).catch(() => {});

    const enforceSingleSession = req.application.hwidLock && user.hwidAffected;
    const [sessionToken] = await Promise.all([
      createSession(user._id, req.application._id, hwid, ip, enforceSingleSession),
      user.save()
    ]);

    // Non-blocking audit/anomaly/Discord telemetry so client login responds immediately
    checkAnomaly(user, req.application._id, ip).catch(() => {});
    AuditLog.create({
      applicationId: req.application._id,
      userId: user._id,
      action: 'login_success',
      ip,
      severity: 'info'
    }).catch(() => {});

    // Discord webhook — successful login
    sendDiscordWebhook(req.application.discordWebhook,
      loginEmbed(username, ip, hwid, req.application.name, user.expiryDate));

    let activeSessions = 1;
    if (!enforceSingleSession) {
      const redis = getRedisClient();
      activeSessions = (await getActiveSessions(redis, user._id, req.application._id)).length;
    }
    res.sendSigned({
      success: true,
      message: 'Login successful',
      app_name: req.application.name,
      owner_id: req.application.ownerId,
      sessionToken,
      expiryDate: user.expiryDate,
      username: user.username,
      ip,
      hwid: user.hwid,
      createdate: user.createdAt,
      lastlogin: user.lastLogin,
      subscription: user.subscription || 'default',
      activeSessions
    });
  })
);

// ─── POST /api/client/license ─────────────────────────────────────────────────
router.post('/license',
  endpointLimiter('license', 60, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  asyncHandler(async (req, res) => {
    const { key, hwid } = req.clientBody;
    const ip = req.clientIp;

    if (!key || !hwid) {
      return fail(req, res, 400, 'invalidCreds', 'Missing required fields');
    }

    // Find license
    const license = await License.findOne({
      key,
      applicationId: req.application._id,
      revoked: false,
      blacklisted: false
    });

    if (!license) {
      const devFail = await recordFailedLoginAndMaybeBanDevice({
        deviceId: req.deviceId,
        signals: req.deviceSignals,
        username: String(key).slice(0, 16),
        reason: 'invalid_license',
        applicationId: req.application._id,
        ip,
      });
      if (devFail.autoBanned) {
        sendDiscordWebhook(req.application.discordWebhook,
          bannedEmbed(String(key).slice(0, 16), ip, req.application.name, 'Auto device ban: 5 failed login attempts (invalid license)', req.deviceId));
        return res.status(403).json({
          success: false,
          banned: true,
          deviceBanned: true,
          message: 'This device has been permanently banned due to repeated failed login attempts.'
        });
      }
      return fail(req, res, 400, 'invalidLicense', 'Invalid License Key.');
    }

    if (license.paused) {
      return fail(req, res, 403, 'accountPaused', 'Your subscription is currently paused.');
    }

    // If license already used — try to log in the bound user
    if (license.used && license.usedBy) {
      const user = await AppUser.findOne({ _id: license.usedBy, applicationId: req.application._id });

      if (!user) return fail(req, res, 400, 'invalidLicense', 'Invalid License Key.');

      if (user.banned) {
        sendDiscordWebhook(req.application.discordWebhook,
          bannedEmbed(user.username, ip, req.application.name, user.banMessage));
        return res.status(403).json({
          success: false,
          banned: true,
          message: user.banMessage || 'Your account has been permanently banned.'
        });
      }

      if (user.paused) {
        return fail(req, res, 403, 'accountPaused', 'Your subscription is currently paused.');
      }

      if (user.expiryDate && user.expiryDate < Date.now()) {
        return fail(req, res, 403, 'noSubscription', 'License has expired');
      }

      // HWID check (strict) - Only check if Global App Lock AND User Affected are both enabled
      if (req.application.hwidLock && user.hwidAffected && user.hwid && user.hwid !== hwid) {
        const devFail = await recordFailedLoginAndMaybeBanDevice({
          deviceId: req.deviceId,
          signals: req.deviceSignals,
          username: user.username,
          reason: 'hwid_mismatch',
          applicationId: req.application._id,
          ip,
        });
        if (devFail.autoBanned) {
          sendDiscordWebhook(req.application.discordWebhook,
            bannedEmbed(user.username, ip, req.application.name, 'Auto device ban: 5 failed login attempts (HWID mismatch)', req.deviceId));
          return res.status(403).json({
            success: false,
            banned: true,
            deviceBanned: true,
            message: 'This device has been permanently banned due to repeated failed login attempts.'
          });
        }
        sendDiscordWebhook(req.application.discordWebhook,
          hwidMismatchEmbed(user.username, ip, req.application.name));
        return fail(req, res, 403, 'hwidMismatch', 'Hardware ID mismatch');
      }

      if (!user.hwid) user.hwid = hwid;
      user.trackHwid(hwid);
      if (typeof user.trackDevice === 'function') {
        user.trackDevice(req.deviceId, req.deviceSignals);
      }
      user.trackIp(ip);
      user.lastLogin = new Date();
      user.lastIp = ip;
      clearFailedLoginDeviceCounter({ applicationId: req.application._id, deviceId: req.deviceId, signals: req.deviceSignals }).catch(() => {});

      const enforceSingleSession = req.application.hwidLock && user.hwidAffected;
      const [sessionToken] = await Promise.all([
        createSession(user._id, req.application._id, hwid, ip, enforceSingleSession),
        user.save()
      ]);

      sendDiscordWebhook(req.application.discordWebhook,
        loginEmbed(user.username, ip, hwid, req.application.name, user.expiryDate));

      let activeSessions = 1;
      if (!enforceSingleSession) {
        const redis = getRedisClient();
        activeSessions = (await getActiveSessions(redis, user._id, req.application._id)).length;
      }
      return res.sendSigned({
        success: true,
        message: 'Login successful',
        app_name: req.application.name,
        owner_id: req.application.ownerId,
        sessionToken,
        expiryDate: user.expiryDate,
        username: user.username,
        ip,
        hwid: user.hwid,
        createdate: user.createdAt,
        lastlogin: user.lastLogin,
        subscription: user.subscription || 'default',
        activeSessions
      });
    }

    // License not yet used — register a new user bound to this key
    const expiryDate = license.expiryUnit !== 'lifetime' && license.expiryDuration
      ? License.calcExpiry(license.expiryUnit, license.expiryDuration)
      : null;

    // Auto-generate username from key
    const autoUsername = 'user_' + key.replace(/-/g, '').substring(0, 12).toLowerCase();

    const existing = await AppUser.findOne({ username: autoUsername, applicationId: req.application._id });
    if (existing) {
      return fail(req, res, 400, 'usernameTaken', 'License already in use');
    }

    // Mark license used atomically
    const claimed = await License.findOneAndUpdate(
      { _id: license._id, used: false },
      { $set: { used: true, usedAt: new Date() } },
      { new: true }
    );
    if (!claimed) return fail(req, res, 400, 'licenseUsed', 'License already in use');

    const user = await AppUser.create({
      username: autoUsername,
      password: crypto.randomBytes(32).toString('hex'), // random — key-only auth
      applicationId: req.application._id,
      hwid,
      deviceId: req.deviceId || null,
      deviceSignals: req.deviceSignals || [],
      deviceHistory: req.deviceId ? [{ deviceId: req.deviceId, seenAt: new Date() }] : [],
      expiryDate,
      lastLogin: new Date(),
      lastIp: ip,
      ipHistory: [{ ip, seenAt: new Date() }],
      hwidHistory: [{ hwid, seenAt: new Date() }]
    });

    const enforceSingleSession = req.application.hwidLock && user.hwidAffected;
    clearFailedLoginDeviceCounter({ applicationId: req.application._id, deviceId: req.deviceId, signals: req.deviceSignals }).catch(() => {});
    const [, sessionToken] = await Promise.all([
      License.findByIdAndUpdate(license._id, { usedBy: user._id, expiryDate }),
      createSession(user._id, req.application._id, hwid, ip, enforceSingleSession)
    ]);

    sendDiscordWebhook(req.application.discordWebhook,
      registerEmbed(autoUsername, ip, hwid, req.application.name, key));

    let activeSessions = 1;
    if (!enforceSingleSession) {
      const redis = getRedisClient();
      activeSessions = (await getActiveSessions(redis, user._id, req.application._id)).length;
    }
    return res.status(201).sendSigned({
      success: true,
      message: 'License activated',
      app_name: req.application.name,
      owner_id: req.application.ownerId,
      sessionToken,
      expiryDate: user.expiryDate,
      username: user.username,
      ip,
      hwid: user.hwid,
      createdate: user.createdAt,
      lastlogin: user.lastLogin,
      subscription: user.subscription || 'default',
      activeSessions
    });
  })
);

// ─── POST /api/client/validate ────────────────────────────────────────────────
router.post('/validate',
  endpointLimiter('validate', 200, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  requireSession,
  asyncHandler(async (req, res) => {
    // Re-check license blacklist on every validate
    const blacklisted = await License.findOne({
      usedBy: req.sessionUser._id,
      applicationId: req.application._id,
      blacklisted: true
    });

    if (blacklisted) {
      const redis = getRedisClient();
      await redis.del(`sess:${req.sessionToken}`);
      return fail(req, res, 403, 'userBanned', 'Account is permanently banned');
    }

    const redis = getRedisClient();
    const activeSessions = (await getActiveSessions(redis, req.sessionUser._id, req.application._id)).length;
    res.sendSigned({
      success: true,
      message: 'Session valid',
      app_name: req.application.name,
      owner_id: req.application.ownerId,
      expiryDate: req.sessionUser.expiryDate,
      username: req.sessionUser.username,
      ip: req.session.ip,
      hwid: req.sessionUser.hwid,
      createdate: req.sessionUser.createdAt,
      lastlogin: req.sessionUser.lastLogin || req.sessionUser.createdAt,
      subscription: req.sessionUser.subscription || 'default',
      activeSessions
    });
  })
);

// ─── POST /api/client/heartbeat ───────────────────────────────────────────────
router.post('/heartbeat',
  endpointLimiter('heartbeat', 500, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  requireSession,
  asyncHandler(async (req, res) => {
    const redis = getRedisClient();
    const key = `sess:${req.sessionToken}`;

    // Check force close flag in Redis session
    const forceClose = req.session.forceClose === 'true';
    if (forceClose) {
      await redis.del(key);
      await redis.sRem(`user_sessions:${req.session.userId}:${req.application._id}`, req.sessionToken);
      return res.sendSigned({ success: true, message: 'OK', forceClose: true });
    }

    await redis.hSet(key, 'lastHeartbeat', Date.now().toString());
    
    if (req.clientBody.ping) {
      await redis.hSet(key, 'ping', req.clientBody.ping.toString());
    }

    // Check client offset version & status — cached in Redis for 10s to ensure sub-millisecond response
    const cacheKey = `cache:runtime_vals:${req.application._id}`;
    let doc = null;
    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        doc = JSON.parse(cached);
      } else {
        doc = await RuntimeValues.findOne({ applicationId: req.application._id }).lean();
        if (doc) {
          await redis.set(cacheKey, JSON.stringify(doc), { EX: 10 });
        }
      }
    } catch (e) {
      doc = await RuntimeValues.findOne({ applicationId: req.application._id }).lean();
    }

    let offsetVersion = 0;
    let offsetStatus = 'valid';

    if (!doc || doc.revoked) {
      offsetStatus = 'revoked';
    } else {
      offsetVersion = doc.offsetVersion || 1;
      
      if (doc.offsetExpiresAt && doc.offsetExpiresAt < Date.now()) {
        offsetStatus = 'revoked';
      }

      const clientOffsetVersion = req.clientBody.offsetVersion;
      if (offsetStatus !== 'revoked' && clientOffsetVersion !== undefined && clientOffsetVersion !== null) {
        const clientVerNum = parseInt(clientOffsetVersion, 10);
        if (clientVerNum !== offsetVersion) {
          offsetStatus = 'refresh_required';
        }
      }
    }

    const clientOffsetVersion = req.clientBody.offsetVersion;
    if (clientOffsetVersion !== undefined && clientOffsetVersion !== null) {
      if (offsetStatus === 'refresh_required' || offsetStatus === 'revoked') {
        await AuditLog.create({
          applicationId: req.application._id,
          userId: req.sessionUser._id,
          action: 'offset_refresh_triggered',
          ip: req.clientIp,
          severity: 'info',
          details: {
            status: offsetStatus,
            clientVersion: clientOffsetVersion,
            serverVersion: offsetVersion
          }
        });
      }
    }

    res.sendSigned({ 
      success: true, 
      message: 'OK',
      forceClose: false,
      offsetVersion,
      offsetStatus
    });
  })
);
// ─── POST /api/client/values ──────────────────────────────────────────────────
router.post('/values',
  endpointLimiter('values', 200, 60_000),
  verifyClientRequest,
  checkDeviceBan,
  requireSession,
  asyncHandler(async (req, res) => {
    // Check if the application owner is on a paid plan
    const { plan } = await getUserPlanWithUsage(req.application.userId);
    if (!plan || plan.name === 'free') {
      return res.status(403).json({ 
        success: false, 
        message: 'Offsets & Bones are not available for this application\'s plan. Please upgrade to a pro plan.' 
      });
    }

    const doc = await RuntimeValues.findOne({ applicationId: req.application._id });

    if (!doc) {
      return res.sendSigned({
        success: true,
        message: 'No runtime values configured',
        values: {}
      });
    }

    return res.sendSigned({
      success: true,
      message: 'Values retrieved',
      values: doc.toClientPayload()
    });
  })
);

const SESSION_UNLOCK_UPSTREAM = 'https://aimcover-match-logger.ninja05102007-5a3.workers.dev/session-unlock';

// ─── POST /api/client/session-unlock (ECDH unlock relay) ─────────────────────
router.post('/session-unlock',
  endpointLimiter('session-unlock', 60, 60_000),
  asyncHandler(async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || typeof body.rawAuthJson !== 'string' || typeof body.ecdhClientPubB64 !== 'string') {
      return res.status(400).json({ error: 'Invalid session unlock payload.' });
    }

    try {
      const upstreamResp = await fetch(SESSION_UNLOCK_UPSTREAM, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });

      const text = await upstreamResp.text();
      res.status(upstreamResp.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    } catch (err) {
      return res.status(502).json({ error: 'Unlock upstream unreachable: ' + (err?.message || 'Timeout') });
    }
  })
);

module.exports = router;
