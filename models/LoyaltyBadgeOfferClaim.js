const mongoose = require('mongoose');

const CLAIM_STATUSES = ['claimed', 'reserved', 'fulfilled', 'voided', 'cancelled'];

const loyaltyBadgeOfferClaimSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    offerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LoyaltyBadgeOffer',
      required: true,
      index: true
    },
    offerTitle: {
      type: String,
      default: '',
      trim: true
    },
    badgeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LoyaltyBadge',
      required: true,
      index: true
    },
    badgeName: {
      type: String,
      default: '',
      trim: true
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    orderId: {
      type: String,
      default: null
    },
    orderMongoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null
    },
    claimMode: {
      type: String,
      enum: ['order_checkout', 'standalone_claim'],
      required: true
    },
    offerType: {
      type: String,
      enum: ['percentage_discount', 'fixed_discount', 'free_gift', 'free_shipping', 'bonus_points'],
      required: true
    },
    status: {
      type: String,
      enum: CLAIM_STATUSES,
      default: 'claimed',
      index: true
    },
    discountInr: {
      type: Number,
      default: 0,
      min: 0
    },
    freeShippingInr: {
      type: Number,
      default: 0,
      min: 0
    },
    bonusPoints: {
      type: Number,
      default: 0,
      min: 0
    },
    bonusPointsCredited: {
      type: Boolean,
      default: false
    },
    bonusPointsLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LoyaltyPointLedger',
      default: null
    },
    giftSnapshot: {
      giftProductId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
      giftVariantId: { type: mongoose.Schema.Types.ObjectId, default: null },
      giftTitle: { type: String, default: '' },
      giftDescription: { type: String, default: '' },
      giftImageUrl: { type: String, default: '' }
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true
    },
    adminNote: {
      type: String,
      default: '',
      maxlength: 500
    },
    fulfilledAt: {
      type: Date,
      default: null
    },
    fulfilledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    voidedAt: {
      type: Date,
      default: null
    },
    voidReason: {
      type: String,
      default: null
    }
  },
  { timestamps: true }
);

loyaltyBadgeOfferClaimSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
loyaltyBadgeOfferClaimSchema.index(
  { orderId: 1 },
  {
    unique: true,
    name: 'badge_claim_orderId_unique_partial',
    partialFilterExpression: { orderId: { $type: 'string', $gt: '' } }
  }
);
loyaltyBadgeOfferClaimSchema.index({ storefront: 1, offerId: 1, userId: 1, status: 1 });
loyaltyBadgeOfferClaimSchema.index({ storefront: 1, status: 1, createdAt: -1 });

loyaltyBadgeOfferClaimSchema.statics.CLAIM_STATUSES = CLAIM_STATUSES;

module.exports = mongoose.model('LoyaltyBadgeOfferClaim', loyaltyBadgeOfferClaimSchema);
