const mongoose = require('mongoose');

const loyaltyPointsSettingsSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      unique: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    /** Master switch for earning points on orders. Redemption still works if balance > 0 & redeemRupeePerPoint > 0. */
    enabled: {
      type: Boolean,
      default: false
    },
    earnPointsPerRupee: {
      type: Number,
      default: 1,
      min: 0
    },
    redeemRupeePerPoint: {
      type: Number,
      default: 1,
      min: 0
    },
    minOrderSubtotalToEarn: {
      type: Number,
      default: 0,
      min: 0
    },
    minOrderSubtotalToRedeem: {
      type: Number,
      default: 0,
      min: 0
    },
    minRedeemPoints: {
      type: Number,
      default: 1,
      min: 0
    },
    maxRedeemPercentOfPayable: {
      type: Number,
      default: 50,
      min: 0,
      max: 100
    },
    maxRedeemPointsPerOrder: {
      type: Number,
      default: null,
      min: 0
    },
    /** 0 = never expire */
    expiryDays: {
      type: Number,
      default: 365,
      min: 0
    },
    earnOnShipping: {
      type: Boolean,
      default: false
    },
    earnOnTax: {
      type: Boolean,
      default: false
    },
    stackWithCoupon: {
      type: Boolean,
      default: false
    },
    termsHtml: {
      type: String,
      default: '',
      maxlength: 5000
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('LoyaltyPointsSettings', loyaltyPointsSettingsSchema);
