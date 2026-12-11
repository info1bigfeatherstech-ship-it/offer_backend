const mongoose = require('mongoose');

const referralCodeSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true
    },
    seq: {
      type: Number,
      required: true,
      min: 1
    },
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    generatedAt: {
      type: Date,
      default: Date.now
    }
  },
  { timestamps: true }
);

// Unique per storefront: 1 unique code & 1 code per user per storefront.
referralCodeSchema.index({ storefront: 1, code: 1 }, { unique: true });
referralCodeSchema.index({ storefront: 1, ownerUserId: 1 }, { unique: true });

module.exports = mongoose.model('ReferralCode', referralCodeSchema);
