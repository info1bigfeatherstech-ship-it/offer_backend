const mongoose = require('mongoose');

const referralSettingsSchema = new mongoose.Schema(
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
    discountType: {
      type: String,
      enum: ['percentage', 'fixed'],
      default: 'percentage'
    },
    discountValue: {
      type: Number,
      default: 8,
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
    rewardPoints: {
      type: Number,
      default: 80,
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

module.exports = mongoose.model('ReferralSettings', referralSettingsSchema);
