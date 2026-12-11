const referralService = require('../services/referral.service');
const { evaluateCartForCheckout } = require('../services/checkoutComputation.service');
const { findCartForStorefront } = require('../services/cartStorefront.service');
const { pricingUserTypeForStorefront } = require('../utils/accountScope');
const logger = require('../utils/logger');

function handleError(res, err, fallbackCode, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || fallbackCode,
      message: err.message,
      ...(err.details ? { details: err.details } : {})
    });
  }
  logger.error(`[referral.controller] ${fallbackCode}`, {
    message: err?.message,
    stack: err?.stack
  });
  return res.status(500).json({
    success: false,
    code: fallbackCode,
    message: fallbackMessage
  });
}

/**
 * GET /api/referral/settings (Public)
 */
exports.getPublicSettings = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const settings = await referralService.getPublicSettings(storefront);
    return res.json({
      success: true,
      code: 'REFERRAL_SETTINGS_OK',
      settings
    });
  } catch (err) {
    return handleError(res, err, 'REFERRAL_SETTINGS_FAILED', 'Failed to load referral settings');
  }
};

/**
 * GET /api/referral/me (Auth)
 */
exports.getMyReferral = async (req, res) => {
  try {
    const storefront = req.storefront || 'ecomm';
    const summary = await referralService.getCustomerReferralSummary({
      userId: req.userId,
      storefront
    });
    // IMPORTANT: do not put API status in `code` — that field is the referral code (RF-xxx).
    return res.json({
      success: true,
      resultCode: 'REFERRAL_ME_OK',
      ...summary,
      referralCode: summary.referralCode || summary.code || null,
      code: summary.referralCode || summary.code || null
    });
  } catch (err) {
    return handleError(res, err, 'REFERRAL_ME_FAILED', 'Failed to load referral profile');
  }
};

/**
 * POST /api/referral/generate (Auth)
 */
exports.generateMyReferralCode = async (req, res) => {
  try {
    const storefront = req.storefront || 'ecomm';
    await referralService.getOrGenerateCodeForUser({
      userId: req.userId,
      storefront
    });
    const summary = await referralService.getCustomerReferralSummary({
      userId: req.userId,
      storefront
    });
    return res.json({
      success: true,
      resultCode: 'REFERRAL_CODE_READY',
      ...summary,
      referralCode: summary.referralCode || summary.code || null,
      code: summary.referralCode || summary.code || null
    });
  } catch (err) {
    return handleError(res, err, 'REFERRAL_GENERATE_FAILED', 'Failed to generate referral code');
  }
};

/**
 * POST /api/referral/validate (Auth)
 * Body: { code, useServercart, subtotal }
 */
exports.validateReferralCode = async (req, res) => {
  try {
    const { code, useServercart, subtotal } = req.body || {};
    const userId = req.userId;
    const storefront = req.storefront || 'ecomm';
    const finalUserType = pricingUserTypeForStorefront(storefront);

    if (!code || !String(code).trim()) {
      return res.status(400).json({
        success: false,
        code: 'REFERRAL_CODE_REQUIRED',
        message: 'Referral code is required'
      });
    }

    let effectiveSubtotal = Number(subtotal);
    if (useServercart || subtotal === undefined || subtotal === null) {
      const cartDoc = await findCartForStorefront(userId, storefront);
      if (!cartDoc?.items?.length) {
        return res.status(400).json({
          success: false,
          code: 'CART_EMPTY',
          message: 'Cart is empty — add items before applying a referral code'
        });
      }
      const ev = await evaluateCartForCheckout(cartDoc, finalUserType, null, storefront);
      effectiveSubtotal = ev.subtotal;
    }

    if (!Number.isFinite(effectiveSubtotal) || effectiveSubtotal < 0) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CART_SUBTOTAL',
        message: 'Invalid cart subtotal'
      });
    }

    const quote = await referralService.quoteDiscount({
      code,
      userId,
      storefront,
      subtotal: effectiveSubtotal
    });

    return res.json({
      success: true,
      valid: true,
      kind: 'referral',
      code: quote.code,
      discount: quote.discount,
      discountType: quote.discountType,
      discountValue: quote.discountValue,
      maxDiscountAmount: quote.maxDiscountAmount,
      minOrderValue: quote.minOrderValue,
      message: quote.message
    });
  } catch (err) {
    return handleError(res, err, 'REFERRAL_VALIDATE_FAILED', 'Failed to validate referral code');
  }
};
