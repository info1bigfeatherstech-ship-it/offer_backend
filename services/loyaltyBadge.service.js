const crypto = require('crypto');
const mongoose = require('mongoose');
const slugify = require('slugify');
const User = require('../models/User');
const Order = require('../models/Order');
const LoyaltyBadgeSettings = require('../models/LoyaltyBadgeSettings');
const LoyaltyBadge = require('../models/LoyaltyBadge');
const LoyaltyBadgeOffer = require('../models/LoyaltyBadgeOffer');
const LoyaltyBadgeOfferClaim = require('../models/LoyaltyBadgeOfferClaim');
const loyaltyPointsService = require('./loyaltyPoints.service');
const logger = require('../utils/logger');

const round2 = loyaltyPointsService.round2;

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

function makeSlug(name, fallback = 'badge') {
  const s = slugify(String(name || ''), { lower: true, strict: true, trim: true });
  return s || fallback;
}

// ==================== SETTINGS ====================

async function getSettings(storefront = 'ecomm', { session = null } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  let q = LoyaltyBadgeSettings.findOne({ storefront: sf });
  if (session) q = q.session(session);
  let doc = await q.lean();
  if (doc) return doc;

  try {
    const created = await LoyaltyBadgeSettings.create(
      [{ storefront: sf }],
      session ? { session } : undefined
    );
    return created[0].toObject();
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      let retryQ = LoyaltyBadgeSettings.findOne({ storefront: sf });
      if (session) retryQ = retryQ.session(session);
      const existing = await retryQ.lean();
      if (existing) return existing;
    }
    throw err;
  }
}

function formatPublicSettings(settings) {
  if (!settings) return null;
  return {
    storefront: settings.storefront || 'ecomm',
    enabled: Boolean(settings.enabled),
    qualificationMode: settings.qualificationMode || 'spend_only',
    evaluationWindowDays: Math.max(0, Math.floor(Number(settings.evaluationWindowDays || 0)))
  };
}

async function getPublicSettings(storefront = 'ecomm') {
  const s = await getSettings(storefront);
  return formatPublicSettings(s);
}

async function updateSettings(storefront = 'ecomm', patch = {}, adminUserId = null) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  await getSettings(sf);

  const $set = {};
  if (patch.enabled !== undefined) $set.enabled = Boolean(patch.enabled);

  if (patch.qualificationMode !== undefined) {
    if (!LoyaltyBadgeSettings.QUALIFICATION_MODES.includes(patch.qualificationMode)) {
      throw createServiceError(
        400,
        'INVALID_QUALIFICATION_MODE',
        `qualificationMode must be one of: ${LoyaltyBadgeSettings.QUALIFICATION_MODES.join(', ')}`
      );
    }
    $set.qualificationMode = patch.qualificationMode;
  }

  if (patch.evaluationWindowDays !== undefined) {
    const v = Math.floor(Number(patch.evaluationWindowDays));
    if (!Number.isFinite(v) || v < 0) {
      throw createServiceError(400, 'INVALID_WINDOW_DAYS', 'evaluationWindowDays must be >= 0');
    }
    $set.evaluationWindowDays = v;
  }

  if (adminUserId) $set.updatedBy = adminUserId;

  return LoyaltyBadgeSettings.findOneAndUpdate(
    { storefront: sf },
    { $set },
    { new: true, upsert: true, runValidators: true }
  ).lean();
}

// ==================== BADGE TIER CRUD ====================

async function listTiers(storefront = 'ecomm', { activeOnly = false } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const filter = { storefront: sf };
  if (activeOnly) filter.isActive = true;
  return LoyaltyBadge.find(filter)
    .sort({ rank: 1, minSpendInr: 1, minOrdersCount: 1, createdAt: 1 })
    .lean();
}

async function createTier(payload = {}, adminUserId = null) {
  const sf = loyaltyPointsService.normalizeStorefront(payload.storefront || 'ecomm');
  const name = String(payload.name || '').trim();
  if (!name) {
    throw createServiceError(400, 'BADGE_NAME_REQUIRED', 'Badge name is required');
  }
  const slug = payload.slug ? makeSlug(payload.slug) : makeSlug(name);

  const rank = Math.max(1, Math.floor(Number(payload.rank ?? 1)));
  const minSpendInr = round2(Math.max(0, Number(payload.minSpendInr ?? 0)));
  const minOrdersCount = Math.max(0, Math.floor(Number(payload.minOrdersCount ?? 0)));

  if (!Number.isFinite(rank) || !Number.isFinite(minSpendInr) || !Number.isFinite(minOrdersCount)) {
    throw createServiceError(400, 'INVALID_BADGE_THRESHOLDS', 'Invalid rank, minSpendInr, or minOrdersCount');
  }

  try {
    const created = await LoyaltyBadge.create({
      storefront: sf,
      name,
      slug,
      rank,
      minSpendInr,
      minOrdersCount,
      badgeColor: String(payload.badgeColor || '#64748b').trim().slice(0, 32),
      iconUrl: String(payload.iconUrl || '').trim().slice(0, 500),
      description: String(payload.description || '').trim().slice(0, 500),
      perksSummary: Array.isArray(payload.perksSummary)
        ? payload.perksSummary.map((p) => String(p || '').trim()).filter(Boolean)
        : [],
      isActive: payload.isActive !== undefined ? Boolean(payload.isActive) : true,
      createdBy: adminUserId || null,
      updatedBy: adminUserId || null
    });
    return created.toObject();
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw createServiceError(409, 'BADGE_SLUG_EXISTS', `A badge with slug "${slug}" already exists on this storefront`);
    }
    throw err;
  }
}

async function updateTier(id, payload = {}, adminUserId = null) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_BADGE_ID', 'Invalid badge id');
  }
  const $set = {};
  if (payload.name !== undefined) {
    const n = String(payload.name || '').trim();
    if (!n) throw createServiceError(400, 'BADGE_NAME_REQUIRED', 'Badge name cannot be empty');
    $set.name = n;
  }
  if (payload.slug !== undefined) {
    const s = makeSlug(payload.slug);
    if (!s) throw createServiceError(400, 'INVALID_BADGE_SLUG', 'Invalid badge slug');
    $set.slug = s;
  }
  if (payload.rank !== undefined) {
    const v = Math.floor(Number(payload.rank));
    if (!Number.isFinite(v) || v < 1) throw createServiceError(400, 'INVALID_RANK', 'rank must be >= 1');
    $set.rank = v;
  }
  if (payload.minSpendInr !== undefined) {
    const v = Number(payload.minSpendInr);
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_MIN_SPEND', 'minSpendInr must be >= 0');
    $set.minSpendInr = round2(v);
  }
  if (payload.minOrdersCount !== undefined) {
    const v = Math.floor(Number(payload.minOrdersCount));
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_MIN_ORDERS', 'minOrdersCount must be >= 0');
    $set.minOrdersCount = v;
  }
  if (payload.badgeColor !== undefined) $set.badgeColor = String(payload.badgeColor || '#64748b').trim().slice(0, 32);
  if (payload.iconUrl !== undefined) $set.iconUrl = String(payload.iconUrl || '').trim().slice(0, 500);
  if (payload.description !== undefined) $set.description = String(payload.description || '').trim().slice(0, 500);
  if (payload.perksSummary !== undefined) {
    $set.perksSummary = Array.isArray(payload.perksSummary)
      ? payload.perksSummary.map((p) => String(p || '').trim()).filter(Boolean)
      : [];
  }
  if (payload.isActive !== undefined) $set.isActive = Boolean(payload.isActive);
  if (adminUserId) $set.updatedBy = adminUserId;

  try {
    const updated = await LoyaltyBadge.findByIdAndUpdate(
      id,
      { $set },
      { new: true, runValidators: true }
    ).lean();
    if (!updated) throw createServiceError(404, 'BADGE_NOT_FOUND', 'Loyalty badge not found');
    return updated;
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw createServiceError(409, 'BADGE_SLUG_EXISTS', 'A badge with this slug already exists on this storefront');
    }
    throw err;
  }
}

async function toggleTierStatus(id, adminUserId = null) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_BADGE_ID', 'Invalid badge id');
  }
  const badge = await LoyaltyBadge.findById(id);
  if (!badge) throw createServiceError(404, 'BADGE_NOT_FOUND', 'Loyalty badge not found');
  badge.isActive = !badge.isActive;
  if (adminUserId) badge.updatedBy = adminUserId;
  await badge.save();
  return badge.toObject();
}

async function deleteTier(id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_BADGE_ID', 'Invalid badge id');
  }
  const activeOfferRef = await LoyaltyBadgeOffer.exists({ eligibleBadgeIds: id, isActive: true });
  if (activeOfferRef) {
    throw createServiceError(
      409,
      'BADGE_IN_USE_BY_ACTIVE_OFFER',
      'Cannot delete a badge linked to an active offer. Deactivate the badge or update the offer first.'
    );
  }
  const deleted = await LoyaltyBadge.findByIdAndDelete(id).lean();
  if (!deleted) throw createServiceError(404, 'BADGE_NOT_FOUND', 'Loyalty badge not found');
  return deleted;
}

// ==================== OFFER CRUD ====================

function validateAndSanitizeOfferFields(payload = {}, { isUpdate = false } = {}) {
  const out = {};

  if (!isUpdate || payload.title !== undefined) {
    const t = String(payload.title || '').trim();
    if (!t) throw createServiceError(400, 'OFFER_TITLE_REQUIRED', 'Offer title is required');
    out.title = t.slice(0, 160);
  }
  if (payload.description !== undefined) out.description = String(payload.description || '').trim().slice(0, 1000);
  if (payload.bannerUrl !== undefined) out.bannerUrl = String(payload.bannerUrl || '').trim().slice(0, 500);

  if (!isUpdate || payload.eligibleBadgeIds !== undefined) {
    const rawIds = Array.isArray(payload.eligibleBadgeIds) ? payload.eligibleBadgeIds : [];
    const validIds = [...new Set(rawIds.map((x) => String(x || '').trim()).filter((x) => mongoose.Types.ObjectId.isValid(x)))];
    if (!validIds.length) {
      throw createServiceError(400, 'ELIGIBLE_BADGES_REQUIRED', 'At least one valid badge ID is required');
    }
    out.eligibleBadgeIds = validIds;
  }

  if (!isUpdate || payload.offerType !== undefined) {
    if (!LoyaltyBadgeOffer.OFFER_TYPES.includes(payload.offerType)) {
      throw createServiceError(
        400,
        'INVALID_OFFER_TYPE',
        `offerType must be one of: ${LoyaltyBadgeOffer.OFFER_TYPES.join(', ')}`
      );
    }
    out.offerType = payload.offerType;
  }

  if (!isUpdate || payload.claimMode !== undefined) {
    const cm = payload.claimMode || 'order_checkout';
    if (!LoyaltyBadgeOffer.CLAIM_MODES.includes(cm)) {
      throw createServiceError(
        400,
        'INVALID_CLAIM_MODE',
        `claimMode must be one of: ${LoyaltyBadgeOffer.CLAIM_MODES.join(', ')}`
      );
    }
    out.claimMode = cm;
  }

  if (payload.discountValue !== undefined) {
    const v = Number(payload.discountValue);
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_DISCOUNT_VALUE', 'discountValue must be >= 0');
    if (out.offerType === 'percentage_discount' && v > 100) {
      throw createServiceError(400, 'INVALID_DISCOUNT_VALUE', 'Percentage discount cannot exceed 100');
    }
    out.discountValue = round2(v);
  }

  if (payload.maxDiscountAmount !== undefined) {
    if (payload.maxDiscountAmount === null || payload.maxDiscountAmount === '' || Number(payload.maxDiscountAmount) === 0) {
      out.maxDiscountAmount = null;
    } else {
      const v = Number(payload.maxDiscountAmount);
      if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_MAX_DISCOUNT', 'maxDiscountAmount must be >= 0');
      out.maxDiscountAmount = round2(v);
    }
  }

  if (payload.minOrderValue !== undefined) {
    const v = Number(payload.minOrderValue);
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_MIN_ORDER_VALUE', 'minOrderValue must be >= 0');
    out.minOrderValue = round2(v);
  }

  if (payload.giftProductId !== undefined) {
    if (payload.giftProductId && !mongoose.Types.ObjectId.isValid(String(payload.giftProductId))) {
      throw createServiceError(400, 'INVALID_GIFT_PRODUCT_ID', 'Invalid giftProductId');
    }
    out.giftProductId = payload.giftProductId || null;
  }
  if (payload.giftVariantId !== undefined) {
    if (payload.giftVariantId && !mongoose.Types.ObjectId.isValid(String(payload.giftVariantId))) {
      throw createServiceError(400, 'INVALID_GIFT_VARIANT_ID', 'Invalid giftVariantId');
    }
    out.giftVariantId = payload.giftVariantId || null;
  }
  if (payload.giftTitle !== undefined) out.giftTitle = String(payload.giftTitle || '').trim().slice(0, 200);
  if (payload.giftDescription !== undefined) out.giftDescription = String(payload.giftDescription || '').trim().slice(0, 500);
  if (payload.giftImageUrl !== undefined) out.giftImageUrl = String(payload.giftImageUrl || '').trim().slice(0, 500);

  if (payload.bonusPoints !== undefined) {
    const v = Math.floor(Number(payload.bonusPoints));
    if (!Number.isFinite(v) || v < 0) throw createServiceError(400, 'INVALID_BONUS_POINTS', 'bonusPoints must be >= 0');
    out.bonusPoints = v;
  }

  if (!isUpdate || payload.startsAt !== undefined) {
    const d = new Date(payload.startsAt);
    if (!payload.startsAt || Number.isNaN(d.getTime())) {
      throw createServiceError(400, 'INVALID_STARTS_AT', 'Valid startsAt date is required');
    }
    out.startsAt = d;
  }
  if (!isUpdate || payload.endsAt !== undefined) {
    const d = new Date(payload.endsAt);
    if (!payload.endsAt || Number.isNaN(d.getTime())) {
      throw createServiceError(400, 'INVALID_ENDS_AT', 'Valid endsAt date is required');
    }
    out.endsAt = d;
  }
  if (out.startsAt && out.endsAt && out.endsAt <= out.startsAt) {
    throw createServiceError(400, 'INVALID_VALIDITY_RANGE', 'endsAt must be after startsAt');
  }

  if (payload.isActive !== undefined) out.isActive = Boolean(payload.isActive);

  if (payload.maxClaimsPerUser !== undefined) {
    const v = Math.floor(Number(payload.maxClaimsPerUser));
    if (!Number.isFinite(v) || v < 1) {
      throw createServiceError(400, 'INVALID_MAX_CLAIMS_PER_USER', 'maxClaimsPerUser must be >= 1');
    }
    out.maxClaimsPerUser = v;
  }

  if (payload.totalClaimLimit !== undefined) {
    if (payload.totalClaimLimit === null || payload.totalClaimLimit === '' || Number(payload.totalClaimLimit) === 0) {
      out.totalClaimLimit = null;
    } else {
      const v = Math.floor(Number(payload.totalClaimLimit));
      if (!Number.isFinite(v) || v < 1) {
        throw createServiceError(400, 'INVALID_TOTAL_CLAIM_LIMIT', 'totalClaimLimit must be null or >= 1');
      }
      out.totalClaimLimit = v;
    }
  }

  return out;
}

async function listOffers(storefront = 'ecomm', { badgeId = null, status = null } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const filter = { storefront: sf };
  if (badgeId && mongoose.Types.ObjectId.isValid(String(badgeId))) {
    filter.eligibleBadgeIds = badgeId;
  }
  const now = new Date();
  if (status === 'active') {
    filter.isActive = true;
    filter.startsAt = { $lte: now };
    filter.endsAt = { $gte: now };
  } else if (status === 'upcoming') {
    filter.isActive = true;
    filter.startsAt = { $gt: now };
  } else if (status === 'expired') {
    filter.endsAt = { $lt: now };
  } else if (status === 'inactive') {
    filter.isActive = false;
  }

  return LoyaltyBadgeOffer.find(filter)
    .populate('eligibleBadgeIds', 'name slug rank badgeColor minSpendInr minOrdersCount isActive')
    .sort({ createdAt: -1 })
    .lean();
}

async function createOffer(payload = {}, adminUserId = null) {
  const sf = loyaltyPointsService.normalizeStorefront(payload.storefront || 'ecomm');
  const fields = validateAndSanitizeOfferFields(payload, { isUpdate: false });

  const existingBadgesCount = await LoyaltyBadge.countDocuments({
    _id: { $in: fields.eligibleBadgeIds },
    storefront: sf
  });
  if (existingBadgesCount !== fields.eligibleBadgeIds.length) {
    throw createServiceError(400, 'INVALID_BADGE_REFERENCES', 'One or more selected badges do not exist on this storefront');
  }

  const created = await LoyaltyBadgeOffer.create({
    storefront: sf,
    ...fields,
    createdBy: adminUserId || null,
    updatedBy: adminUserId || null
  });
  return LoyaltyBadgeOffer.findById(created._id)
    .populate('eligibleBadgeIds', 'name slug rank badgeColor minSpendInr minOrdersCount isActive')
    .lean();
}

async function updateOffer(id, payload = {}, adminUserId = null) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_OFFER_ID', 'Invalid offer id');
  }
  const existing = await LoyaltyBadgeOffer.findById(id).lean();
  if (!existing) throw createServiceError(404, 'OFFER_NOT_FOUND', 'Badge offer not found');

  const fields = validateAndSanitizeOfferFields(payload, { isUpdate: true });

  const effStartsAt = fields.startsAt || existing.startsAt;
  const effEndsAt = fields.endsAt || existing.endsAt;
  if (effEndsAt <= effStartsAt) {
    throw createServiceError(400, 'INVALID_VALIDITY_RANGE', 'endsAt must be after startsAt');
  }

  if (fields.eligibleBadgeIds) {
    const count = await LoyaltyBadge.countDocuments({
      _id: { $in: fields.eligibleBadgeIds },
      storefront: existing.storefront
    });
    if (count !== fields.eligibleBadgeIds.length) {
      throw createServiceError(400, 'INVALID_BADGE_REFERENCES', 'One or more selected badges do not exist on this storefront');
    }
  }

  if (adminUserId) fields.updatedBy = adminUserId;

  return LoyaltyBadgeOffer.findByIdAndUpdate(
    id,
    { $set: fields },
    { new: true, runValidators: true }
  )
    .populate('eligibleBadgeIds', 'name slug rank badgeColor minSpendInr minOrdersCount isActive')
    .lean();
}

async function toggleOfferStatus(id, adminUserId = null) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_OFFER_ID', 'Invalid offer id');
  }
  const offer = await LoyaltyBadgeOffer.findById(id);
  if (!offer) throw createServiceError(404, 'OFFER_NOT_FOUND', 'Badge offer not found');
  offer.isActive = !offer.isActive;
  if (adminUserId) offer.updatedBy = adminUserId;
  await offer.save();
  return offer.toObject();
}

async function deleteOffer(id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    throw createServiceError(400, 'INVALID_OFFER_ID', 'Invalid offer id');
  }
  const hasClaims = await LoyaltyBadgeOfferClaim.exists({ offerId: id });
  if (hasClaims) {
    throw createServiceError(
      409,
      'OFFER_HAS_CLAIMS',
      'Cannot delete an offer that already has customer claims. Deactivate it instead to preserve audit history.'
    );
  }
  const deleted = await LoyaltyBadgeOffer.findByIdAndDelete(id).lean();
  if (!deleted) throw createServiceError(404, 'OFFER_NOT_FOUND', 'Badge offer not found');
  return deleted;
}

// ==================== DYNAMIC BADGE EVALUATION ====================

function matchesBadgeThresholds(badge, { spendInr, ordersCount }, qualificationMode) {
  const minSpend = Number(badge.minSpendInr || 0);
  const minOrders = Number(badge.minOrdersCount || 0);

  // Production guard: a tier with no positive threshold must never auto-qualify everyone.
  // (Previously minSpend=0 / empty OR-mode fell through to `true` → every user looked like a member.)
  if (!(minSpend > 0 || minOrders > 0)) {
    return false;
  }

  switch (qualificationMode) {
    case 'orders_only':
      return ordersCount >= minOrders;
    case 'spend_and_orders':
      return spendInr >= minSpend && ordersCount >= minOrders;
    case 'spend_or_orders':
      if (minSpend > 0 && minOrders > 0) {
        return spendInr >= minSpend || ordersCount >= minOrders;
      }
      if (minSpend > 0) return spendInr >= minSpend;
      if (minOrders > 0) return ordersCount >= minOrders;
      return false;
    case 'spend_only':
    default:
      return minSpend > 0 && spendInr >= minSpend;
  }
}

/**
 * Pure helper to determine current badge + next badge + progress from sorted active tiers.
 */
function resolveBadgeProgress(tiersAsc, metrics, qualificationMode = 'spend_only') {
  const spendInr = round2(Math.max(0, Number(metrics?.spendInr || 0)));
  const ordersCount = Math.max(0, Math.floor(Number(metrics?.ordersCount || 0)));

  // Highest matching tier wins (sorted ascending by rank, minSpendInr, minOrdersCount)
  let currentBadge = null;
  let currentIdx = -1;
  for (let i = 0; i < tiersAsc.length; i += 1) {
    if (matchesBadgeThresholds(tiersAsc[i], { spendInr, ordersCount }, qualificationMode)) {
      currentBadge = tiersAsc[i];
      currentIdx = i;
    }
  }

  const nextBadge = currentIdx + 1 < tiersAsc.length ? tiersAsc[currentIdx + 1] : null;
  let progress = null;
  if (nextBadge) {
    const spendRemainingInr = round2(Math.max(0, Number(nextBadge.minSpendInr || 0) - spendInr));
    const ordersRemaining = Math.max(0, Math.floor(Number(nextBadge.minOrdersCount || 0) - ordersCount));

    const spendPct =
      Number(nextBadge.minSpendInr || 0) > 0
        ? Math.min(100, round2((spendInr / Number(nextBadge.minSpendInr)) * 100))
        : 100;
    const ordersPct =
      Number(nextBadge.minOrdersCount || 0) > 0
        ? Math.min(100, round2((ordersCount / Number(nextBadge.minOrdersCount)) * 100))
        : 100;

    let progressPercent = spendPct;
    if (qualificationMode === 'orders_only') progressPercent = ordersPct;
    else if (qualificationMode === 'spend_and_orders') progressPercent = Math.min(spendPct, ordersPct);
    else if (qualificationMode === 'spend_or_orders') progressPercent = Math.max(spendPct, ordersPct);

    progress = {
      nextBadgeId: nextBadge._id,
      nextBadgeName: nextBadge.name,
      nextBadgeSlug: nextBadge.slug,
      nextBadgeRank: nextBadge.rank,
      nextBadgeMinSpendInr: round2(Number(nextBadge.minSpendInr || 0)),
      nextBadgeMinOrdersCount: Math.floor(Number(nextBadge.minOrdersCount || 0)),
      spendRemainingInr,
      ordersRemaining,
      progressPercent
    };
  }

  return { currentBadge, nextBadge, progress };
}

/**
 * Computes qualifying spend & order count directly from valid paid/delivered orders.
 */
async function computeUserQualifyingMetrics(userId, storefront = 'ecomm', settings = null, { session = null } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const effectiveSettings = settings || (await getSettings(sf, { session }));
  const oid = new mongoose.Types.ObjectId(String(userId));

  const match = {
    userId: oid,
    storefront: sf,
    orderStatus: { $nin: ['cancelled', 'payment_failed', 'rto'] },
    paymentStatus: { $nin: ['failed', 'refunded'] },
    $or: [
      { orderStatus: 'delivered' },
      { paymentStatus: { $in: ['paid', 'partially_paid'] } }
    ]
  };

  const windowDays = Math.max(0, Math.floor(Number(effectiveSettings?.evaluationWindowDays || 0)));
  if (windowDays > 0) {
    match.createdAt = { $gte: new Date(Date.now() - windowDays * 86400000) };
  }

  const agg = Order.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$userId',
        spendInr: { $sum: { $ifNull: ['$totalAmount', 0] } },
        ordersCount: { $sum: 1 }
      }
    }
  ]);
  if (session) agg.session(session);
  const rows = await agg;
  const row = rows[0] || { spendInr: 0, ordersCount: 0 };

  return {
    spendInr: round2(Math.max(0, Number(row.spendInr || 0))),
    ordersCount: Math.max(0, Math.floor(Number(row.ordersCount || 0)))
  };
}

/**
 * Live-evaluates a user's badge based on current admin settings & thresholds,
 * and caches the result on `User.loyalty`.
 */
async function evaluateUserBadge(userId, storefront = 'ecomm', { session = null, persist = true } = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(400, 'INVALID_USER_ID', 'Valid userId is required');
  }
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const [settings, tiers] = await Promise.all([
    getSettings(sf, { session }),
    LoyaltyBadge.find({ storefront: sf, isActive: true })
      .sort({ rank: 1, minSpendInr: 1, minOrdersCount: 1, createdAt: 1 })
      .session(session || null)
      .lean()
  ]);

  const metrics = await computeUserQualifyingMetrics(userId, sf, settings, { session });
  const { currentBadge, nextBadge, progress } = settings.enabled
    ? resolveBadgeProgress(tiers, metrics, settings.qualificationMode)
    : { currentBadge: null, nextBadge: null, progress: null };

  if (persist) {
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          'loyalty.qualifyingSpendInr': metrics.spendInr,
          'loyalty.qualifyingOrdersCount': metrics.ordersCount,
          'loyalty.currentBadgeId': currentBadge ? currentBadge._id : null,
          'loyalty.badgeEvaluatedAt': new Date()
        }
      },
      session ? { session } : undefined
    );
  }

  return {
    settings: formatPublicSettings(settings),
    metrics,
    currentBadge,
    nextBadge,
    progress,
    tiers
  };
}

// ==================== OFFER VALIDATION & CLAIMS ====================

async function loadActiveClaimCountForUser(offerId, userId, { session = null } = {}) {
  let q = LoyaltyBadgeOfferClaim.countDocuments({
    offerId,
    userId,
    status: { $in: ['claimed', 'reserved', 'fulfilled'] }
  });
  if (session) q = q.session(session);
  return q;
}

function buildGiftSnapshot(offer) {
  if (offer.offerType !== 'free_gift') return null;
  return {
    giftProductId: offer.giftProductId || null,
    giftVariantId: offer.giftVariantId || null,
    giftTitle: offer.giftTitle || offer.title || 'Free Gift',
    giftDescription: offer.giftDescription || '',
    giftImageUrl: offer.giftImageUrl || ''
  };
}

/**
 * Validates and quotes a badge offer for checkout (`claimMode === 'order_checkout'`).
 */
async function quoteBadgeOfferForCheckout({
  offerId,
  userId,
  storefront = 'ecomm',
  subtotal = 0,
  deliveryCharges = 0,
  session = null
}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(401, 'LOGIN_REQUIRED', 'Please log in to apply a badge offer');
  }
  if (!offerId || !mongoose.Types.ObjectId.isValid(String(offerId))) {
    throw createServiceError(400, 'INVALID_BADGE_OFFER_ID', 'Invalid badgeOfferId');
  }

  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const evalRes = await evaluateUserBadge(userId, sf, { session, persist: true });

  if (!evalRes.settings?.enabled) {
    throw createServiceError(400, 'BADGE_PROGRAM_DISABLED', 'Loyalty badge program is currently disabled');
  }
  if (!evalRes.currentBadge) {
    throw createServiceError(403, 'BADGE_NOT_UNLOCKED', 'You have not unlocked a loyalty badge yet');
  }

  let offerQ = LoyaltyBadgeOffer.findOne({ _id: offerId, storefront: sf });
  if (session) offerQ = offerQ.session(session);
  const offer = await offerQ.lean();

  if (!offer) {
    throw createServiceError(404, 'BADGE_OFFER_NOT_FOUND', 'Badge offer not found');
  }
  if (!offer.isActive) {
    throw createServiceError(400, 'BADGE_OFFER_INACTIVE', 'This badge offer is no longer active');
  }
  if (offer.claimMode !== 'order_checkout') {
    throw createServiceError(
      400,
      'BADGE_OFFER_NOT_FOR_CHECKOUT',
      'This badge offer is a standalone claimable perk and cannot be applied at checkout'
    );
  }

  const now = new Date();
  if (now < new Date(offer.startsAt)) {
    throw createServiceError(400, 'BADGE_OFFER_NOT_STARTED', 'This badge offer has not started yet');
  }
  if (now > new Date(offer.endsAt)) {
    throw createServiceError(400, 'BADGE_OFFER_EXPIRED', 'This badge offer has expired');
  }

  const eligibleSet = new Set((offer.eligibleBadgeIds || []).map((id) => String(id)));
  if (!eligibleSet.has(String(evalRes.currentBadge._id))) {
    throw createServiceError(
      403,
      'BADGE_OFFER_TIER_MISMATCH',
      `This offer is not available for your current badge (${evalRes.currentBadge.name})`
    );
  }

  if (offer.totalClaimLimit != null && Number(offer.claimedCount || 0) >= Number(offer.totalClaimLimit)) {
    throw createServiceError(400, 'BADGE_OFFER_LIMIT_REACHED', 'This badge offer has reached its maximum claim limit');
  }

  const userClaims = await loadActiveClaimCountForUser(offer._id, userId, { session });
  if (userClaims >= Number(offer.maxClaimsPerUser || 1)) {
    throw createServiceError(
      400,
      'BADGE_OFFER_ALREADY_CLAIMED',
      'You have already reached the claim limit for this badge offer'
    );
  }

  const effectiveSubtotal = round2(Math.max(0, Number(subtotal) || 0));
  const minOrderValue = round2(Number(offer.minOrderValue || 0));
  if (effectiveSubtotal < minOrderValue) {
    throw createServiceError(
      400,
      'BADGE_OFFER_MIN_ORDER_NOT_MET',
      `Minimum order value of ₹${minOrderValue} required for this badge offer`,
      { minOrderValue, subtotal: effectiveSubtotal, shortfallInr: round2(minOrderValue - effectiveSubtotal) }
    );
  }

  let discountInr = 0;
  let freeShippingInr = 0;
  let bonusPoints = 0;
  const giftSnapshot = buildGiftSnapshot(offer);

  if (offer.offerType === 'percentage_discount') {
    discountInr = round2((effectiveSubtotal * Number(offer.discountValue || 0)) / 100);
    if (offer.maxDiscountAmount != null && Number(offer.maxDiscountAmount) > 0) {
      discountInr = Math.min(discountInr, round2(Number(offer.maxDiscountAmount)));
    }
    discountInr = round2(Math.min(discountInr, effectiveSubtotal));
  } else if (offer.offerType === 'fixed_discount') {
    discountInr = round2(Math.min(effectiveSubtotal, Number(offer.discountValue || 0)));
  } else if (offer.offerType === 'free_shipping') {
    freeShippingInr = round2(Math.max(0, Number(deliveryCharges) || 0));
  } else if (offer.offerType === 'bonus_points') {
    bonusPoints = Math.max(0, Math.floor(Number(offer.bonusPoints || 0)));
  }

  return {
    valid: true,
    offerId: offer._id,
    badgeId: evalRes.currentBadge._id,
    badgeName: evalRes.currentBadge.name,
    title: offer.title,
    offerType: offer.offerType,
    claimMode: offer.claimMode,
    discountInr,
    freeShippingInr,
    bonusPoints,
    giftSnapshot,
    minOrderValue,
    message:
      discountInr > 0
        ? `${offer.title} applied! You save ₹${discountInr}.`
        : offer.offerType === 'free_gift'
          ? `${offer.title} applied! Free gift included with your order.`
          : offer.offerType === 'free_shipping'
            ? `${offer.title} applied! Free shipping unlocked.`
            : `${offer.title} applied!`
  };
}

/**
 * Customer standalone claim (`POST /api/loyalty-badges/offers/:offerId/claim`).
 * Atomic & race-safe against `totalClaimLimit` and `maxClaimsPerUser`.
 */
async function claimStandaloneOffer({ offerId, userId, storefront = 'ecomm' }) {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    throw createServiceError(401, 'LOGIN_REQUIRED', 'Please log in to claim this offer');
  }
  if (!offerId || !mongoose.Types.ObjectId.isValid(String(offerId))) {
    throw createServiceError(400, 'INVALID_BADGE_OFFER_ID', 'Invalid offerId');
  }

  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const evalRes = await evaluateUserBadge(userId, sf, { persist: true });

  if (!evalRes.settings?.enabled) {
    throw createServiceError(400, 'BADGE_PROGRAM_DISABLED', 'Loyalty badge program is currently disabled');
  }
  if (!evalRes.currentBadge) {
    throw createServiceError(403, 'BADGE_NOT_UNLOCKED', 'You have not unlocked a loyalty badge yet');
  }

  const offer = await LoyaltyBadgeOffer.findOne({ _id: offerId, storefront: sf }).lean();
  if (!offer) throw createServiceError(404, 'BADGE_OFFER_NOT_FOUND', 'Badge offer not found');
  if (!offer.isActive) throw createServiceError(400, 'BADGE_OFFER_INACTIVE', 'This offer is no longer active');
  if (offer.claimMode !== 'standalone_claim') {
    throw createServiceError(
      400,
      'USE_AT_CHECKOUT',
      'This offer is applied at checkout rather than standalone claim'
    );
  }

  const now = new Date();
  if (now < new Date(offer.startsAt)) {
    throw createServiceError(400, 'BADGE_OFFER_NOT_STARTED', 'This offer has not started yet');
  }
  if (now > new Date(offer.endsAt)) {
    throw createServiceError(400, 'BADGE_OFFER_EXPIRED', 'This offer has expired');
  }

  const eligibleSet = new Set((offer.eligibleBadgeIds || []).map((id) => String(id)));
  if (!eligibleSet.has(String(evalRes.currentBadge._id))) {
    throw createServiceError(
      403,
      'BADGE_OFFER_TIER_MISMATCH',
      `This offer is not available for your current badge (${evalRes.currentBadge.name})`
    );
  }

  const maxPerUser = Math.max(1, Math.floor(Number(offer.maxClaimsPerUser || 1)));
  const currentUserClaims = await loadActiveClaimCountForUser(offer._id, userId);
  if (currentUserClaims >= maxPerUser) {
    throw createServiceError(
      400,
      'BADGE_OFFER_ALREADY_CLAIMED',
      'You have already claimed this offer'
    );
  }

  // Atomic global claim slot reservation
  const slotFilter = { _id: offer._id, isActive: true };
  if (offer.totalClaimLimit != null && Number(offer.totalClaimLimit) > 0) {
    slotFilter.claimedCount = { $lt: Number(offer.totalClaimLimit) };
  }
  const slotRes = await LoyaltyBadgeOffer.updateOne(slotFilter, { $inc: { claimedCount: 1 } });
  if (slotRes.modifiedCount !== 1) {
    throw createServiceError(409, 'BADGE_OFFER_LIMIT_REACHED', 'This badge offer has reached its maximum claim limit');
  }

  const slotIndex = currentUserClaims + 1;
  const idempotencyKey = `standalone:${String(offer._id)}:${slotIndex}`;
  const bonusPoints = offer.offerType === 'bonus_points' ? Math.max(0, Math.floor(Number(offer.bonusPoints || 0))) : 0;

  let claimDoc;
  try {
    claimDoc = await LoyaltyBadgeOfferClaim.create({
      storefront: sf,
      offerId: offer._id,
      offerTitle: offer.title,
      badgeId: evalRes.currentBadge._id,
      badgeName: evalRes.currentBadge.name,
      userId,
      claimMode: 'standalone_claim',
      offerType: offer.offerType,
      status: offer.offerType === 'bonus_points' ? 'fulfilled' : 'claimed',
      bonusPoints,
      giftSnapshot: buildGiftSnapshot(offer) || undefined,
      idempotencyKey,
      fulfilledAt: offer.offerType === 'bonus_points' ? new Date() : null
    });
  } catch (err) {
    // Compensate global slot on failure / duplicate race
    await LoyaltyBadgeOffer.updateOne(
      { _id: offer._id, claimedCount: { $gt: 0 } },
      { $inc: { claimedCount: -1 } }
    ).catch(() => {});
    if (isDuplicateKeyError(err)) {
      throw createServiceError(409, 'BADGE_OFFER_ALREADY_CLAIMED', 'You have already claimed this offer');
    }
    throw err;
  }

  // Instant credit for standalone bonus_points offer
  if (offer.offerType === 'bonus_points' && bonusPoints > 0) {
    try {
      const loyaltySettings = await loyaltyPointsService.getSettings(sf);
      const expiryDays = Math.max(0, Math.floor(Number(loyaltySettings.expiryDays || 0)));
      const expiresAt = expiryDays > 0 ? new Date(Date.now() + expiryDays * 86400000) : null;
      const ledgerRes = await loyaltyPointsService.applyLedgerDelta({
        userId,
        storefront: sf,
        type: 'earn',
        points: bonusPoints,
        idempotencyKey: `badge_standalone_bonus:${String(claimDoc._id)}`,
        rupeeValue: round2(bonusPoints * Number(loyaltySettings.redeemRupeePerPoint || 0)),
        expiresAt,
        meta: { offerId: String(offer._id), badgeId: String(evalRes.currentBadge._id) },
        note: `Badge offer bonus (+${bonusPoints} pts): ${offer.title}`
      });
      claimDoc.bonusPointsCredited = true;
      claimDoc.bonusPointsLedgerId = ledgerRes.ledger?._id || null;
      await claimDoc.save();
    } catch (ptsErr) {
      logger.error('[loyaltyBadge] Failed to credit standalone bonus_points', {
        claimId: String(claimDoc._id),
        message: ptsErr?.message
      });
    }
  }

  return claimDoc.toObject();
}

// ==================== ORDER LIFECYCLE OPERATIONS ====================

async function reserveClaimForOrder(order, appliedBadgeOffer, { session = null } = {}) {
  if (!order || !appliedBadgeOffer || !appliedBadgeOffer.offerId) {
    return { skipped: true, reason: 'no_badge_offer_applied' };
  }
  const sf = loyaltyPointsService.normalizeStorefront(order.storefront || 'ecomm');
  const idempotencyKey = `badge_order:${order.orderId}`;

  let existingQ = LoyaltyBadgeOfferClaim.findOne({ orderId: order.orderId });
  if (session) existingQ = existingQ.session(session);
  const existing = await existingQ.lean();
  if (existing) {
    return { skipped: true, duplicate: true, claim: existing };
  }

  let offerQ = LoyaltyBadgeOffer.findById(appliedBadgeOffer.offerId);
  if (session) offerQ = offerQ.session(session);
  const offer = await offerQ.lean();
  if (!offer || !offer.isActive) {
    throw createServiceError(400, 'BADGE_OFFER_INACTIVE', 'Selected badge offer is no longer active');
  }

  const userClaims = await loadActiveClaimCountForUser(offer._id, order.userId, { session });
  if (userClaims >= Number(offer.maxClaimsPerUser || 1)) {
    throw createServiceError(409, 'BADGE_OFFER_ALREADY_CLAIMED', 'You have already reached the claim limit for this badge offer');
  }

  const slotFilter = { _id: offer._id, isActive: true };
  if (offer.totalClaimLimit != null && Number(offer.totalClaimLimit) > 0) {
    slotFilter.claimedCount = { $lt: Number(offer.totalClaimLimit) };
  }
  let slotQ = LoyaltyBadgeOffer.updateOne(slotFilter, { $inc: { claimedCount: 1 } });
  if (session) slotQ = slotQ.session(session);
  const slotRes = await slotQ;
  if (slotRes.modifiedCount !== 1) {
    throw createServiceError(409, 'BADGE_OFFER_LIMIT_REACHED', 'This badge offer has reached its maximum claim limit');
  }

  const created = await LoyaltyBadgeOfferClaim.create(
    [
      {
        storefront: sf,
        offerId: offer._id,
        offerTitle: appliedBadgeOffer.title || offer.title,
        badgeId: appliedBadgeOffer.badgeId,
        badgeName: appliedBadgeOffer.badgeName || '',
        userId: order.userId,
        orderId: order.orderId,
        orderMongoId: order._id,
        claimMode: 'order_checkout',
        offerType: appliedBadgeOffer.offerType || offer.offerType,
        status: 'reserved',
        discountInr: round2(Number(appliedBadgeOffer.discountInr || 0)),
        freeShippingInr: round2(Number(appliedBadgeOffer.freeShippingInr || 0)),
        bonusPoints: Math.max(0, Math.floor(Number(appliedBadgeOffer.bonusPoints || 0))),
        giftSnapshot: appliedBadgeOffer.giftSnapshot || undefined,
        idempotencyKey
      }
    ],
    session ? { session } : undefined
  );

  const claimObj = created[0].toObject();
  if (order.appliedBadgeOffer) {
    order.appliedBadgeOffer.claimId = claimObj._id;
    if (typeof order.markModified === 'function') order.markModified('appliedBadgeOffer');
  }
  return { skipped: false, claim: claimObj };
}

async function fulfillClaimForOrder(order, { trigger = 'order_paid' } = {}) {
  if (!order || !order.orderId) return { skipped: true };

  const claim = await LoyaltyBadgeOfferClaim.findOne({ orderId: order.orderId });
  if (!claim) return { skipped: true, reason: 'no_claim_record' };
  if (claim.status === 'fulfilled') return { skipped: true, reason: 'already_fulfilled', claim };
  if (claim.status === 'voided' || claim.status === 'cancelled') {
    return { skipped: true, reason: `claim_${claim.status}`, claim };
  }

  const sf = loyaltyPointsService.normalizeStorefront(claim.storefront || order.storefront || 'ecomm');
  if (claim.offerType === 'bonus_points' && Number(claim.bonusPoints || 0) > 0 && !claim.bonusPointsCredited) {
    const loyaltySettings = await loyaltyPointsService.getSettings(sf);
    const expiryDays = Math.max(0, Math.floor(Number(loyaltySettings.expiryDays || 0)));
    const expiresAt = expiryDays > 0 ? new Date(Date.now() + expiryDays * 86400000) : null;

    const ledgerRes = await loyaltyPointsService.applyLedgerDelta({
      userId: claim.userId,
      storefront: sf,
      type: 'earn',
      points: Math.floor(Number(claim.bonusPoints)),
      orderId: order.orderId,
      orderMongoId: order._id,
      idempotencyKey: `badge_bonus:${order.orderId}`,
      rupeeValue: round2(Number(claim.bonusPoints) * Number(loyaltySettings.redeemRupeePerPoint || 0)),
      expiresAt,
      meta: { trigger, offerId: String(claim.offerId), badgeName: claim.badgeName },
      note: `Badge offer bonus (+${claim.bonusPoints} pts) on order ${order.orderId}`
    });
    claim.bonusPointsCredited = true;
    claim.bonusPointsLedgerId = ledgerRes.ledger?._id || null;
  }

  claim.status = 'fulfilled';
  claim.fulfilledAt = claim.fulfilledAt || new Date();
  await claim.save();
  return { skipped: false, claim };
}

async function voidClaimForOrder(order, { session = null, reason = 'order_cancelled' } = {}) {
  if (!order || !order.orderId) return { skipped: true };

  let q = LoyaltyBadgeOfferClaim.findOne({ orderId: order.orderId });
  if (session) q = q.session(session);
  const claim = await q;
  if (!claim) return { skipped: true, reason: 'no_claim_record' };
  if (claim.status === 'voided' || claim.status === 'cancelled') {
    return { skipped: true, reason: `already_${claim.status}`, claim };
  }

  const wasCreditedBonus = claim.bonusPointsCredited && Number(claim.bonusPoints || 0) > 0;
  if (wasCreditedBonus) {
    await loyaltyPointsService.applyLedgerDelta({
      userId: claim.userId,
      storefront: claim.storefront || order.storefront || 'ecomm',
      type: 'earn_clawback',
      points: -Math.floor(Number(claim.bonusPoints)),
      orderId: order.orderId,
      orderMongoId: order._id,
      idempotencyKey: `badge_bonus_clawback:${order.orderId}`,
      meta: { reason, offerId: String(claim.offerId) },
      note: `Badge bonus points clawed back for order ${order.orderId} (${reason})`,
      session,
      clampNegative: true
    });
  }

  claim.status = 'voided';
  claim.voidedAt = new Date();
  claim.voidReason = String(reason || 'order_cancelled').slice(0, 200);
  await claim.save(session ? { session } : undefined);

  // Release global claim slot atomically
  let decQ = LoyaltyBadgeOffer.updateOne(
    { _id: claim.offerId, claimedCount: { $gt: 0 } },
    { $inc: { claimedCount: -1 } }
  );
  if (session) decQ = decQ.session(session);
  await decQ;

  return { skipped: false, claim };
}

// ==================== CUSTOMER DASHBOARD & ADMIN RECALC ====================

async function getCustomerBadgeDashboard({ userId, storefront = 'ecomm' }) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  const evalRes = await evaluateUserBadge(userId, sf, { persist: true });

  const now = new Date();
  let offers = [];
  if (evalRes.settings?.enabled && evalRes.currentBadge) {
    const rawOffers = await LoyaltyBadgeOffer.find({
      storefront: sf,
      isActive: true,
      eligibleBadgeIds: evalRes.currentBadge._id,
      startsAt: { $lte: now },
      endsAt: { $gte: now }
    })
      .sort({ endsAt: 1, createdAt: -1 })
      .lean();

    const offerIds = rawOffers.map((o) => o._id);
    const userClaimsAgg = offerIds.length
      ? await LoyaltyBadgeOfferClaim.aggregate([
          {
            $match: {
              offerId: { $in: offerIds },
              userId: new mongoose.Types.ObjectId(String(userId)),
              status: { $in: ['claimed', 'reserved', 'fulfilled'] }
            }
          },
          { $group: { _id: '$offerId', count: { $sum: 1 } } }
        ])
      : [];
    const userClaimsMap = new Map(userClaimsAgg.map((r) => [String(r._id), r.count]));

    offers = rawOffers.map((o) => {
      const userClaimCount = userClaimsMap.get(String(o._id)) || 0;
      const maxPerUser = Math.max(1, Math.floor(Number(o.maxClaimsPerUser || 1)));
      const globalExhausted =
        o.totalClaimLimit != null && Number(o.claimedCount || 0) >= Number(o.totalClaimLimit);
      const canClaim = !globalExhausted && userClaimCount < maxPerUser;

      return {
        _id: o._id,
        title: o.title,
        description: o.description,
        bannerUrl: o.bannerUrl,
        offerType: o.offerType,
        claimMode: o.claimMode,
        discountValue: o.discountValue,
        maxDiscountAmount: o.maxDiscountAmount,
        minOrderValue: o.minOrderValue,
        gift: buildGiftSnapshot(o),
        bonusPoints: o.bonusPoints,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        maxClaimsPerUser: maxPerUser,
        userClaimCount,
        remainingUserClaims: Math.max(0, maxPerUser - userClaimCount),
        globalExhausted,
        canClaim
      };
    });
  }

  const myClaims = await LoyaltyBadgeOfferClaim.find({ storefront: sf, userId })
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  return {
    settings: evalRes.settings,
    metrics: evalRes.metrics,
    currentBadge: evalRes.currentBadge,
    nextBadge: evalRes.nextBadge,
    progress: evalRes.progress,
    allTiers: evalRes.tiers,
    activeOffers: offers,
    myClaims
  };
}

async function recalculateUsersBadgesBatch({ storefront = 'ecomm', userId = null, limit = 200 } = {}) {
  const sf = loyaltyPointsService.normalizeStorefront(storefront);
  if (userId) {
    const r = await evaluateUserBadge(userId, sf, { persist: true });
    return {
      scanned: 1,
      updated: 1,
      user: {
        userId: String(userId),
        metrics: r.metrics,
        currentBadge: r.currentBadge ? { _id: r.currentBadge._id, name: r.currentBadge.name } : null
      }
    };
  }

  const safeLimit = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 200)));
  const userIds = await Order.distinct('userId', { storefront: sf });
  const targets = userIds.slice(0, safeLimit);

  let updated = 0;
  for (const uid of targets) {
    try {
      await evaluateUserBadge(uid, sf, { persist: true });
      updated += 1;
    } catch (err) {
      logger.warn('[loyaltyBadge] recalculateUsersBadgesBatch skipped user', {
        userId: String(uid),
        message: err?.message
      });
    }
  }

  return {
    storefront: sf,
    scanned: targets.length,
    totalDistinctOrderUsers: userIds.length,
    updated
  };
}

module.exports = {
  getSettings,
  getPublicSettings,
  formatPublicSettings,
  updateSettings,
  listTiers,
  createTier,
  updateTier,
  toggleTierStatus,
  deleteTier,
  listOffers,
  createOffer,
  updateOffer,
  toggleOfferStatus,
  deleteOffer,
  matchesBadgeThresholds,
  resolveBadgeProgress,
  computeUserQualifyingMetrics,
  evaluateUserBadge,
  quoteBadgeOfferForCheckout,
  claimStandaloneOffer,
  reserveClaimForOrder,
  fulfillClaimForOrder,
  voidClaimForOrder,
  getCustomerBadgeDashboard,
  recalculateUsersBadgesBatch
};
