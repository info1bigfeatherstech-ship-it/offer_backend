'use strict';

const authService = require('../services/dropshipperAuth.service');
const logger = require('../../utils/logger');
const { getRefreshCookieOptions } = require('../../utils/refreshCookieOptions');

/** Scoped httpOnly refresh cookie — mirrors ecomm/admin portal cookies. */
const DROPSHIP_REFRESH_COOKIE = 'refreshToken_dropshipper';

function handleError(res, err) {
  const known = Number(err?.statusCode) >= 400 && err?.code && err?.message;
  if (!known || err.statusCode >= 500) {
    logger.error('[dropshipperAuth]', {
      message: err?.message,
      code: err?.code,
      statusCode: err?.statusCode
    });
  }
  if (!known) {
    return res.status(500).json({
      success: false,
      code: 'INTERNAL_ERROR',
      message: authService.isProduction()
        ? 'Something went wrong. Please try again.'
        : err?.message || 'Request failed'
    });
  }
  const payload = {
    success: false,
    code: err.code,
    message: err.message
  };
  if (err.applicationNumber) payload.applicationNumber = String(err.applicationNumber);
  if (err.nextStep) payload.nextStep = String(err.nextStep);
  return res.status(err.statusCode).json(payload);
}

function setDropshipRefreshCookie(req, res, refreshToken) {
  if (!refreshToken) return;
  res.cookie(DROPSHIP_REFRESH_COOKIE, refreshToken, getRefreshCookieOptions(req));
}

function clearDropshipRefreshCookie(req, res) {
  res.clearCookie(DROPSHIP_REFRESH_COOKIE, getRefreshCookieOptions(req));
}

/**
 * Prefer httpOnly cookie; accept body.refreshToken as migration fallback
 * for clients that still hold a legacy localStorage refresh token.
 */
function readDropshipRefreshToken(req) {
  const fromCookie = String(req.cookies?.[DROPSHIP_REFRESH_COOKIE] || '').trim();
  if (fromCookie) return fromCookie;
  return String(req.body?.refreshToken || '').trim();
}

/** Strip refreshToken from JSON so XSS cannot read it from responses. */
function publicSessionPayload(session) {
  if (!session || typeof session !== 'object') return session;
  const { refreshToken, ...rest } = session;
  return rest;
}

exports.getSubscriptionSettings = async (req, res) => {
  try {
    return res.json(await authService.getSubscriptionSettings());
  } catch (err) {
    return handleError(res, err);
  }
};

exports.startRegistration = async (req, res) => {
  try {
    return res.json(await authService.startRegistration(req.body || {}));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.createRegistrationPayment = async (req, res) => {
  try {
    const result = await authService.createRegistrationPayment({
      body: req.body || {},
      files: req.files
    });
    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err);
  }
};

exports.verifyRegistrationPayment = async (req, res) => {
  try {
    return res.json(await authService.verifyRegistrationPayment(req.body || {}));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.getRegistrationStatus = async (req, res) => {
  try {
    return res.json(await authService.getRegistrationStatus(req.params.requestId, req.query || {}));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.sendActivationOtp = async (req, res) => {
  try {
    return res.json(await authService.sendActivationOtp(req.body || {}));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.completeActivation = async (req, res) => {
  try {
    return res.json(await authService.completeActivation(req.body || {}));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.login = async (req, res) => {
  try {
    const result = await authService.login(req.body || {});
    if (result?.refreshToken) {
      setDropshipRefreshCookie(req, res, result.refreshToken);
    }
    return res.json(publicSessionPayload(result));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.refresh = async (req, res) => {
  try {
    const refreshToken = readDropshipRefreshToken(req);
    const result = await authService.refreshSession({ refreshToken });
    if (result?.refreshToken) {
      setDropshipRefreshCookie(req, res, result.refreshToken);
    }
    return res.json(publicSessionPayload(result));
  } catch (err) {
    clearDropshipRefreshCookie(req, res);
    return handleError(res, err);
  }
};

exports.me = async (req, res) => {
  try {
    return res.json(await authService.getMe(req.dropshipperId));
  } catch (err) {
    return handleError(res, err);
  }
};

/**
 * Logout does not require a live access JWT so expired sessions can still
 * clear the httpOnly refresh cookie and revoke the server-side session.
 */
exports.logout = async (req, res) => {
  try {
    const accessToken = authService.readBearer(req.headers.authorization);
    const refreshToken = readDropshipRefreshToken(req);
    const result = await authService.logout({
      accessToken,
      refreshToken,
      dropshipperId: req.dropshipperId || null
    });
    clearDropshipRefreshCookie(req, res);
    return res.json(result);
  } catch (err) {
    clearDropshipRefreshCookie(req, res);
    return handleError(res, err);
  }
};

exports.renewQuote = async (req, res) => {
  try {
    return res.json(await authService.renewQuote(req.dropshipperId));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.renewCreatePayment = async (req, res) => {
  try {
    return res.json(await authService.renewCreatePayment(req.dropshipperId));
  } catch (err) {
    return handleError(res, err);
  }
};

exports.renewVerifyPayment = async (req, res) => {
  try {
    return res.json(await authService.renewVerifyPayment(req.dropshipperId, req.body || {}));
  } catch (err) {
    return handleError(res, err);
  }
};
