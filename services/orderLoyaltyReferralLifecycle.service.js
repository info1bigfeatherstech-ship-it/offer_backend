/**
 * Orchestrates Loyalty Points & Referral Code side-effects across ALL Order/Payment/Shipment
 * lifecycle transitions. Every hook is idempotent and fault-isolated so it never breaks
 * existing order/payment/webhook flows.
 */
const loyaltyPointsService = require('./loyaltyPoints.service');
const creditPointsService = require('./creditPoints.service');
const referralService = require('./referral.service');
const loyaltyBadgeService = require('./loyaltyBadge.service');
const logger = require('../utils/logger');

function isEligibleOrder(order) {
  if (!order || !order.orderId || !order.userId) return false;
  if (String(order.storefront || 'ecomm').toLowerCase() === 'dropship') return false;
  return true;
}

/**
 * 1. Called INSIDE Order Create DB transaction.
 *    Must throw on failure so the order transaction rolls back atomically.
 */
async function onOrderCreatedInTransaction(
  order,
  { appliedReferral = null, appliedBadgeOffer = null, session } = {}
) {
  if (!isEligibleOrder(order)) return;

  if (Number(order.loyaltyPoints?.redeemed || 0) > 0) {
    await loyaltyPointsService.debitRedeemForOrder(order, { session });
  }

  if (Number(order.creditPoints?.redeemed || 0) > 0) {
    await creditPointsService.debitRedeemForOrder(order, { session });
  }

  if (appliedReferral && appliedReferral.code && appliedReferral.referralCodeId) {
    await referralService.reserveRedemptionForOrder(order, appliedReferral, { session });
  }

  if (appliedBadgeOffer && appliedBadgeOffer.offerId) {
    await loyaltyBadgeService.reserveClaimForOrder(order, appliedBadgeOffer, { session });
  }
}

/**
 * 2. Called when Prepaid or Partial Payment is captured (Razorpay verify or webhook).
 *    Credits loyalty earn AND credits referrer reward.
 */
async function onOrderPaymentCaptured(order, { trigger = 'payment_captured', persistOrder = false } = {}) {
  if (!isEligibleOrder(order)) return { dirty: false };

  const payStatus = String(order.paymentStatus || '').toLowerCase();
  const paidInr = Number(order.amountPaidInr || 0);
  if (payStatus !== 'paid' && payStatus !== 'partially_paid' && paidInr <= 0.005) {
    return { dirty: false };
  }

  let dirty = false;

  try {
    const earnRes = await loyaltyPointsService.creditEarnForOrder(order, { trigger });
    if (earnRes && !earnRes.skipped) dirty = true;
    else if (order.loyaltyPoints?.earnStatus === 'skipped') dirty = true;
  } catch (err) {
    logger.error('[loyaltyLifecycle] creditEarnForOrder failed on payment capture', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await referralService.creditReferrerRewardForOrder(order, { trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] creditReferrerRewardForOrder failed on payment capture', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.fulfillClaimForOrder(order, { trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] fulfillClaimForOrder failed on payment capture', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.evaluateUserBadge(order.userId, order.storefront || 'ecomm', { persist: true });
  } catch (err) {
    logger.warn('[loyaltyLifecycle] evaluateUserBadge failed on payment capture', {
      orderId: order.orderId,
      message: err?.message
    });
  }

  if (dirty && persistOrder && typeof order.save === 'function') {
    await order.save().catch((saveErr) => {
      logger.error('[loyaltyLifecycle] Failed to persist order after payment capture loyalty update', {
        orderId: order.orderId,
        message: saveErr?.message
      });
    });
  }

  return { dirty };
}

/**
 * 3. Called when an order transitions to `delivered` (COD delivery, self-pickup, admin status, carrier webhook).
 *    Idempotently credits loyalty earn + referrer reward (especially for full COD orders).
 */
async function onOrderDelivered(order, { trigger = 'order_delivered', persistOrder = true } = {}) {
  if (!isEligibleOrder(order)) return { dirty: false };
  if (String(order.orderStatus || '').toLowerCase() !== 'delivered') {
    return { dirty: false };
  }

  let dirty = false;

  try {
    const earnRes = await loyaltyPointsService.creditEarnForOrder(order, { trigger });
    if (earnRes && !earnRes.skipped) dirty = true;
    else if (order.loyaltyPoints?.earnStatus === 'skipped') dirty = true;
  } catch (err) {
    logger.error('[loyaltyLifecycle] creditEarnForOrder failed on delivery', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await referralService.creditReferrerRewardForOrder(order, { trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] creditReferrerRewardForOrder failed on delivery', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.fulfillClaimForOrder(order, { trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] fulfillClaimForOrder failed on delivery', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.evaluateUserBadge(order.userId, order.storefront || 'ecomm', { persist: true });
  } catch (err) {
    logger.warn('[loyaltyLifecycle] evaluateUserBadge failed on delivery', {
      orderId: order.orderId,
      message: err?.message
    });
  }

  if (dirty && persistOrder && typeof order.save === 'function') {
    await order.save().catch((saveErr) => {
      logger.error('[loyaltyLifecycle] Failed to persist order after delivery loyalty update', {
        orderId: order.orderId,
        message: saveErr?.message
      });
    });
  }

  return { dirty };
}

/**
 * 4. Called when an order is Cancelled, Payment Failed, or Payment Hold Expired.
 *    Restores redeemed loyalty points, voids reserved referral (or claws back if already credited),
 *    and claws back earned loyalty points if already credited.
 */
async function onOrderCancelledOrFailed(
  order,
  { session = null, reason = 'order_cancelled', persistOrder = false } = {}
) {
  if (!isEligibleOrder(order)) return { dirty: false };

  let dirty = false;

  try {
    const restoreRes = await loyaltyPointsService.restoreRedeemForOrder(order, { session, reason });
    if (restoreRes && !restoreRes.skipped) dirty = true;
  } catch (err) {
    logger.error('[loyaltyLifecycle] restoreRedeemForOrder failed', {
      orderId: order.orderId,
      reason,
      message: err?.message
    });
    if (session) throw err;
  }

  try {
    const creditRestoreRes = await creditPointsService.restoreRedeemForOrder(order, {
      session,
      reason
    });
    if (creditRestoreRes && !creditRestoreRes.skipped) dirty = true;
  } catch (err) {
    logger.error('[loyaltyLifecycle] creditPoints.restoreRedeemForOrder failed', {
      orderId: order.orderId,
      reason,
      message: err?.message
    });
    if (session) throw err;
  }

  // If earned points were already credited (e.g. paid order cancelled), claw them back too
  if (order.loyaltyPoints?.earnStatus === 'credited') {
    try {
      const clawRes = await loyaltyPointsService.clawbackEarnForOrder(order, { session, trigger: reason });
      if (clawRes && !clawRes.skipped) dirty = true;
    } catch (err) {
      logger.error('[loyaltyLifecycle] clawbackEarnForOrder failed on cancel', {
        orderId: order.orderId,
        reason,
        message: err?.message
      });
      if (session) throw err;
    }
  }

  try {
    await referralService.voidRedemptionForOrder(order, { session, reason });
  } catch (err) {
    logger.error('[loyaltyLifecycle] voidRedemptionForOrder failed', {
      orderId: order.orderId,
      reason,
      message: err?.message
    });
    if (session) throw err;
  }

  try {
    await loyaltyBadgeService.voidClaimForOrder(order, { session, reason });
  } catch (err) {
    logger.error('[loyaltyLifecycle] voidClaimForOrder failed', {
      orderId: order.orderId,
      reason,
      message: err?.message
    });
    if (session) throw err;
  }

  if (!session) {
    try {
      await loyaltyBadgeService.evaluateUserBadge(order.userId, order.storefront || 'ecomm', { persist: true });
    } catch (err) {
      logger.warn('[loyaltyLifecycle] evaluateUserBadge failed on cancel', {
        orderId: order.orderId,
        message: err?.message
      });
    }
  }

  if (dirty && persistOrder && typeof order.save === 'function') {
    await order.save(session ? { session } : undefined).catch((saveErr) => {
      logger.error('[loyaltyLifecycle] Failed to persist order after cancel loyalty update', {
        orderId: order.orderId,
        message: saveErr?.message
      });
    });
  }

  return { dirty };
}

/**
 * 5. Called on RTO, Return refund, or Full Refund.
 *    Claws back earned loyalty points AND claws back referrer reward (or voids if still reserved).
 */
async function onOrderRtoOrReturnOrFullRefund(
  order,
  { trigger = 'rto_or_refund', persistOrder = true } = {}
) {
  if (!isEligibleOrder(order)) return { dirty: false };

  let dirty = false;

  try {
    const clawRes = await loyaltyPointsService.clawbackEarnForOrder(order, { trigger });
    if (clawRes && !clawRes.skipped) dirty = true;
  } catch (err) {
    logger.error('[loyaltyLifecycle] clawbackEarnForOrder failed', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await referralService.clawbackReferrerRewardForOrder(order, { reason: trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] clawbackReferrerRewardForOrder failed', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.voidClaimForOrder(order, { reason: trigger });
  } catch (err) {
    logger.error('[loyaltyLifecycle] voidClaimForOrder failed on RTO/refund', {
      orderId: order.orderId,
      trigger,
      message: err?.message
    });
  }

  try {
    await loyaltyBadgeService.evaluateUserBadge(order.userId, order.storefront || 'ecomm', { persist: true });
  } catch (err) {
    logger.warn('[loyaltyLifecycle] evaluateUserBadge failed on RTO/refund', {
      orderId: order.orderId,
      message: err?.message
    });
  }

  if (dirty && persistOrder && typeof order.save === 'function') {
    await order.save().catch((saveErr) => {
      logger.error('[loyaltyLifecycle] Failed to persist order after clawback loyalty update', {
        orderId: order.orderId,
        message: saveErr?.message
      });
    });
  }

  return { dirty };
}

module.exports = {
  onOrderCreatedInTransaction,
  onOrderPaymentCaptured,
  onOrderDelivered,
  onOrderCancelledOrFailed,
  onOrderRtoOrReturnOrFullRefund
};
