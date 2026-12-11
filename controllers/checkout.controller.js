const Address = require('../models/Address');
const CheckoutQuote = require('../models/CheckoutQuote');
const mongoose = require('mongoose');
const {
  computeCheckoutTotals,
  roundMoney2,
  cartFingerprintFromItems,
  evaluateCartForCheckout,
  resolveCouponDiscount,
  calculateTax
} = require('../services/checkoutComputation.service');
const {
  normalizePaymentMethod,
  normalizeBalanceCollection,
  resolveAdvancePaymentSelectionWithPolicy,
  createInvalidPaymentMethodError,
  createQuoteExpiredError,
  createQuoteStaleError,
  sendCheckoutFlowError,
  buildRequestLogContext
} = require('../utils/checkoutFlow');
const checkoutSettingsService = require('../services/checkoutSettings.service');
const { pricingUserTypeForStorefront } = require('../utils/accountScope');
const {
  isAdvanceBalanceCodCheckout,
  assertStorePolicyAllowsCheckout,
  validateCarrierCodForCheckout,
  buildClientCodAvailability
} = require('../utils/checkoutPaymentPolicy');
const { sanitizeCartItems } = require('../services/cartSanitize.service');
const { findCartForStorefront } = require('../services/cartStorefront.service');
const { addressBelongsToStorefront } = require('../utils/customerStorefrontScope');
const logger = require('../utils/logger');
const { parseDeliveryMode } = require('../sameDayDelivery/utils/sameDayDeliveryMode');
const sameDayPublic = require('../sameDayDelivery/controllers/sameDayDelivery.public.controller');

const QUOTE_TTL_MS = 15 * 60 * 1000;

const normalizePin = (p) => String(p || '').replace(/\D/g, '').slice(0, 6);
const normalizeDecisionCode = (errorLike, fallback) =>
  String(errorLike?.code || fallback || 'CHECKOUT_FLOW_ERROR').trim().toUpperCase();

const respondCheckoutInputError = (res, status, code, message, extras = {}) =>
  res.status(status).json({
    success: false,
    code,
    message,
    ...extras
  });

function allowDemoMockShipping(req) {
  if (req.body?.demoMockShipping !== true) return false;
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_CHECKOUT_DEMO_MOCK !== 'true') {
    return false;
  }
  return true;
}

/**
 * @param {'cod_full'|'online'|'advance_balance_cod'} shiprocketPricingMode — how Shiprocket COD amount is derived for quotes
 * @param {number|null} advancePercentForBalanceCod — admin advance % when mode is advance_balance_cod
 */
async function buildFinalTotals({
  cartDoc,
  pin,
  finalUserType,
  storefront,
  couponCode,
  referralCode = null,
  badgeOfferId = null,
  userId = null,
  loyaltyPointsToRedeem = 0,
  creditPointsToRedeem = 0,
  paymentMethodHint,
  req,
  shiprocketPricingMode = 'online',
  advancePercentForBalanceCod = null
}) {
  if (allowDemoMockShipping(req)) {
    const mockDeliveryCharges = roundMoney2(35 + Math.floor(Math.random() * 56));
    return computeCheckoutTotals({
      cart: cartDoc,
      postalCode: pin,
      finalUserType,
      storefront,
      couponCode,
      referralCode,
      badgeOfferId,
      userId,
      loyaltyPointsToRedeem,
      creditPointsToRedeem,
      session: null,
      consumeCoupon: false,
      codAmountForShiprocket: 0,
      deliveryChargesOverride: mockDeliveryCharges,
      deliveryMetaOverride: {
        estimatedDays: String(2 + Math.floor(Math.random() * 3)) + '-5',
        courierName: 'Demo courier (Shiprocket off)',
        courierCompanyId: null,
        isDeliverable: true,
        codAvailable: true,
        mock: true
      }
    });
  }

  let last = await computeCheckoutTotals({
    cart: cartDoc,
    postalCode: pin,
    finalUserType,
    storefront,
    couponCode,
    referralCode,
    badgeOfferId,
    userId,
    loyaltyPointsToRedeem,
    creditPointsToRedeem,
    session: null,
    consumeCoupon: false,
    codAmountForShiprocket: 0
  });

  if (shiprocketPricingMode === 'cod_full') {
    for (let i = 0; i < 2; i++) {
      const codVal = roundMoney2(last.totalAmount);
      last = await computeCheckoutTotals({
        cart: cartDoc,
        postalCode: pin,
        finalUserType,
        storefront,
        couponCode,
        referralCode,
        badgeOfferId,
        userId,
        loyaltyPointsToRedeem,
        creditPointsToRedeem,
        session: null,
        consumeCoupon: false,
        codAmountForShiprocket: codVal
      });
    }
  } else if (shiprocketPricingMode === 'advance_balance_cod') {
    const pct = Number(advancePercentForBalanceCod);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
      const err = new Error('Invalid advance percent for hybrid COD quote');
      err.statusCode = 500;
      err.code = 'CHECKOUT_POLICY_INVALID';
      throw err;
    }
    for (let i = 0; i < 2; i++) {
      const totalInr = roundMoney2(last.totalAmount);
      const advInrRaw = roundMoney2((totalInr * pct) / 100);
      const advInr = Math.max(1, Math.min(roundMoney2(totalInr - 0.01), advInrRaw));
      const balanceCod = roundMoney2(totalInr - advInr);
      last = await computeCheckoutTotals({
        cart: cartDoc,
        postalCode: pin,
        finalUserType,
        storefront,
        couponCode,
        referralCode,
        badgeOfferId,
        userId,
        loyaltyPointsToRedeem,
        creditPointsToRedeem,
        session: null,
        consumeCoupon: false,
        codAmountForShiprocket: balanceCod
      });
    }
  }

  return last;
}

/**
 * POST /api/checkout/quote
 */
exports.quoteCheckout = async (req, res) => {
  const requestedMode = parseDeliveryMode(req.body?.deliveryMode);
  if (requestedMode === null) {
    return respondCheckoutInputError(
      res,
      400,
      'INVALID_DELIVERY_MODE',
      'deliveryMode must be standard or same_day'
    );
  }
  if (requestedMode === 'same_day') {
    return sameDayPublic.quoteSameDay(req, res);
  }

  try {
    const userId = req.userId;
    const storefront = req.storefront || 'ecomm';
    const finalUserType = pricingUserTypeForStorefront(storefront);
    const {
      addressId,
      couponCode,
      referralCode,
      badgeOfferId,
      loyaltyPointsToRedeem = 0,
      creditPointsToRedeem = 0,
      paymentMethodHint,
      paymentPlan,
      paymentAdvancePercent,
      balanceCollection,
      quotePurpose
    } = req.body || {};
    const isComparisonQuote = String(quotePurpose || '').toLowerCase() === 'cod_comparison';

    const checkoutPolicy = await checkoutSettingsService.getPolicyForStorefront(storefront);

    let normalizedQuotePlan = 'full';
    try {
      const sel = resolveAdvancePaymentSelectionWithPolicy({
        paymentPlan,
        paymentAdvancePercent,
        policy: checkoutPolicy
      });
      normalizedQuotePlan = sel.normalizedPaymentPlan;
    } catch (policyErr) {
      if (policyErr?.statusCode && policyErr?.code) {
        return sendCheckoutFlowError(res, policyErr, policyErr.message, policyErr.code);
      }
      throw policyErr;
    }

    const normalizedBalanceCollection = normalizeBalanceCollection(balanceCollection);

    let hintedMethod = 'online';
    if (paymentMethodHint !== undefined && paymentMethodHint !== null && String(paymentMethodHint).trim() !== '') {
      hintedMethod = normalizePaymentMethod(paymentMethodHint);
      if (!hintedMethod) {
        throw createInvalidPaymentMethodError();
      }
    }

    try {
      assertStorePolicyAllowsCheckout({
        policy: checkoutPolicy,
        paymentMethod: hintedMethod === 'cod' ? 'cod' : 'online',
        paymentPlan: normalizedQuotePlan,
        balanceCollection: normalizedBalanceCollection
      });
    } catch (policyErr) {
      if (policyErr?.statusCode && policyErr?.code) {
        return sendCheckoutFlowError(res, policyErr, policyErr.message, policyErr.code);
      }
      throw policyErr;
    }

    const isAdvanceBalanceCod = isAdvanceBalanceCodCheckout({
      paymentMethod: hintedMethod === 'cod' ? 'cod' : 'online',
      paymentPlan: normalizedQuotePlan,
      balanceCollection: normalizedBalanceCollection
    });

    let shiprocketPricingMode = 'online';
    if (hintedMethod === 'cod') {
      shiprocketPricingMode = 'cod_full';
    } else if (isAdvanceBalanceCod) {
      shiprocketPricingMode = 'advance_balance_cod';
    }

    const advancePctForSr =
      isAdvanceBalanceCod && checkoutPolicy.partialPaymentPercent != null
        ? Number(checkoutPolicy.partialPaymentPercent)
        : isAdvanceBalanceCod
          ? 25
          : null;

    if (!addressId) {
      return respondCheckoutInputError(res, 400, 'ADDRESS_ID_REQUIRED', 'addressId is required');
    }
    if (!mongoose.Types.ObjectId.isValid(String(addressId))) {
      return respondCheckoutInputError(res, 400, 'INVALID_ADDRESS_ID', 'Invalid addressId');
    }

    if (req.body?.demoMockShipping === true && !allowDemoMockShipping(req)) {
      return res.status(400).json({
        success: false,
        code: 'DEMO_MOCK_SHIPPING_DISABLED',
        message: 'demoMockShipping is not enabled in this environment'
      });
    }

    const address = await Address.findById(addressId).lean();
    if (
      !address ||
      String(address.userId) !== String(userId) ||
      !addressBelongsToStorefront(address, storefront)
    ) {
      return respondCheckoutInputError(res, 404, 'ADDRESS_NOT_FOUND', 'Address not found');
    }

    const pin = normalizePin(address.postalCode);
    if (pin.length !== 6) {
      return respondCheckoutInputError(res, 400, 'INVALID_POSTAL_CODE', 'Address must have a valid 6-digit postal code');
    }

    const cartDoc = await findCartForStorefront(userId, storefront);
    if (!cartDoc?.items?.length) {
      return respondCheckoutInputError(res, 400, 'CART_EMPTY', 'cart is empty');
    }

    const { removed: removedCartLines } = await sanitizeCartItems(cartDoc, storefront, {
      persist: true
    });
    if (removedCartLines.length > 0) {
      logger.warn('quoteCheckout removed stale cart lines', {
        userId: String(userId),
        removedCount: removedCartLines.length
      });
    }
    if (!cartDoc.items.length) {
      return respondCheckoutInputError(
        res,
        400,
        'CART_EMPTY',
        'Your cart had outdated items that were removed. Please add products again.'
      );
    }

    const finalTotals = await buildFinalTotals({
      cartDoc,
      pin,
      finalUserType,
      storefront,
      couponCode,
      referralCode,
      badgeOfferId,
      userId,
      loyaltyPointsToRedeem,
      creditPointsToRedeem,
      paymentMethodHint,
      req,
      shiprocketPricingMode,
      advancePercentForBalanceCod: advancePctForSr
    });

    const fp = cartFingerprintFromItems(cartDoc.items);
    const quoteExpiresAt = new Date(Date.now() + QUOTE_TTL_MS);
    const couponCodeUpper = couponCode ? String(couponCode).toUpperCase().trim() : '';
    const referralCodeUpper = finalTotals.appliedReferral?.code || (referralCode ? String(referralCode).toUpperCase().trim() : '');

    if (isComparisonQuote) {
      return res.json({
        success: true,
        previewOnly: true,
        quoteId: null,
        isDeliverable: true,
        ...buildClientCodAvailability({
          policy: checkoutPolicy,
          carrierCodAvailable: finalTotals.deliveryMeta?.codAvailable !== false
        }),
        checkoutPolicy,
        pincode: pin,
        itemCount: cartDoc.items.length,
        itemsSubtotal: finalTotals.subtotal,
        promotionDiscount: finalTotals.discount,
        loyaltyPointsRedeemed: finalTotals.loyaltyPointsRedeemed || 0,
        loyaltyDiscount: finalTotals.loyaltyDiscount || 0,
        loyaltyRedeemQuote: finalTotals.loyaltyRedeemQuote || null,
        creditPointsRedeemed: finalTotals.creditPointsRedeemed || 0,
        creditDiscount: finalTotals.creditDiscount || 0,
        creditRedeemQuote: finalTotals.creditRedeemQuote || null,
        deliveryCharges: finalTotals.deliveryCharges,
        taxes: finalTotals.tax,
        amountPayable: finalTotals.totalAmount,
        includesShippingAndHandling: true,
        couponApplied: finalTotals.appliedCouponCode,
        referralApplied: finalTotals.appliedReferral?.code || null,
        badgeOfferApplied: finalTotals.appliedBadgeOffer || null
      });
    }

    await CheckoutQuote.updateMany(
      {
        userId,
        status: { $in: ['active', 'confirmed'] }
      },
      {
        $set: {
          status: 'expired',
          lastValidatedAt: new Date()
        }
      }
    );

    cartDoc.deliverySnapshot = {
      addressId,
      postalCode: pin,
      quotedAt: new Date(),
      cartFingerprint: fp,
      isDeliverable: true,
      deliveryCharges: finalTotals.deliveryCharges,
      estimatedDays: finalTotals.deliveryMeta?.estimatedDays,
      courierName: finalTotals.deliveryMeta?.courierName,
      courierCompanyId:
        finalTotals.deliveryMeta?.courierCompanyId != null &&
        Number.isFinite(Number(finalTotals.deliveryMeta.courierCompanyId))
          ? Number(finalTotals.deliveryMeta.courierCompanyId)
          : null,
      weightKg: finalTotals.totalWeight,
      dims: finalTotals.dims,
      couponCodeUpper,
      ttlMs: QUOTE_TTL_MS,
      mockShipping: Boolean(allowDemoMockShipping(req))
    };
    await cartDoc.save();

    const quote = await CheckoutQuote.create({
      userId,
      addressId,
      postalCode: pin,
      couponCodeUpper,
      referralCodeUpper,
      appliedReferral: finalTotals.appliedReferral || undefined,
      badgeOfferId: finalTotals.appliedBadgeOffer?.offerId || null,
      appliedBadgeOffer: finalTotals.appliedBadgeOffer || undefined,
      loyaltyPointsRedeemed: finalTotals.loyaltyPointsRedeemed || 0,
      loyaltyDiscount: finalTotals.loyaltyDiscount || 0,
      creditPointsRedeemed: finalTotals.creditPointsRedeemed || 0,
      creditDiscount: finalTotals.creditDiscount || 0,
      cartFingerprint: fp,
      userType: finalUserType,
      itemCount: cartDoc.items.length,
      itemsSubtotal: finalTotals.subtotal,
      promotionDiscount: finalTotals.discount,
      deliveryCharges: finalTotals.deliveryCharges,
      taxes: finalTotals.tax,
      amountPayable: finalTotals.totalAmount,
      shippingMeta: {
        isDeliverable: true,
        estimatedDays: finalTotals.deliveryMeta?.estimatedDays || null,
        courierName: finalTotals.deliveryMeta?.courierName || null,
        courierCompanyId: finalTotals.deliveryMeta?.courierCompanyId || null,
        shipmozoCourierId: finalTotals.deliveryMeta?.shipmozoCourierId || null,
        shippingProvider: finalTotals.deliveryMeta?.shippingProvider || null,
        pickupsAutomaticallyScheduled:
          finalTotals.deliveryMeta?.pickupsAutomaticallyScheduled != null
            ? Boolean(finalTotals.deliveryMeta.pickupsAutomaticallyScheduled)
            : null,
        codAvailable: finalTotals.deliveryMeta?.codAvailable !== false,
        message: 'Delivery available',
        mock: Boolean(finalTotals.deliveryMeta?.mock),
        // Stored on quote for order create / admin RTO only — not returned to storefront UI below.
        freightInr:
          finalTotals.deliveryMeta?.freightInr != null
            ? roundMoney2(Number(finalTotals.deliveryMeta.freightInr))
            : null,
        codFeeInr:
          finalTotals.deliveryMeta?.codFeeInr != null
            ? roundMoney2(Number(finalTotals.deliveryMeta.codFeeInr))
            : null
      },
      totalWeightKg: finalTotals.totalWeight,
      dims: finalTotals.dims,
      status: 'active',
      quoteExpiresAt
    });

    logger.info('Checkout quote created', buildRequestLogContext(req, {
      quoteId: String(quote._id),
      cartFingerprint: fp,
      paymentMethodHint: paymentMethodHint || null
    }));

    const eta =
      finalTotals.deliveryMeta?.estimatedDays != null
        ? `Estimated delivery in ${finalTotals.deliveryMeta.estimatedDays} business days`
        : 'Delivery timeline will be confirmed after dispatch';

    return res.json({
      success: true,
      quoteId: quote._id,
      isDeliverable: true,
      ...buildClientCodAvailability({
        policy: checkoutPolicy,
        carrierCodAvailable: quote.shippingMeta.codAvailable
      }),
      checkoutPolicy,
      deliveryEstimate: eta,
      courierName: finalTotals.deliveryMeta?.courierName || null,
      pincode: pin,
      itemCount: cartDoc.items.length,
      itemsSubtotal: finalTotals.subtotal,
      promotionDiscount: finalTotals.discount,
      loyaltyPointsRedeemed: finalTotals.loyaltyPointsRedeemed || 0,
      loyaltyDiscount: finalTotals.loyaltyDiscount || 0,
      loyaltyRedeemQuote: finalTotals.loyaltyRedeemQuote || null,
      creditPointsRedeemed: finalTotals.creditPointsRedeemed || 0,
      creditDiscount: finalTotals.creditDiscount || 0,
      creditRedeemQuote: finalTotals.creditRedeemQuote || null,
      deliveryCharges: finalTotals.deliveryCharges,
      taxes: finalTotals.tax,
      amountPayable: finalTotals.totalAmount,
      includesShippingAndHandling: true,
      couponApplied: finalTotals.appliedCouponCode,
      referralApplied: finalTotals.appliedReferral?.code || null,
      badgeOfferApplied: finalTotals.appliedBadgeOffer || null,
      quoteExpiresAt: quoteExpiresAt.toISOString(),
      cartFingerprint: fp,
      demoMockShipping: Boolean(allowDemoMockShipping(req))
    });
  } catch (err) {
    if (err.statusCode) {
      logger.warn('quoteCheckout business rejection', buildRequestLogContext(req, {
        code: normalizeDecisionCode(err, 'QUOTE_BUILD_REJECTED'),
        reason: err?.details?.reason || null,
        statusCode: err.statusCode
      }));
      return sendCheckoutFlowError(res, err, 'Failed to build checkout quote', 'QUOTE_BUILD_FAILED');
    }
    logger.error('quoteCheckout failed', buildRequestLogContext(req, {
      error: err.message,
      stack: err.stack
    }));
    return res.status(500).json({
      success: false,
      code: 'QUOTE_BUILD_FAILED',
      message: 'Failed to build checkout quote'
    });
  }
};

/**
 * POST /api/checkout/confirm
 * Re-validates quote against latest cart/coupon/shipping before creating payment intent/order.
 */
exports.confirmCheckout = async (req, res) => {
  try {
    const quoteIdPeek = req.body?.quoteId;
    if (quoteIdPeek && mongoose.Types.ObjectId.isValid(String(quoteIdPeek))) {
      const peeked = await CheckoutQuote.findOne({ _id: quoteIdPeek, userId: req.userId })
        .select('deliveryMode')
        .lean();
      if (peeked && String(peeked.deliveryMode || '') === 'same_day') {
        return sameDayPublic.confirmSameDay(req, res);
      }
    }
  } catch (peekErr) {
    logger.warn('confirmCheckout same-day peek failed; continuing standard path', {
      message: peekErr.message
    });
  }

  try {
    const userId = req.userId;
    const storefront = req.storefront || 'ecomm';
    const finalUserType = pricingUserTypeForStorefront(storefront);
    const { quoteId, paymentMethod, paymentPlan, paymentAdvancePercent, balanceCollection } = req.body || {};

    if (!quoteId) {
      return respondCheckoutInputError(res, 400, 'QUOTE_ID_REQUIRED', 'quoteId is required');
    }
    if (!mongoose.Types.ObjectId.isValid(String(quoteId))) {
      return respondCheckoutInputError(res, 400, 'INVALID_QUOTE_ID', 'Invalid quoteId');
    }

    const normalizedPaymentMethod = normalizePaymentMethod(paymentMethod);
    if (!normalizedPaymentMethod) {
      throw createInvalidPaymentMethodError();
    }

    const checkoutPolicy = await checkoutSettingsService.getPolicyForStorefront(storefront);

    let normalizedPaymentPlan;
    let effectiveAdvancePercent;
    try {
      const sel = resolveAdvancePaymentSelectionWithPolicy({
        paymentPlan,
        paymentAdvancePercent,
        policy: checkoutPolicy
      });
      normalizedPaymentPlan = sel.normalizedPaymentPlan;
      effectiveAdvancePercent = sel.effectiveAdvancePercent;
    } catch (policyErr) {
      if (policyErr?.statusCode && policyErr?.code) {
        return sendCheckoutFlowError(res, policyErr, policyErr.message, policyErr.code);
      }
      throw policyErr;
    }

    const normalizedBalanceCollection = normalizeBalanceCollection(balanceCollection);
    if (normalizedPaymentPlan !== 'advance' && normalizedBalanceCollection === 'cod') {
      return respondCheckoutInputError(
        res,
        400,
        'INVALID_BALANCE_COLLECTION',
        'Pay on delivery for the balance applies only when using partial pay now.'
      );
    }

    const isAdvanceBalanceCod = isAdvanceBalanceCodCheckout({
      paymentMethod: normalizedPaymentMethod,
      paymentPlan: normalizedPaymentPlan,
      balanceCollection: normalizedBalanceCollection
    });

    try {
      assertStorePolicyAllowsCheckout({
        policy: checkoutPolicy,
        paymentMethod: normalizedPaymentMethod,
        paymentPlan: normalizedPaymentPlan,
        balanceCollection: normalizedBalanceCollection
      });
    } catch (policyErr) {
      if (policyErr?.statusCode && policyErr?.code) {
        return sendCheckoutFlowError(res, policyErr, policyErr.message, policyErr.code);
      }
      throw policyErr;
    }

    const quote = await CheckoutQuote.findOne({ _id: quoteId, userId, status: 'active' });
    if (!quote) {
      return respondCheckoutInputError(res, 404, 'QUOTE_NOT_FOUND', 'Quote not found or inactive');
    }
    if (String(quote.deliveryMode || '') === 'same_day') {
      return sameDayPublic.confirmSameDay(req, res);
    }

    if (quote.quoteExpiresAt.getTime() <= Date.now()) {
      quote.status = 'expired';
      await quote.save();
      throw createQuoteExpiredError();
    }

    const address = await Address.findById(quote.addressId).lean();
    if (
      !address ||
      String(address.userId) !== String(userId) ||
      !addressBelongsToStorefront(address, storefront)
    ) {
      return respondCheckoutInputError(res, 400, 'QUOTE_ADDRESS_INVALID', 'Address is no longer valid for this quote');
    }

    const pin = normalizePin(address.postalCode);
    if (pin.length !== 6 || pin !== quote.postalCode) {
      return respondCheckoutInputError(res, 400, 'QUOTE_POSTAL_CODE_CHANGED', 'Address pincode changed. Regenerate quote.');
    }

    const cartDoc = await findCartForStorefront(userId, storefront);
    if (!cartDoc?.items?.length) {
      return respondCheckoutInputError(res, 400, 'CART_EMPTY', 'Cart is empty. Regenerate quote.');
    }

    await sanitizeCartItems(cartDoc, storefront, { persist: true });
    if (!cartDoc.items.length) {
      return respondCheckoutInputError(res, 400, 'CART_EMPTY', 'Cart is empty. Regenerate quote.');
    }

    const fp = cartFingerprintFromItems(cartDoc.items);
    if (fp !== quote.cartFingerprint) {
      throw createQuoteStaleError('cart_changed', {
        message: 'Cart changed. Please refresh quote before proceeding.'
      });
    }

    const couponCode = quote.couponCodeUpper || null;
    const referralCode = quote.referralCodeUpper || quote.appliedReferral?.code || null;
    const badgeOfferId = quote.badgeOfferId ? String(quote.badgeOfferId) : null;
    const loyaltyPointsToRedeem = Math.max(0, Math.floor(Number(quote.loyaltyPointsRedeemed || 0)));
    const creditPointsToRedeem = Math.max(0, Math.floor(Number(quote.creditPointsRedeemed || 0)));

    let shiprocketPricingMode = 'online';
    if (normalizedPaymentMethod === 'cod') {
      shiprocketPricingMode = 'cod_full';
    } else if (isAdvanceBalanceCod) {
      shiprocketPricingMode = 'advance_balance_cod';
    }

    const recomputed = await buildFinalTotals({
      cartDoc,
      pin,
      finalUserType,
      storefront,
      couponCode,
      referralCode,
      badgeOfferId,
      userId,
      loyaltyPointsToRedeem,
      creditPointsToRedeem,
      paymentMethodHint: normalizedPaymentMethod === 'cod' ? 'cod' : 'online',
      req: { body: { demoMockShipping: Boolean(quote.shippingMeta?.mock) } },
      shiprocketPricingMode,
      advancePercentForBalanceCod: isAdvanceBalanceCod ? effectiveAdvancePercent : null
    });

    const carrierCodCheck = validateCarrierCodForCheckout({
      carrierCodAvailable: recomputed.deliveryMeta?.codAvailable,
      paymentMethod: normalizedPaymentMethod,
      paymentPlan: normalizedPaymentPlan,
      balanceCollection: normalizedBalanceCollection
    });
    if (!carrierCodCheck.ok) {
      return res.status(carrierCodCheck.statusCode).json({
        success: false,
        code: carrierCodCheck.code,
        message: carrierCodCheck.message
      });
    }

    const mismatch =
      roundMoney2(quote.itemsSubtotal) !== roundMoney2(recomputed.subtotal) ||
      roundMoney2(quote.promotionDiscount) !== roundMoney2(recomputed.discount) ||
      roundMoney2(quote.loyaltyDiscount || 0) !== roundMoney2(recomputed.loyaltyDiscount || 0) ||
      Math.floor(Number(quote.loyaltyPointsRedeemed || 0)) !== Math.floor(Number(recomputed.loyaltyPointsRedeemed || 0)) ||
      roundMoney2(quote.creditDiscount || 0) !== roundMoney2(recomputed.creditDiscount || 0) ||
      Math.floor(Number(quote.creditPointsRedeemed || 0)) !== Math.floor(Number(recomputed.creditPointsRedeemed || 0)) ||
      roundMoney2(quote.deliveryCharges) !== roundMoney2(recomputed.deliveryCharges) ||
      roundMoney2(quote.taxes) !== roundMoney2(recomputed.tax) ||
      roundMoney2(quote.amountPayable) !== roundMoney2(recomputed.totalAmount);

    if (mismatch) {
      throw createQuoteStaleError('pricing_changed', {
        message: 'Pricing changed since quote creation. Please refresh quote before proceeding.',
        details: {
          latest: {
            itemsSubtotal: recomputed.subtotal,
            promotionDiscount: recomputed.discount,
            loyaltyPointsRedeemed: recomputed.loyaltyPointsRedeemed || 0,
            loyaltyDiscount: recomputed.loyaltyDiscount || 0,
            creditPointsRedeemed: recomputed.creditPointsRedeemed || 0,
            creditDiscount: recomputed.creditDiscount || 0,
            deliveryCharges: recomputed.deliveryCharges,
            taxes: recomputed.tax,
            amountPayable: recomputed.totalAmount,
            codAvailable: recomputed.deliveryMeta?.codAvailable !== false
          }
        }
      });
    }

    quote.lastValidatedAt = new Date();
    quote.status = 'confirmed';
    quote.confirmedAt = new Date();
    quote.confirmedPaymentMethod = normalizedPaymentMethod;
    quote.confirmedPaymentPlan = normalizedPaymentPlan;
    quote.confirmedAdvancePercent = normalizedPaymentPlan === 'advance'
      ? effectiveAdvancePercent
      : null;
    quote.confirmedBalanceCollection =
      normalizedPaymentPlan === 'advance' ? (isAdvanceBalanceCod ? 'cod' : 'online') : '';
    await quote.save();

    logger.info('Checkout quote confirmed', buildRequestLogContext(req, {
      quoteId: String(quote._id),
      paymentMethod: normalizedPaymentMethod,
      paymentPlan: normalizedPaymentPlan,
      paymentAdvancePercent: normalizedPaymentPlan === 'advance' ? effectiveAdvancePercent : null
    }));

    return res.json({
      success: true,
      quoteId: quote._id,
      validated: true,
      paymentMethod: normalizedPaymentMethod,
      paymentPlan: normalizedPaymentPlan,
      checkoutPolicy,
      ...buildClientCodAvailability({
        policy: checkoutPolicy,
        carrierCodAvailable: recomputed.deliveryMeta?.codAvailable
      }),
      totals: {
        itemCount: cartDoc.items.length,
        itemsSubtotal: recomputed.subtotal,
        promotionDiscount: recomputed.discount,
        loyaltyPointsRedeemed: recomputed.loyaltyPointsRedeemed || 0,
        loyaltyDiscount: recomputed.loyaltyDiscount || 0,
        creditPointsRedeemed: recomputed.creditPointsRedeemed || 0,
        creditDiscount: recomputed.creditDiscount || 0,
        deliveryCharges: recomputed.deliveryCharges,
        taxes: recomputed.tax,
        amountPayable: recomputed.totalAmount
      },
      next: {
        createOrderEndpoint: '/api/orders/items',
        payload: {
          addressId: String(quote.addressId),
          paymentMethod: normalizedPaymentMethod === 'cod' ? 'cod' : 'online',
          onlinePaymentMode: normalizedPaymentPlan,
          paymentAdvancePercent: normalizedPaymentPlan === 'advance' ? effectiveAdvancePercent : undefined,
          balanceCollection:
            normalizedPaymentPlan === 'advance'
              ? (isAdvanceBalanceCod ? 'cod' : 'online')
              : undefined,
          couponCode: quote.couponCodeUpper || undefined,
          referralCode: quote.referralCodeUpper || quote.appliedReferral?.code || undefined,
          badgeOfferId: quote.badgeOfferId ? String(quote.badgeOfferId) : undefined,
          loyaltyPointsToRedeem: quote.loyaltyPointsRedeemed || undefined,
          creditPointsToRedeem: quote.creditPointsRedeemed || undefined,
          quoteId: String(quote._id)
        }
      }
    });
  } catch (err) {
    if (err.statusCode) {
      logger.warn('confirmCheckout business rejection', buildRequestLogContext(req, {
        code: normalizeDecisionCode(err, 'QUOTE_CONFIRM_REJECTED'),
        reason: err?.details?.reason || null,
        statusCode: err.statusCode
      }));
      return sendCheckoutFlowError(res, err, 'Failed to confirm checkout quote', 'QUOTE_CONFIRM_FAILED');
    }
    logger.error('confirmCheckout failed', buildRequestLogContext(req, {
      error: err.message,
      stack: err.stack
    }));
    return res.status(500).json({
      success: false,
      code: 'QUOTE_CONFIRM_FAILED',
      message: 'Failed to confirm checkout quote'
    });
  }
};
