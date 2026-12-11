const mongoose = require('mongoose');

const loyaltyEarnRuleSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160
    },
    scope: {
      type: String,
      enum: ['global', 'category', 'product'],
      default: 'global'
    },
    categorySlug: {
      type: String,
      trim: true,
      lowercase: true,
      default: null
    },
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      default: null
    },
    earnMultiplier: {
      type: Number,
      default: 1,
      min: 0
    },
    earnPointsPerRupeeOverride: {
      type: Number,
      default: null,
      min: 0
    },
    priority: {
      type: Number,
      default: 0
    },
    isActive: {
      type: Boolean,
      default: true
    },
    startsAt: {
      type: Date,
      default: null
    },
    endsAt: {
      type: Date,
      default: null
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

loyaltyEarnRuleSchema.index({ storefront: 1, isActive: 1, priority: -1 });

module.exports = mongoose.model('LoyaltyEarnRule', loyaltyEarnRuleSchema);
