const mongoose = require('mongoose');

const loyaltyBadgeSchema = new mongoose.Schema(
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
      maxlength: 80
    },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 80
    },
    /** Higher rank = higher tier (e.g. Silver=1, Gold=2, Platinum=3) */
    rank: {
      type: Number,
      required: true,
      default: 1,
      min: 1
    },
    minSpendInr: {
      type: Number,
      default: 0,
      min: 0
    },
    minOrdersCount: {
      type: Number,
      default: 0,
      min: 0
    },
    badgeColor: {
      type: String,
      default: '#64748b',
      trim: true,
      maxlength: 32
    },
    iconUrl: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500
    },
    perksSummary: {
      type: [String],
      default: []
    },
    isActive: {
      type: Boolean,
      default: true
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

loyaltyBadgeSchema.index({ storefront: 1, slug: 1 }, { unique: true });
loyaltyBadgeSchema.index({ storefront: 1, isActive: 1, rank: -1, minSpendInr: -1 });

module.exports = mongoose.model('LoyaltyBadge', loyaltyBadgeSchema);
