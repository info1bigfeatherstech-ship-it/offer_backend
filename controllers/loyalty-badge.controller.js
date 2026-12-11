const loyaltyBadgeService = require('../services/loyaltyBadge.service');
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
  logger.error(`[loyaltyBadge.controller] ${fallbackCode}`, {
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
 * GET /api/loyalty-badges/tiers (Public)
 */
exports.getPublicTiers = async (req, res) => {
  try {
    const storefront = req.query?.storefront || req.storefront || 'ecomm';
    const [settings, tiers] = await Promise.all([
      loyaltyBadgeService.getPublicSettings(storefront),
      loyaltyBadgeService.listTiers(storefront, { activeOnly: true })
    ]);
    return res.json({
      success: true,
      code: 'LOYALTY_BADGE_TIERS_OK',
      settings,
      tiers
    });
  } catch (err) {
    return handleError(res, err, 'LOYALTY_BADGE_TIERS_FAILED', 'Failed to load loyalty badge tiers');
  }
};

/**
 * GET /api/loyalty-badges/me (Auth)
 */
exports.getMyBadgeDashboard = async (req, res) => {
  try {
    const storefront = req.storefront || 'ecomm';
    const data = await loyaltyBadgeService.getCustomerBadgeDashboard({
      userId: req.userId,
      storefront
    });
    return res.json({
      success: true,
      code: 'LOYALTY_BADGE_ME_OK',
      ...data
    });
  } catch (err) {
    return handleError(res, err, 'LOYALTY_BADGE_ME_FAILED', 'Failed to load your loyalty badge profile');
  }
};

/**
 * POST /api/loyalty-badges/offers/:offerId/validate (Auth)
 * Body (optional): { useServercart: true, subtotal, deliveryCharges }
 */
exports.validateCheckoutOffer = async (req, res) => {
  try {
    const { offerId } = req.params;
    const { useServercart, subtotal, deliveryCharges = 0 } = req.body || {};
    const userId = req.userId;
    const storefront = req.storefront || 'ecomm';
    const finalUserType = pricingUserTypeForStorefront(storefront);

    let effectiveSubtotal = Number(subtotal);
    if (useServercart || subtotal === undefined || subtotal === null) {
      const cartDoc = await findCartForStorefront(userId, storefront);
      if (!cartDoc?.items?.length) {
        return res.status(400).json({
          success: false,
          code: 'CART_EMPTY',
          message: 'Cart is empty — add items before applying a badge offer'
        });
      }
      const ev = await evaluateCartForCheckout(cartDoc, finalUserType, null, storefront);
      effectiveSubtotal = ev.subtotal;
    }

    const quote = await loyaltyBadgeService.quoteBadgeOfferForCheckout({
      offerId,
      userId,
      storefront,
      subtotal: effectiveSubtotal,
      deliveryCharges: Number(deliveryCharges) || 0
    });

    return res.json({
      success: true,
      code: 'BADGE_OFFER_VALID',
      ...quote
    });
  } catch (err) {
    return handleError(res, err, 'BADGE_OFFER_VALIDATE_FAILED', 'Failed to validate badge offer');
  }
};

/**
 * POST /api/loyalty-badges/offers/:offerId/claim (Auth)
 * For standalone_claim offers (e.g. claimable Diwali free gift / bonus points).
 */
exports.claimStandaloneOffer = async (req, res) => {
  try {
    const { offerId } = req.params;
    const storefront = req.storefront || 'ecomm';
    const claim = await loyaltyBadgeService.claimStandaloneOffer({
      offerId,
      userId: req.userId,
      storefront
    });
    return res.status(201).json({
      success: true,
      code: 'BADGE_OFFER_CLAIMED',
      message: 'Badge offer claimed successfully',
      claim
    });
  } catch (err) {
    return handleError(res, err, 'BADGE_OFFER_CLAIM_FAILED', 'Failed to claim badge offer');
  }
};
