const mongoose = require('mongoose');

const OFFER_TYPES = [
  'percentage_discount',
  'fixed_discount',
  'free_gift',
  'free_shipping',
  'bonus_points'
];

const CLAIM_MODES = ['order_checkout', 'standalone_claim'];

const loyaltyBadgeOfferSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000
    },
    bannerUrl: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500
    },
    /** Which badge tiers can see & claim this offer (e.g. [GoldId] or [GoldId, PlatinumId]) */
    eligibleBadgeIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'LoyaltyBadge' }],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'At least one eligible badge must be selected'
      }
    },
    offerType: {
      type: String,
      required: true,
      enum: OFFER_TYPES
    },
    /**
     * Admin chooses how customers claim this offer:
     * - order_checkout: applied at checkout (mutually exclusive with coupon/referral/points)
     * - standalone_claim: claimed directly from account/offer page without placing an order
     */
    claimMode: {
      type: String,
      required: true,
      enum: CLAIM_MODES,
      default: 'order_checkout'
    },
    // Discount fields (for percentage_discount / fixed_discount)
    discountValue: {
      type: Number,
      default: 0,
      min: 0
    },
    maxDiscountAmount: {
      type: Number,
      default: null,
      min: 0
    },
    minOrderValue: {
      type: Number,
      default: 0,
      min: 0
    },
    // Free gift fields (for free_gift)
    giftProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      default: null
    },
    giftVariantId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null
    },
    giftTitle: {
      type: String,
      default: '',
      trim: true,
      maxlength: 200
    },
    giftDescription: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500
    },
    giftImageUrl: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500
    },
    // Bonus points (for bonus_points)
    bonusPoints: {
      type: Number,
      default: 0,
      min: 0
    },
    // Validity window
    startsAt: {
      type: Date,
      required: true
    },
    endsAt: {
      type: Date,
      required: true
    },
    isActive: {
      type: Boolean,
      default: true
    },
    /** How many times a single customer can claim/use this offer */
    maxClaimsPerUser: {
      type: Number,
      default: 1,
      min: 1
    },
    /** Global cap across all customers (null = unlimited) */
    totalClaimLimit: {
      type: Number,
      default: null,
      min: 1
    },
    claimedCount: {
      type: Number,
      default: 0,
      min: 0
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  { timestamps: true }
);

loyaltyBadgeOfferSchema.index({ storefront: 1, isActive: 1, startsAt: 1, endsAt: 1 });
loyaltyBadgeOfferSchema.index({ storefront: 1, eligibleBadgeIds: 1, isActive: 1 });

loyaltyBadgeOfferSchema.statics.OFFER_TYPES = OFFER_TYPES;
loyaltyBadgeOfferSchema.statics.CLAIM_MODES = CLAIM_MODES;

module.exports = mongoose.model('LoyaltyBadgeOffer', loyaltyBadgeOfferSchema);
