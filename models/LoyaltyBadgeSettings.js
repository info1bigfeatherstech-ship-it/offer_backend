const mongoose = require('mongoose');

const QUALIFICATION_MODES = [
  'spend_only',
  'orders_only',
  'spend_and_orders',
  'spend_or_orders'
];

const loyaltyBadgeSettingsSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      unique: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    enabled: {
      type: Boolean,
      default: true
    },
    /**
     * Admin-controlled badge qualification formula:
     * - spend_only: qualifyingSpendInr >= badge.minSpendInr
     * - orders_only: qualifyingOrdersCount >= badge.minOrdersCount
     * - spend_and_orders: BOTH thresholds must be met
     * - spend_or_orders: EITHER threshold met (for non-zero thresholds)
     */
    qualificationMode: {
      type: String,
      enum: QUALIFICATION_MODES,
      default: 'spend_only'
    },
    /** 0 = Lifetime spend/orders; >0 = rolling window in days (e.g. 365) */
    evaluationWindowDays: {
      type: Number,
      default: 0,
      min: 0
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  { timestamps: true }
);

loyaltyBadgeSettingsSchema.statics.QUALIFICATION_MODES = QUALIFICATION_MODES;

module.exports = mongoose.model('LoyaltyBadgeSettings', loyaltyBadgeSettingsSchema);
