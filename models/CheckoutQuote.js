const mongoose = require('mongoose');

const checkoutQuoteSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    addressId: { type: mongoose.Schema.Types.ObjectId, ref: 'Address', required: true },
    postalCode: { type: String, required: true },
    couponCodeUpper: { type: String, default: '' },
    referralCodeUpper: { type: String, default: '' },
    appliedReferral: {
      code: { type: String, default: null },
      referralCodeId: { type: mongoose.Schema.Types.ObjectId, ref: 'ReferralCode', default: null },
      ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      discountInr: { type: Number, default: 0, min: 0 },
      discountType: { type: String, enum: ['percentage', 'fixed', null], default: null },
      discountValue: { type: Number, default: 0 },
      rewardPoints: { type: Number, default: 0, min: 0 }
    },
    loyaltyPointsRedeemed: { type: Number, default: 0, min: 0 },
    loyaltyDiscount: { type: Number, default: 0, min: 0 },
    /** Credit Points (store credit) redemption — mutually exclusive with coupon/referral/badge/loyalty */
    creditPointsRedeemed: { type: Number, default: 0, min: 0 },
    creditDiscount: { type: Number, default: 0, min: 0 },
    badgeOfferId: { type: mongoose.Schema.Types.ObjectId, ref: 'LoyaltyBadgeOffer', default: null },
    appliedBadgeOffer: {
      offerId: { type: mongoose.Schema.Types.ObjectId, ref: 'LoyaltyBadgeOffer', default: null },
      badgeId: { type: mongoose.Schema.Types.ObjectId, ref: 'LoyaltyBadge', default: null },
      badgeName: { type: String, default: null },
      title: { type: String, default: null },
      offerType: {
        type: String,
        enum: ['percentage_discount', 'fixed_discount', 'free_gift', 'free_shipping', 'bonus_points', null],
        default: null
      },
      discountInr: { type: Number, default: 0, min: 0 },
      freeShippingInr: { type: Number, default: 0, min: 0 },
      bonusPoints: { type: Number, default: 0, min: 0 },
      giftSnapshot: {
        giftProductId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
        giftVariantId: { type: mongoose.Schema.Types.ObjectId, default: null },
        giftTitle: { type: String, default: '' },
        giftDescription: { type: String, default: '' },
        giftImageUrl: { type: String, default: '' }
      }
    },
    cartFingerprint: { type: String, required: true, index: true },
    userType: { type: String, enum: ['normal', 'wholesaler'], required: true },

    itemCount: { type: Number, required: true, min: 1 },
    itemsSubtotal: { type: Number, required: true, min: 0 },
    promotionDiscount: { type: Number, required: true, min: 0, default: 0 },
    deliveryCharges: { type: Number, required: true, min: 0, default: 0 },
    taxes: { type: Number, required: true, min: 0, default: 0 },
    amountPayable: { type: Number, required: true, min: 0 },

    /**
     * standard (default / missing) = existing courier quote.
     * same_day = no courier APIs; ecomm only.
     */
    deliveryMode: {
      type: String,
      enum: ['standard', 'same_day'],
      default: 'standard',
      index: true
    },

    shippingMeta: {
      isDeliverable: { type: Boolean, default: false },
      estimatedDays: { type: String, default: null },
      courierName: { type: String, default: null },
      courierCompanyId: { type: Number, default: null },
      shipmozoCourierId: { type: Number, default: null },
      shippingProvider: { type: String, enum: ['shiprocket', 'shipmozo', null], default: null },
      pickupsAutomaticallyScheduled: { type: Boolean, default: null },
      codAvailable: { type: Boolean, default: true },
      message: { type: String, default: null },
      mock: { type: Boolean, default: false }
    },

    totalWeightKg: { type: Number, default: null },
    dims: {
      lengthCm: { type: Number, default: null },
      widthCm: { type: Number, default: null },
      heightCm: { type: Number, default: null }
    },

    status: {
      type: String,
      enum: ['active', 'confirmed', 'consumed', 'expired', 'cancelled'],
      default: 'active',
      index: true
    },
    confirmedPaymentMethod: {
      type: String,
      enum: ['cod', 'online', ''],
      default: ''
    },
    confirmedPaymentPlan: {
      type: String,
      enum: ['full', 'advance'],
      default: 'full'
    },
    confirmedAdvancePercent: {
      type: Number,
      default: null
    },
    /** When plan is advance: balance collected online vs COD at delivery */
    confirmedBalanceCollection: {
      type: String,
      enum: ['', 'online', 'cod'],
      default: ''
    },
    quoteExpiresAt: { type: Date, required: true },
    confirmedAt: { type: Date, default: null },
    lastValidatedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

checkoutQuoteSchema.index({ userId: 1, createdAt: -1 });
checkoutQuoteSchema.index({ quoteExpiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('CheckoutQuote', checkoutQuoteSchema);
