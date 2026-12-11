/**
 * Server-side checkout totals: cart lines from live catalog, coupon math, Shiprocket quote inputs.
 * Used by checkout quote + order creation — never trust client-submitted prices.
 */
const crypto = require('crypto');
const Coupon = require('../models/Coupon');
const Product = require('../models/Product');
const User = require('../models/User');
const loyaltyPointsService = require('./loyaltyPoints.service');
const creditPointsService = require('./creditPoints.service');
const referralService = require('./referral.service');
const loyaltyBadgeService = require('./loyaltyBadge.service');
const {
  checkDeliveryAvailabilityForActiveProvider
} = require('./shippingQuote.service');
const {
  isProductListedOnStorefront,
  isVariantListedOnStorefront
} = require('../utils/storefrontCatalog');
const {
  resolveCartItemProductId,
  resolveCartItemVariantId,
  loadProductForCartItem
} = require('./cartSanitize.service');
const {
  resolveVariantShipping,
  unitWeightKgFromResolvedShipping,
  unitDimsCmFromResolvedShipping,
  shippingDimCm
} = require('../utils/variantCatalogFields');
const { overlayExternalStockOnProducts } = require('./inventoryStockOverlay.service');
const { normalizeProductCode } = require('../utils/productCode');

const roundMoney2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const findVariant = (product, variantId) => {
  if (!product || !product.variants) return null;
  return product.variants.find((v) => String(v._id) === String(variantId));
};

const getStorefrontSpecificPrice = (variant, storefront) => {
  const now = new Date();
  if (storefront === 'wholesale') {
    const wholesaleBase = variant.price?.wholesaleBase || variant.price?.base || 0;
    let wholesaleSale = variant.price?.wholesaleSale || variant.price?.wholesaleBase || wholesaleBase;
    const isWholesaleSaleValid =
      wholesaleSale !== wholesaleBase &&
      (!variant.price?.wholesaleSaleStartDate || now >= variant.price.wholesaleSaleStartDate) &&
      (!variant.price?.wholesaleSaleEndDate || now <= variant.price.wholesaleSaleEndDate);
    return {
      base: wholesaleBase,
      sale: isWholesaleSaleValid ? wholesaleSale : wholesaleBase,
      moq: variant.minimumOrderQuantity || 1
    };
  }
  // Dropship payable is dropshipBase only (never ecomm sale/base).
  if (storefront === 'dropship') {
    const dropshipBase = Number(variant.price?.dropshipBase);
    const payable = Number.isFinite(dropshipBase) && dropshipBase > 0 ? dropshipBase : 0;
    return { base: payable, sale: payable, moq: 1 };
  }
  const base = variant.price?.base || 0;
  let sale = variant.price?.sale || null;
  const isSaleValid =
    sale &&
    sale < base &&
    (!variant.price?.saleStartDate || now >= variant.price.saleStartDate) &&
    (!variant.price?.saleEndDate || now <= variant.price.saleEndDate);
  return { base, sale: isSaleValid ? sale : base, moq: 1 };
};

const couponUserEligible = (coupon, finalUserType) => {
  if (!coupon || !Array.isArray(coupon.applicableUsers)) return false;
  if (finalUserType === 'wholesaler') return coupon.applicableUsers.includes('wholesaler');
  if (finalUserType === 'normal') {
    return coupon.applicableUsers.includes('user') || coupon.applicableUsers.includes('normal');
  }
  return coupon.applicableUsers.includes(finalUserType);
};

const calculateTax = (linesOrSubtotal) => {
  if (Array.isArray(linesOrSubtotal)) {
    const totalTax = linesOrSubtotal.reduce((sum, line) => {
      const gstRate = Number(line?.product?.gstRate);
      if (!Number.isFinite(gstRate) || gstRate <= 0) return sum;
      const itemTotal = Number(line?.itemTotal) || 0;
      return sum + (itemTotal * gstRate) / 100;
    }, 0);
    return roundMoney2(totalTax);
  }

  // Fallback for legacy callers still passing subtotal only.
  const subtotal = Number(linesOrSubtotal) || 0;
  return roundMoney2(subtotal * 0.18);
};

function cartFingerprintFromItems(items) {
  const key = (items || [])
    .map((i) => `${i.productId}:${i.variantId}:${i.quantity}`)
    .sort()
    .join('|');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/**
 * Aggregate package hints for courier APIs (max L/W, stacked height from catalog dims).
 * Each line uses variant-level shipping with product-level fallback (Option B).
 */
function aggregateShipping(lines) {
  let totalWeightKg = 0;
  let maxL = 0;
  let maxW = 0;
  let heightStack = 0;

  for (const line of lines) {
    const sh = resolveVariantShipping(line.variant, line.product);
    const w = unitWeightKgFromResolvedShipping(sh);
    const dims = unitDimsCmFromResolvedShipping(sh);
    const l = shippingDimCm(dims?.lengthCm);
    const wi = shippingDimCm(dims?.widthCm);
    const h = shippingDimCm(dims?.heightCm);
    const qty = Math.max(0, Number(line.quantity) || 0);
    totalWeightKg += w * qty;
    maxL = Math.max(maxL, l);
    maxW = Math.max(maxW, wi);
    heightStack += h * qty;
  }

  const heightCm = Math.min(200, Math.max(1, heightStack));
  return {
    weightKg: Math.max(0.05, roundMoney2(totalWeightKg)),
    lengthCm: maxL || 1,
    widthCm: maxW || 1,
    heightCm
  };
}

/**
 * @param {import('mongoose').Document} cart
 * @param {'normal'|'wholesaler'} finalUserType
 * @param {import('mongoose').ClientSession|null} session
 * @returns {Promise<{ lines: any[], subtotal: number, orderItems: any[], totalWeight: number, dims: object, fingerprint: string }>}
 */
async function evaluateCartForCheckout(cart, finalUserType, session = null, storefront = 'ecomm') {
  if (!cart?.items?.length) {
    const err = new Error('Cart is empty');
    err.statusCode = 400;
    throw err;
  }

  const lines = [];
  let subtotal = 0;
  let totalWeight = 0;
  const orderItems = [];

  // Pass 1: resolve products/variants (then one inventory batch overlay).
  const resolved = [];
  for (const cartItem of cart.items) {
    const productId = resolveCartItemProductId(cartItem);
    const variantId = resolveCartItemVariantId(cartItem);
    if (!productId) {
      const err = new Error('Product not available');
      err.statusCode = 404;
      err.code = 'CART_LINE_INVALID';
      throw err;
    }

    let pq = Product.findById(productId).select(
      'name slug variants shipping hsnCode gstRate isFragile status channelStatus'
    );
    if (session) pq = pq.session(session);
    let product = await pq;

    if (!product) {
      product = await loadProductForCartItem(cartItem, storefront);
    }

    if (!product) {
      const err = new Error('Product not available');
      err.statusCode = 404;
      err.code = 'PRODUCT_NOT_FOUND';
      throw err;
    }

    if (!isProductListedOnStorefront(product, storefront)) {
      const err = new Error('Product not available on this storefront');
      err.statusCode = 404;
      err.code = 'PRODUCT_NOT_AVAILABLE_ON_STOREFRONT';
      throw err;
    }

    const variant = findVariant(product, variantId || cartItem.variantId);
    if (!variant || !isVariantListedOnStorefront(variant, storefront)) {
      const err = new Error('Variant not found');
      err.statusCode = 404;
      err.code = 'VARIANT_NOT_AVAILABLE_ON_STOREFRONT';
      throw err;
    }

    resolved.push({ cartItem, product, variant });
  }

  await overlayExternalStockOnProducts(
    resolved.map((r) => r.product),
    { storefront, logContext: 'evaluateCartForCheckout' }
  );

  // Pass 2: stock + price using overlaid quantities.
  for (const { cartItem, product, variant } of resolved) {
    if (variant.inventory?.trackInventory && variant.inventory.quantity < cartItem.quantity) {
      const err = new Error(`${product.name} has only ${variant.inventory.quantity} in stock`);
      err.statusCode = 400;
      throw err;
    }

    const price = getStorefrontSpecificPrice(variant, storefront);
    if (storefront === 'wholesale' && cartItem.quantity < price.moq) {
      const err = new Error(`Minimum order quantity for ${product.name} is ${price.moq}`);
      err.statusCode = 400;
      throw err;
    }

    const itemTotal = roundMoney2(price.sale * cartItem.quantity);
    subtotal += itemTotal;
    const resolvedShipping = resolveVariantShipping(variant, product);
    totalWeight += cartItem.quantity * unitWeightKgFromResolvedShipping(resolvedShipping);

    lines.push({ product, variant, quantity: cartItem.quantity, itemTotal, resolvedShipping });
    orderItems.push({
      productId: product._id,
      variantId: variant._id,
      productCode: normalizeProductCode(variant.productCode) || null,
      quantity: cartItem.quantity,
      priceSnapshot: {
        base: price.base,
        sale: price.sale,
        total: itemTotal
      },
      variantAttributesSnapshot: cartItem.variantAttributesSnapshot || [],
      userType: finalUserType,
        hsnCode: product.hsnCode,
        gstRate: product.gstRate,
        isFragile: product.isFragile || false
    });
  }

  const dims = aggregateShipping(lines);

  const fingerprint = cartFingerprintFromItems(cart.items);

  return {
    lines,
    subtotal: roundMoney2(subtotal),
    orderItems,
    totalWeight: Math.max(0.05, roundMoney2(totalWeight)),
    dims,
    fingerprint
  };
}

async function resolveCouponDiscount(couponCode, subtotal, finalUserType, session, { consumeUsage }) {
  let discount = 0;
  let appliedCouponCode = null;
  if (!couponCode || !String(couponCode).trim()) {
    return { discount, appliedCouponCode, couponDoc: null };
  }

  let cq = Coupon.findOne({ code: String(couponCode).toUpperCase().trim(), isActive: true });
  if (session) cq = cq.session(session);
  const coupon = await cq;

  if (!coupon) {
    return { discount, appliedCouponCode, couponDoc: null };
  }

  const isExpired = coupon.expiryDate && coupon.expiryDate < new Date();
  const meetsMinOrder = !coupon.minOrderValue || subtotal >= coupon.minOrderValue;
  const isUserEligible = couponUserEligible(coupon, finalUserType);
  const usageLimit = Number(coupon.usageLimit);
  const isUsageLimited = Number.isFinite(usageLimit) && usageLimit > 0;
  const hasUsageLeft = !isUsageLimited || Number(coupon.usedCount || 0) < usageLimit;

  if (!isExpired && meetsMinOrder && isUserEligible && hasUsageLeft) {
    if (coupon.discountType === 'percentage') {
      discount = (subtotal * coupon.discountValue) / 100;
      if (coupon.maxDiscountAmount && discount > coupon.maxDiscountAmount) {
        discount = coupon.maxDiscountAmount;
      }
    } else {
      discount = coupon.discountValue;
    }
    discount = roundMoney2(Math.min(discount, subtotal));
    appliedCouponCode = coupon.code;

    if (consumeUsage) {
      const usageFilter = { _id: coupon._id };
      if (isUsageLimited) {
        usageFilter.usedCount = { $lt: usageLimit };
      }

      let uq = Coupon.updateOne(usageFilter, { $inc: { usedCount: 1 } });
      if (session) uq = uq.session(session);
      const usageResult = await uq;
      if (usageResult.modifiedCount !== 1) {
        const err = new Error('Coupon usage limit has been reached');
        err.statusCode = 409;
        err.code = 'COUPON_USAGE_EXHAUSTED';
        throw err;
      }
    }
  }

  return { discount, appliedCouponCode, couponDoc: coupon };
}

/**
 * Full pricing + active shipping provider quote for a pincode.
 */
async function computeCheckoutTotals({
  cart,
  postalCode,
  finalUserType,
  storefront = 'ecomm',
  couponCode,
  referralCode = null,
  badgeOfferId = null,
  userId = null,
  loyaltyPointsToRedeem = 0,
  creditPointsToRedeem = 0,
  session,
  consumeCoupon,
  codAmountForShiprocket = 0,
  deliveryChargesOverride = null,
  deliveryMetaOverride = null
}) {
  const evaluated = await evaluateCartForCheckout(cart, finalUserType, session, storefront);

  const normalizedCoupon = couponCode ? String(couponCode).trim().toUpperCase() : '';
  const normalizedReferral = referralCode ? String(referralCode).trim().toUpperCase() : '';
  const normalizedBadgeOfferId = badgeOfferId ? String(badgeOfferId).trim() : '';
  const reqLoyaltyPoints = Math.max(0, Math.floor(Number(loyaltyPointsToRedeem) || 0));
  const reqCreditPoints = Math.max(0, Math.floor(Number(creditPointsToRedeem) || 0));

  // STRICT Option 1 Rule: Only ONE benefit per order across Coupon, Referral, Badge Offer, Loyalty Points, and Credit Points.
  const activeBenefitKinds = [];
  if (normalizedCoupon) activeBenefitKinds.push('coupon');
  if (normalizedReferral) activeBenefitKinds.push('referral');
  if (normalizedBadgeOfferId) activeBenefitKinds.push('badge_offer');
  if (reqLoyaltyPoints > 0) activeBenefitKinds.push('loyalty_points');
  if (reqCreditPoints > 0) activeBenefitKinds.push('credit_points');

  if (activeBenefitKinds.length > 1) {
    const err = new Error(
      'Only one benefit (coupon, referral code, badge offer, loyalty points, or credit points) can be applied per order.'
    );
    err.statusCode = 400;
    err.code = 'PROMO_EXCLUSIVITY_VIOLATION';
    err.details = { appliedBenefits: activeBenefitKinds };
    throw err;
  }

  if (normalizedCoupon && referralService.isReferralCodeFormat(normalizedCoupon)) {
    const err = new Error('This is a referral code. Please apply it as a referral code instead of a coupon.');
    err.statusCode = 400;
    err.code = 'CODE_IS_REFERRAL';
    throw err;
  }

  let discount = 0;
  let appliedCouponCode = null;
  let appliedReferral = null;
  let appliedBadgeOffer = null;

  if (normalizedReferral) {
    const refQuote = await referralService.quoteDiscount({
      code: normalizedReferral,
      userId,
      storefront,
      subtotal: evaluated.subtotal,
      session
    });
    discount = refQuote.discount;
    appliedReferral = {
      code: refQuote.code,
      referralCodeId: refQuote.referralCodeId,
      ownerUserId: refQuote.ownerUserId,
      discountInr: refQuote.discount,
      discountType: refQuote.discountType,
      discountValue: refQuote.discountValue,
      rewardPoints: refQuote.rewardPoints
    };
  } else if (normalizedBadgeOfferId) {
    // Preliminary quote (deliveryCharges finalized below for free_shipping)
    const badgeQuote = await loyaltyBadgeService.quoteBadgeOfferForCheckout({
      offerId: normalizedBadgeOfferId,
      userId,
      storefront,
      subtotal: evaluated.subtotal,
      deliveryCharges: 0,
      session
    });
    discount = badgeQuote.discountInr;
    appliedBadgeOffer = {
      offerId: badgeQuote.offerId,
      badgeId: badgeQuote.badgeId,
      badgeName: badgeQuote.badgeName,
      title: badgeQuote.title,
      offerType: badgeQuote.offerType,
      discountInr: badgeQuote.discountInr,
      freeShippingInr: 0,
      bonusPoints: badgeQuote.bonusPoints || 0,
      giftSnapshot: badgeQuote.giftSnapshot || undefined
    };
  } else if (normalizedCoupon) {
    const couponRes = await resolveCouponDiscount(
      normalizedCoupon,
      evaluated.subtotal,
      finalUserType,
      session,
      { consumeUsage: consumeCoupon }
    );
    discount = couponRes.discount;
    appliedCouponCode = couponRes.appliedCouponCode;
  }

  let deliveryCharges;
  let deliveryMeta;

  if (deliveryChargesOverride != null && Number.isFinite(Number(deliveryChargesOverride))) {
    deliveryCharges = roundMoney2(Number(deliveryChargesOverride));
    const baseOverride =
      deliveryMetaOverride && typeof deliveryMetaOverride === 'object' ? deliveryMetaOverride : {};
    deliveryMeta = {
      estimatedDays: baseOverride.estimatedDays ?? null,
      courierName: baseOverride.courierName ?? null,
      courierCompanyId:
        baseOverride.courierCompanyId != null && Number.isFinite(Number(baseOverride.courierCompanyId))
          ? Number(baseOverride.courierCompanyId)
          : null,
      shipmozoCourierId:
        baseOverride.shipmozoCourierId != null && Number.isFinite(Number(baseOverride.shipmozoCourierId))
          ? Number(baseOverride.shipmozoCourierId)
          : null,
      shippingProvider: baseOverride.shippingProvider || baseOverride.provider || null,
      pickupsAutomaticallyScheduled:
        baseOverride.pickupsAutomaticallyScheduled != null
          ? Boolean(baseOverride.pickupsAutomaticallyScheduled)
          : null,
      isDeliverable: baseOverride.isDeliverable !== false,
      codAvailable: baseOverride.codAvailable !== false,
      mock: Boolean(baseOverride.mock),
      freightInr:
        baseOverride.freightInr != null && Number.isFinite(Number(baseOverride.freightInr))
          ? roundMoney2(Number(baseOverride.freightInr))
          : null,
      codFeeInr:
        baseOverride.codFeeInr != null && Number.isFinite(Number(baseOverride.codFeeInr))
          ? roundMoney2(Number(baseOverride.codFeeInr))
          : null
    };
  } else {
    const ship = await checkDeliveryAvailabilityForActiveProvider(postalCode, {
      weightKg: evaluated.totalWeight,
      lengthCm: evaluated.dims.lengthCm,
      widthCm: evaluated.dims.widthCm,
      heightCm: evaluated.dims.heightCm,
      codAmount: codAmountForShiprocket,
      orderAmount: Math.max(0, evaluated.subtotal - discount),
      storefront
    });

    if (!ship.isDeliverable) {
      const err = new Error(ship.message || 'Delivery not available for this pincode');
      err.statusCode = 400;
      err.code = 'NOT_SERVICEABLE';
      throw err;
    }

    deliveryCharges = roundMoney2(Number(ship.deliveryCharges) || 0);
    const cid =
      ship.courierCompanyId != null && Number.isFinite(Number(ship.courierCompanyId))
        ? Number(ship.courierCompanyId)
        : null;
    const smCourierId =
      ship.shipmozoCourierId != null && Number.isFinite(Number(ship.shipmozoCourierId))
        ? Number(ship.shipmozoCourierId)
        : ship.shippingProvider === 'shipmozo'
          ? cid
          : null;
    deliveryMeta = {
      estimatedDays: ship.estimatedDays,
      courierName: ship.courierName,
      courierCompanyId: cid,
      shipmozoCourierId: smCourierId,
      shippingProvider: ship.shippingProvider || ship.provider || null,
      pickupsAutomaticallyScheduled:
        ship.pickupsAutomaticallyScheduled != null
          ? Boolean(ship.pickupsAutomaticallyScheduled)
          : null,
      isDeliverable: ship.isDeliverable,
      codAvailable: ship.codAvailable !== false,
      mock: ship.mock,
      freightInr:
        ship.freightInr != null && Number.isFinite(Number(ship.freightInr))
          ? roundMoney2(Number(ship.freightInr))
          : deliveryCharges,
      codFeeInr:
        ship.codFeeInr != null && Number.isFinite(Number(ship.codFeeInr))
          ? roundMoney2(Number(ship.codFeeInr))
          : 0
    };
  }

  const tax = calculateTax(evaluated.lines);

  // Finalize free_shipping badge offer against computed deliveryCharges
  let freeShippingInr = 0;
  if (appliedBadgeOffer && appliedBadgeOffer.offerType === 'free_shipping') {
    freeShippingInr = roundMoney2(Math.max(0, deliveryCharges));
    appliedBadgeOffer.freeShippingInr = freeShippingInr;
  }
  const effectiveDeliveryCharges = roundMoney2(Math.max(0, deliveryCharges - freeShippingInr));

  // Loyalty / Credit points redemption (strict single-benefit: blocked when coupon/referral/badge offer applied)
  let loyaltyPointsRedeemed = 0;
  let loyaltyDiscount = 0;
  let loyaltyRedeemQuote = null;
  let creditPointsRedeemed = 0;
  let creditDiscount = 0;
  let creditRedeemQuote = null;
  const hasOtherPromoApplied = Boolean(appliedCouponCode || appliedReferral || appliedBadgeOffer);

  if (userId && storefront !== 'dropship') {
    const [loyaltySettings, userDoc] = await Promise.all([
      loyaltyPointsService.getSettings(storefront, { session }),
      (session
        ? User.findById(userId).select('loyalty creditPoints').session(session)
        : User.findById(userId).select('loyalty creditPoints')
      ).lean()
    ]);

    const balancePoints = Math.max(0, Math.floor(Number(userDoc?.loyalty?.pointsBalance || 0)));
    // Enforce strict single-benefit exclusivity regardless of legacy stackWithCoupon value
    const effectiveLoyaltySettings = hasOtherPromoApplied
      ? { ...loyaltySettings, stackWithCoupon: false }
      : loyaltySettings;

    loyaltyRedeemQuote = loyaltyPointsService.computeRedeemQuote({
      settings: effectiveLoyaltySettings,
      balancePoints,
      itemsSubtotal: evaluated.subtotal,
      deliveryCharges: effectiveDeliveryCharges,
      tax,
      couponOrReferralDiscount: hasOtherPromoApplied ? Math.max(discount, 1) : 0,
      pointsRequested: reqLoyaltyPoints > 0 ? reqLoyaltyPoints : null
    });

    if (reqLoyaltyPoints > 0) {
      if (!loyaltyRedeemQuote.eligible || loyaltyRedeemQuote.pointsApplied <= 0) {
        const err = new Error(
          `Loyalty points cannot be redeemed on this order (${loyaltyRedeemQuote.reason || 'not_eligible'})`
        );
        err.statusCode = 400;
        err.code = 'LOYALTY_REDEEM_NOT_ELIGIBLE';
        err.details = { reason: loyaltyRedeemQuote.reason, loyaltyRedeemQuote };
        throw err;
      }
      loyaltyPointsRedeemed = loyaltyRedeemQuote.pointsApplied;
      loyaltyDiscount = loyaltyRedeemQuote.loyaltyDiscount;
    }

    const creditBalance = Math.max(0, Math.floor(Number(userDoc?.creditPoints?.balance || 0)));
    creditRedeemQuote = creditPointsService.computeRedeemQuote({
      balancePoints: creditBalance,
      itemsSubtotal: evaluated.subtotal,
      deliveryCharges: effectiveDeliveryCharges,
      tax,
      otherDiscount: hasOtherPromoApplied || loyaltyPointsRedeemed > 0 ? Math.max(discount + loyaltyDiscount, 1) : 0,
      pointsRequested: reqCreditPoints > 0 ? reqCreditPoints : null
    });

    if (reqCreditPoints > 0) {
      if (!creditRedeemQuote.eligible || creditRedeemQuote.pointsApplied <= 0) {
        const err = new Error(
          `Credit points cannot be redeemed on this order (${creditRedeemQuote.reason || 'not_eligible'})`
        );
        err.statusCode = 400;
        err.code = 'CREDIT_REDEEM_NOT_ELIGIBLE';
        err.details = { reason: creditRedeemQuote.reason, creditRedeemQuote };
        throw err;
      }
      creditPointsRedeemed = creditRedeemQuote.pointsApplied;
      creditDiscount = creditRedeemQuote.creditDiscount;
    }
  } else if (reqLoyaltyPoints > 0 || reqCreditPoints > 0) {
    const err = new Error('Login required to redeem points');
    err.statusCode = 401;
    err.code = 'LOGIN_REQUIRED';
    throw err;
  }

  const totalAmount = Math.max(
    0,
    roundMoney2(
      evaluated.subtotal + effectiveDeliveryCharges + tax - discount - loyaltyDiscount - creditDiscount
    )
  );

  return {
    ...evaluated,
    lines: evaluated.lines,
    discount,
    appliedCouponCode,
    appliedReferral,
    appliedBadgeOffer,
    loyaltyPointsRedeemed,
    loyaltyDiscount,
    loyaltyRedeemQuote,
    creditPointsRedeemed,
    creditDiscount,
    creditRedeemQuote,
    deliveryCharges: effectiveDeliveryCharges,
    deliveryMeta,
    tax,
    totalAmount
  };
}

/**
 * Recompute delivery using an existing snapshot weight/dims when pincode matches (TTL handled by caller).
 */
async function refreshDeliveryOnly(postalCode, weightKg, dims, codAmount = 0) {
  return checkDeliveryAvailabilityForActiveProvider(postalCode, {
    weightKg,
    lengthCm: dims.lengthCm,
    widthCm: dims.widthCm,
    heightCm: dims.heightCm,
    codAmount
  });
}

module.exports = {
  roundMoney2,
  findVariant,
  getStorefrontSpecificPrice,
  couponUserEligible,
  cartFingerprintFromItems,
  evaluateCartForCheckout,
  resolveCouponDiscount,
  computeCheckoutTotals,
  calculateTax,
  aggregateShipping,
  refreshDeliveryOnly
};
