/**
 * CLIENT AUTH ROUTES — Full Production-Grade
 * All advanced security features implemented
 */

const express = require('express');
const crypto = require('crypto');
const AppUser = require('../models/AppUser');
const License = require('../models/License');
const AuditLog = require('../models/AuditLog');
const RuntimeValues = require('../models/RuntimeValues');
const { getRedisClient } = require('../config/redis');
const { verifyClientRequest } = require('../middleware/clientAuth');
const { requireSession } = require('../middleware/sessionValidator');
const { checkDeviceBan } = require('../middleware/deviceBan');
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

const router = express.Router();


// Global middleware for all client routes (checkDeviceBan runs after verifyClientRequest once payload is decrypted)
router.use(checkMaintenance);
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
