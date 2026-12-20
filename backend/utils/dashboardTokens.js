const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');

const DEFAULT_ACCESS_EXPIRY = '30d';
const DEFAULT_REFRESH_EXPIRY = '365d';
const MAX_ACTIVE_REFRESH_TOKENS = 15;

/**
 * Generates long-lived dashboard JWT access & refresh tokens so idle tabs
 * never get kicked out unexpectedly while still respecting explicit logouts.
 */
function signDashboardTokens(userId, payloadExtra = {}) {
  const accessToken = jwt.sign(
    { userId, jti: crypto.randomUUID(), ...payloadExtra },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: process.env.DASHBOARD_ACCESS_EXPIRY || DEFAULT_ACCESS_EXPIRY }
  );

  const refreshToken = jwt.sign(
    { userId, jti: crypto.randomUUID() },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.DASHBOARD_REFRESH_EXPIRY || DEFAULT_REFRESH_EXPIRY }
  );

  return { accessToken, refreshToken };
}

/**
 * Issues and atomically stores dashboard tokens on User (supports multi-tab
 * and Google OAuth while staying compatible with legacy single refreshToken).
 */
async function issueDashboardTokens(user, { payloadExtra = {} } = {}) {
  const userId = user._id || user.id;
  const { accessToken, refreshToken } = signDashboardTokens(userId, payloadExtra);

  const existingList = Array.isArray(user.refreshTokens) ? user.refreshTokens.filter(Boolean) : [];
  if (user.refreshToken && !existingList.includes(user.refreshToken)) {
    existingList.push(user.refreshToken);
  }
  existingList.push(refreshToken);
  const nextRefreshTokens = existingList.slice(-MAX_ACTIVE_REFRESH_TOKENS);

  await User.updateOne(
    { _id: userId },
    {
      $set: {
        refreshToken,
        refreshTokens: nextRefreshTokens,
      },
    }
  );

  user.refreshToken = refreshToken;
  user.refreshTokens = nextRefreshTokens;

  return { accessToken, refreshToken };
}

/**
 * Checks whether a presented refresh token is valid for this user.
 * Keeps legacy single-field `user.refreshToken` AND multi-tab `user.refreshTokens` valid.
 */
function hasValidStoredRefreshToken(user, presentedToken) {
  if (!user || !presentedToken) return false;
  if (user.refreshToken && user.refreshToken === presentedToken) return true;
  return Array.isArray(user.refreshTokens) && user.refreshTokens.includes(presentedToken);
}

/**
 * Clears one refresh token (when provided) or all sessions on explicit logout.
 */
async function revokeDashboardRefreshToken(userId, presentedToken = null) {
  if (!userId) return;
  if (presentedToken) {
    await User.updateOne(
      { _id: userId },
      {
        $pull: { refreshTokens: presentedToken },
      }
    );
    await User.updateOne(
      { _id: userId, refreshToken: presentedToken },
      { $set: { refreshToken: null } }
    );
    return;
  }

  await User.updateOne(
    { _id: userId },
    {
      $set: { refreshToken: null, refreshTokens: [] },
    }
  );
}

module.exports = {
  signDashboardTokens,
  issueDashboardTokens,
  hasValidStoredRefreshToken,
  revokeDashboardRefreshToken,
};
