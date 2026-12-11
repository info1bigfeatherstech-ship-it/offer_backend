const mongoose = require('mongoose');
const User = require('../models/User');
const Order = require('../models/Order');
const CreditPointLedger = require('../models/CreditPointLedger');
const logger = require('../utils/logger');

const VALID_STOREFRONTS = new Set(['ecomm', 'wholesale']);
const RETURN_SETTLEMENT_ELIGIBLE = new Set(['received', 'qc_passed', 'refund_pending']);

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function normalizeStorefront(storefront) {
  const sf = String(storefront || 'ecomm').trim().toLowerCase();
  return VALID_STOREFRONTS.has(sf) ? sf : 'ecomm';
}

function createServiceError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function isDuplicateKeyError(err) {
  return Boolean(err && (err.code === 11000 || err.code === 11001));
}

/**
 * Credit Points redeem quote. 1 point = ₹1.
 * Full payable may be covered (store credit), subject to mutual exclusivity
 * enforced by checkoutComputation (coupon/referral/badge/loyalty blocked).
 */
function computeRedeemQuote({
  balancePoints = 0,
  itemsSubtotal = 0,
  deliveryCharges = 0,
  tax = 0,
  otherDiscount = 0,
  pointsRequested = null
}) {
  const balance = Math.max(0, Math.floor(Number(balancePoints) || 0));
  const subtotal = Math.max(0, round2(Number(itemsSubtotal) || 0));
  const delivery = Math.max(0, round2(Number(deliveryCharges) || 0));
  const taxInr = Math.max(0, round2(Number(tax) || 0));
  const promoDiscount = Math.max(0, round2(Number(otherDiscount) || 0));
  const preCreditPayable = Math.max(0, round2(subtotal + delivery + taxInr - promoDiscount));

  const blocked = (reason) => ({
    eligible: false,
    reason,
    balancePoints: balance,
    rupeePerPoint: 1,
    preCreditPayable,
    maxRedeemablePoints: 0,
    maxRedeemableInr: 0,
    pointsRequested: pointsRequested != null ? Math.max(0, Math.floor(Number(pointsRequested) || 0)) : 0,
    pointsApplied: 0,
    creditDiscount: 0,
    finalPayable: preCreditPayable
  });

  if (promoDiscount > 0) {
    return blocked('promo_no_stack');
  }
  if (balance <= 0 || preCreditPayable <= 0) {
    return blocked(balance <= 0 ? 'insufficient_balance' : 'zero_payable');
  }

  const maxRedeemablePoints = Math.max(0, Math.min(balance, Math.floor(preCreditPayable)));
  const maxRedeemableInr = round2(maxRedeemablePoints);

  if (maxRedeemablePoints <= 0) {
    return {
      ...blocked('below_min_redeem'),
      maxRedeemablePoints,
      maxRedeemableInr
    };
  }

  if (pointsRequested == null || Number(pointsRequested) <= 0) {
    return {
      eligible: true,
      reason: null,
      balancePoints: balance,
      rupeePerPoint: 1,
      preCreditPayable,
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: 0,
      pointsApplied: 0,
      creditDiscount: 0,
      finalPayable: preCreditPayable
    };
  }

  const reqPts = Math.floor(Number(pointsRequested));
  if (!Number.isFinite(reqPts) || reqPts < 1) {
    return {
      ...blocked('below_min_redeem'),
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: Math.max(0, reqPts || 0)
    };
  }

  if (reqPts > maxRedeemablePoints) {
    return {
      eligible: false,
      reason: 'exceeds_max',
      balancePoints: balance,
      rupeePerPoint: 1,
      preCreditPayable,
      maxRedeemablePoints,
      maxRedeemableInr,
      pointsRequested: reqPts,
      pointsApplied: 0,
      creditDiscount: 0,
      finalPayable: preCreditPayable
    };
  }

  const pointsApplied = reqPts;
  const creditDiscount = round2(pointsApplied);
  return {
    eligible: true,
    reason: null,
    balancePoints: balance,
    rupeePerPoint: 1,
    preCreditPayable,
    maxRedeemablePoints,
    maxRedeemableInr,
    pointsRequested: reqPts,
    pointsApplied,
    creditDiscount,
    finalPayable: round2(Math.max(0, preCreditPayable - creditDiscount))
  };
}

/**
 * Max Credit Points grantable for a returned order.
 * Base = items cart value (order.subtotal). Never auto-grants.
 */
function computeReturnCreditEligibleAmount(order) {
  const cartValue = Math.max(0, Math.floor(round2(Number(order?.subtotal) || 0)));
  const totalPaidLike = Math.max(
    0,
    Math.floor(round2(Number(order?.amountPaidInr) || Number(order?.totalAmount) || 0))
  );
  // Prefer cart/items value; never exceed what was charged if totals are lower.
  const maxPoints = Math.max(0, Math.min(cartValue, totalPaidLike > 0 ? totalPaidLike : cartValue));
  return {
    cartValueInr: cartValue,
    maxPoints,
    maxInr: maxPoints,
    rupeePerPoint: 1
  };
}

function assertReturnSettlementEligible(order) {
  if (!order) {
    throw createServiceError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const status = String(order.returnInfo?.status || '').toLowerCase();
  if (!RETURN_SETTLEMENT_ELIGIBLE.has(status)) {
    throw createServiceError(
      409,
      'RETURN_CREDIT_NOT_ELIGIBLE',
      'Credit Points can be granted only after return is received/QC passed',
      { status }
    );
  }
}

function assertNoPriorSettlement(order) {
  const ri = order?.returnInfo || {};
  const settlement = String(ri.settlementType || '').toLowerCase();
  if (settlement === 'refund' || ri.refundId || ri.refundInitiatedAt || Number(ri.refundAmount) > 0) {
    throw createServiceError(
      409,
      'RETURN_ALREADY_REFUNDED',
      'This return was already settled via refund. Credit Points cannot be granted.'
    );
  }
  if (settlement === 'credit_points' || ri.creditPointsGranted || ri.creditPointsLedgerId) {
    throw createServiceError(
      409,
      'RETURN_ALREADY_CREDITED',
      'Credit Points were already granted for this return.'
    );
  }
}

/**
 * Append-only ledger + atomic User.creditPoints balance update.
 * Unique (userId, idempotencyKey) makes concurrent grants/redeems safe.
 */
async function applyLedgerDelta({
  userId,
  storefront = 'ecomm',
  type,
  points,
  orderId = null,
  orderMongoId = null,
  idempotencyKey,
  rupeeValue = 0,
  meta = {},
  createdBy = null,
  note = '',
  session = null,
  clampNegative = false
}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(400, 'INVALID_USER_ID', 'Valid userId is required');
  }
  const key = String(idempotencyKey || '').trim();
  if (!key) {
    throw createServiceError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required');
  }
  if (!CreditPointLedger.LEDGER_TYPES.includes(type)) {
    throw createServiceError(400, 'INVALID_LEDGER_TYPE', `Invalid ledger type: ${type}`);
  }

  const requestedPoints = Math.trunc(Number(points));
  if (!Number.isFinite(requestedPoints) || requestedPoints === 0) {
    return { skipped: true, reason: 'zero_points', ledger: null };
  }

  const sf = normalizeStorefront(storefront);

  let existingQ = CreditPointLedger.findOne({ userId, idempotencyKey: key });
  if (session) existingQ = existingQ.session(session);
  const existingLedger = await existingQ.lean();
  if (existingLedger) {
    return {
      skipped: true,
      duplicate: true,
      ledger: existingLedger,
      balanceAfter: existingLedger.balanceAfter
    };
  }

  let userQ = User.findById(userId).select('creditPoints');
  if (session) userQ = userQ.session(session);
  const userDoc = await userQ.lean();
  if (!userDoc) {
    throw createServiceError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const currentBalance = Math.max(0, Math.floor(Number(userDoc.creditPoints?.balance || 0)));
  const currentLifetimeRedeemed = Math.max(
    0,
    Math.floor(Number(userDoc.creditPoints?.lifetimeRedeemed || 0))
  );

  let effectiveDelta = requestedPoints;
  if (effectiveDelta < 0) {
    const debitAbs = Math.abs(effectiveDelta);
    if (clampNegative) {
      const clamped = Math.min(debitAbs, currentBalance);
      if (clamped <= 0) {
        return {
          skipped: true,
          reason: 'zero_balance_to_clawback',
          ledger: null,
          balanceAfter: currentBalance
        };
      }
      effectiveDelta = -clamped;
    } else if (currentBalance < debitAbs) {
      throw createServiceError(
        400,
        'INSUFFICIENT_CREDIT_POINTS',
        `Insufficient credit points balance (available: ${currentBalance}, required: ${debitAbs})`,
        { available: currentBalance, required: debitAbs }
      );
    }
  }

  const incPatch = {
    'creditPoints.balance': effectiveDelta
  };
  if (type === 'return_credit' || type === 'adjust') {
    if (effectiveDelta > 0) {
      incPatch['creditPoints.lifetimeEarned'] = effectiveDelta;
    }
  } else if (type === 'redeem') {
    incPatch['creditPoints.lifetimeRedeemed'] = Math.abs(effectiveDelta);
  } else if (type === 'redeem_restore') {
    const decRedeemed = Math.min(currentLifetimeRedeemed, Math.max(0, effectiveDelta));
    if (decRedeemed > 0) {
      incPatch['creditPoints.lifetimeRedeemed'] = -decRedeemed;
    }
  } else if (type === 'clawback' && effectiveDelta < 0) {
    // Clawback reduces lifetime earned when possible
    const clawAbs = Math.abs(effectiveDelta);
    // lifetimeEarned decrement handled after update via optional patch — keep simple: only balance
  }

  const userFilter = { _id: userId };
  if (effectiveDelta < 0) {
    userFilter['creditPoints.balance'] = { $gte: Math.abs(effectiveDelta) };
  }

  const updatedUser = await User.findOneAndUpdate(
    userFilter,
    { $inc: incPatch },
    {
      new: true,
      select: 'creditPoints',
      ...(session ? { session } : {})
    }
  ).lean();

  if (!updatedUser) {
    if (effectiveDelta < 0 && clampNegative) {
      let freshQ = User.findById(userId).select('creditPoints');
      if (session) freshQ = freshQ.session(session);
      const freshUser = await freshQ.lean();
      const freshBal = Math.max(0, Math.floor(Number(freshUser?.creditPoints?.balance || 0)));
      const clamped = Math.min(Math.abs(effectiveDelta), freshBal);
      if (clamped <= 0) {
        return {
          skipped: true,
          reason: 'zero_balance_to_clawback',
          ledger: null,
          balanceAfter: freshBal
        };
      }
      return applyLedgerDelta({
        userId,
        storefront: sf,
        type,
        points: -clamped,
        orderId,
        orderMongoId,
        idempotencyKey: key,
        rupeeValue,
        meta,
        createdBy,
        note,
        session,
        clampNegative: true
      });
    }
    throw createServiceError(
      409,
      'INSUFFICIENT_CREDIT_POINTS',
      'Credit points balance changed concurrently. Please retry.'
    );
  }

  const balanceAfter = Math.max(0, Math.floor(Number(updatedUser.creditPoints?.balance || 0)));

  try {
    const created = await CreditPointLedger.create(
      [
        {
          userId,
          storefront: sf,
          type,
          points: effectiveDelta,
          balanceAfter,
          orderId: orderId ? String(orderId) : null,
          orderMongoId: orderMongoId || null,
          idempotencyKey: key,
          rupeeValue: round2(Number(rupeeValue) || Math.abs(effectiveDelta)),
          meta: meta && typeof meta === 'object' ? meta : {},
          createdBy: createdBy || null,
          note: String(note || '').slice(0, 500)
        }
      ],
      session ? { session } : undefined
    );

    return {
      skipped: false,
      duplicate: false,
      ledger: created[0].toObject(),
      balanceAfter
    };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      if (!session) {
        const revertInc = {};
        for (const [k, v] of Object.entries(incPatch)) {
          revertInc[k] = -v;
        }
        await User.updateOne({ _id: userId }, { $inc: revertInc }).catch((revErr) => {
          logger.error('[creditPoints] Failed to revert User balance after duplicate ledger race', {
            userId: String(userId),
            idempotencyKey: key,
            message: revErr?.message
          });
        });
      }
      let raceQ = CreditPointLedger.findOne({ userId, idempotencyKey: key });
      if (session) raceQ = raceQ.session(session);
      const raceExisting = await raceQ.lean();
      return {
        skipped: true,
        duplicate: true,
        ledger: raceExisting || null,
        balanceAfter: raceExisting?.balanceAfter ?? currentBalance
      };
    }
    throw err;
  }
}

async function repairUserCreditBalanceFromLedger(userId, { session = null, force = false } = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(400, 'INVALID_USER_ID', 'Valid userId is required');
  }
  const oid = new mongoose.Types.ObjectId(String(userId));

  const agg = CreditPointLedger.aggregate([
    { $match: { userId: oid } },
    {
      $group: {
        _id: '$userId',
        netPoints: { $sum: '$points' },
        earnedPoints: {
          $sum: {
            $cond: [{ $in: ['$type', ['return_credit', 'adjust']] }, { $max: ['$points', 0] }, 0]
          }
        },
        redeemedRaw: {
          $sum: {
            $cond: [{ $eq: ['$type', 'redeem'] }, { $abs: '$points' }, 0]
          }
        },
        restoredRaw: {
          $sum: {
            $cond: [{ $eq: ['$type', 'redeem_restore'] }, '$points', 0]
          }
        },
        ledgerCount: { $sum: 1 }
      }
    }
  ]);
  if (session) agg.session(session);
  const rows = await agg;
  const row = rows[0] || {
    netPoints: 0,
    earnedPoints: 0,
    redeemedRaw: 0,
    restoredRaw: 0,
    ledgerCount: 0
  };

  const computedBalance = Math.max(0, Math.floor(Number(row.netPoints || 0)));
  const computedEarned = Math.max(0, Math.floor(Number(row.earnedPoints || 0)));
  const computedRedeemed = Math.max(
    0,
    Math.floor(Number(row.redeemedRaw || 0) - Number(row.restoredRaw || 0))
  );

  let userQ = User.findById(oid).select('creditPoints');
  if (session) userQ = userQ.session(session);
  const userDoc = await userQ.lean();
  if (!userDoc) {
    throw createServiceError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const prevBalance = Math.max(0, Math.floor(Number(userDoc.creditPoints?.balance || 0)));
  const prevEarned = Math.max(0, Math.floor(Number(userDoc.creditPoints?.lifetimeEarned || 0)));
  const prevRedeemed = Math.max(0, Math.floor(Number(userDoc.creditPoints?.lifetimeRedeemed || 0)));

  const drifted =
    prevBalance !== computedBalance ||
    prevEarned !== computedEarned ||
    prevRedeemed !== computedRedeemed;

  if (drifted || force) {
    await User.updateOne(
      { _id: oid },
      {
        $set: {
          'creditPoints.balance': computedBalance,
          'creditPoints.lifetimeEarned': computedEarned,
          'creditPoints.lifetimeRedeemed': computedRedeemed
        }
      },
      session ? { session } : undefined
    );
  }

  return {
    userId: String(oid),
    drifted,
    repaired: drifted || force,
    ledgerCount: row.ledgerCount,
    previous: {
      balance: prevBalance,
      lifetimeEarned: prevEarned,
      lifetimeRedeemed: prevRedeemed
    },
    current: {
      balance: computedBalance,
      lifetimeEarned: computedEarned,
      lifetimeRedeemed: computedRedeemed
    }
  };
}

async function ensureUserCreditBalanceSynced(userId) {
  return repairUserCreditBalanceFromLedger(userId, { force: false });
}

/**
 * Admin-triggered grant after warehouse receive/QC.
 * Mutually exclusive with refund settlement.
 */
async function grantReturnCreditPoints(order, {
  amountInr = null,
  adminUserId = null,
  session = null,
  note = ''
} = {}) {
  if (!order || !order.userId || !order.orderId) {
    throw createServiceError(400, 'INVALID_ORDER', 'Valid order is required');
  }
  if (String(order.storefront || 'ecomm').toLowerCase() === 'dropship') {
    throw createServiceError(400, 'DROPSHIP_EXCLUDED', 'Credit Points are not available for dropship orders');
  }

  assertReturnSettlementEligible(order);
  assertNoPriorSettlement(order);

  const eligible = computeReturnCreditEligibleAmount(order);
  if (eligible.maxPoints <= 0) {
    throw createServiceError(400, 'ZERO_CREDIT_ELIGIBLE', 'No credit points amount available for this return');
  }

  let points = eligible.maxPoints;
  if (amountInr != null && amountInr !== '') {
    const requested = Math.floor(Number(amountInr));
    if (!Number.isFinite(requested) || requested < 1) {
      throw createServiceError(400, 'INVALID_CREDIT_AMOUNT', 'amountInr must be a positive integer (₹1 = 1 point)');
    }
    if (requested > eligible.maxPoints) {
      throw createServiceError(
        400,
        'CREDIT_AMOUNT_EXCEEDS_MAX',
        `amountInr cannot exceed ${eligible.maxPoints} (returned items cart value)`,
        { maxPoints: eligible.maxPoints, cartValueInr: eligible.cartValueInr }
      );
    }
    points = requested;
  }

  const ownSession = !session;
  const activeSession = session || (await mongoose.startSession());
  if (ownSession) activeSession.startTransaction();

  try {
    // Re-load order inside transaction for race safety
    let orderQ = Order.findOne({ _id: order._id });
    if (activeSession) orderQ = orderQ.session(activeSession);
    const locked = await orderQ;
    if (!locked) {
      throw createServiceError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    assertReturnSettlementEligible(locked);
    assertNoPriorSettlement(locked);

    const res = await applyLedgerDelta({
      userId: locked.userId,
      storefront: locked.storefront || 'ecomm',
      type: 'return_credit',
      points,
      orderId: locked.orderId,
      orderMongoId: locked._id,
      idempotencyKey: `return_credit:${locked.orderId}`,
      rupeeValue: points,
      meta: {
        cartValueInr: eligible.cartValueInr,
        maxPoints: eligible.maxPoints,
        grantedBy: adminUserId ? String(adminUserId) : null
      },
      createdBy: adminUserId || null,
      note: note || `Return credit ${points} pts for order ${locked.orderId}`,
      session: activeSession
    });

    const { mergeReturnInfo } = require('./rtoRefund.service');
    locked.returnInfo = mergeReturnInfo(locked.returnInfo, {
      settlementType: 'credit_points',
      creditPointsGranted: true,
      creditPointsAmount: points,
      creditPointsLedgerId: res.ledger?._id || locked.returnInfo?.creditPointsLedgerId || null,
      creditPointsGrantedAt: locked.returnInfo?.creditPointsGrantedAt || new Date(),
      creditPointsGrantedBy: adminUserId || locked.returnInfo?.creditPointsGrantedBy || null,
      status: 'credit_points_granted'
    });
    locked.markModified('returnInfo');
    await locked.save({ session: activeSession });

    if (ownSession) {
      await activeSession.commitTransaction();
      activeSession.endSession();
    }

    // Sync caller's in-memory order
    order.returnInfo = locked.returnInfo;

    return {
      skipped: Boolean(res.skipped),
      duplicate: Boolean(res.duplicate),
      points,
      balanceAfter: res.balanceAfter,
      ledger: res.ledger,
      orderId: locked.orderId,
      eligible
    };
  } catch (err) {
    if (ownSession) {
      await activeSession.abortTransaction().catch(() => {});
      activeSession.endSession();
    }
    throw err;
  }
}

async function debitRedeemForOrder(order, { session = null } = {}) {
  const redeemed = Math.max(0, Math.floor(Number(order?.creditPoints?.redeemed || 0)));
  if (!order || redeemed <= 0) {
    return { skipped: true, reason: 'no_points_redeemed' };
  }

  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: order.storefront || 'ecomm',
    type: 'redeem',
    points: -redeemed,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `redeem:${order.orderId}`,
    rupeeValue: round2(Number(order.creditPoints?.discountInr || redeemed)),
    note: `Redeemed ${redeemed} credit pts on order ${order.orderId}`,
    session,
    clampNegative: false
  });

  order.creditPoints = {
    ...(order.creditPoints?.toObject ? order.creditPoints.toObject() : order.creditPoints || {}),
    redeemStatus: 'debited',
    redeemLedgerId: res.ledger?._id || order.creditPoints?.redeemLedgerId || null
  };
  if (typeof order.markModified === 'function') {
    order.markModified('creditPoints');
  }
  return res;
}

async function restoreRedeemForOrder(order, { session = null, reason = 'order_cancelled' } = {}) {
  const redeemed = Math.max(0, Math.floor(Number(order?.creditPoints?.redeemed || 0)));
  const status = String(order?.creditPoints?.redeemStatus || 'none');
  if (!order || redeemed <= 0 || status === 'none' || status === 'restored') {
    return { skipped: true, reason: 'nothing_to_restore' };
  }

  const res = await applyLedgerDelta({
    userId: order.userId,
    storefront: order.storefront || 'ecomm',
    type: 'redeem_restore',
    points: redeemed,
    orderId: order.orderId,
    orderMongoId: order._id,
    idempotencyKey: `redeem_restore:${order.orderId}`,
    rupeeValue: round2(Number(order.creditPoints?.discountInr || redeemed)),
    meta: { reason },
    note: `Restored ${redeemed} credit pts from cancelled/failed order ${order.orderId}`,
    session
  });

  order.creditPoints = {
    ...(order.creditPoints?.toObject ? order.creditPoints.toObject() : order.creditPoints || {}),
    redeemStatus: 'restored'
  };
  if (typeof order.markModified === 'function') {
    order.markModified('creditPoints');
  }
  return res;
}

module.exports = {
  round2,
  computeRedeemQuote,
  computeReturnCreditEligibleAmount,
  applyLedgerDelta,
  repairUserCreditBalanceFromLedger,
  ensureUserCreditBalanceSynced,
  grantReturnCreditPoints,
  debitRedeemForOrder,
  restoreRedeemForOrder,
  RETURN_SETTLEMENT_ELIGIBLE
};
