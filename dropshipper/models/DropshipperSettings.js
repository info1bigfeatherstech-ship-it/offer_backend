'use strict';

const mongoose = require('mongoose');

/**
 * Singleton dropshipper subscription settings.
 * Duration is stored in months (default 12 = legacy 1 year).
 * minOrdersPerMonth / expiryWarningDays default to 0 (features off) for safe rollout.
 */
const dropshipperSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'default'
    },
    subscriptionAmountInr: {
      type: Number,
      required: true,
      default: 800,
      min: 0
    },
    /** @deprecated Prefer subscriptionDurationMonths; kept for older admin UIs. */
    subscriptionYears: {
      type: Number,
      required: true,
      default: 1
    },
    /** Billing period for new activations / renewals (1–120). Default 12. */
    subscriptionDurationMonths: {
      type: Number,
      default: 12,
      min: 1,
      max: 120
    },
    /** 0 = disabled. When > 0, partners below this UTC-month order count get warnings after the 7-day activation grace. */
    minOrdersPerMonth: {
      type: Number,
      default: 0,
      min: 0,
      max: 1000
    },
    /** 0 = disabled. When > 0, warn partners whose subscription ends within N days. */
    expiryWarningDays: {
      type: Number,
      default: 0,
      min: 0,
      max: 90
    },
    registrationOpen: {
      type: Boolean,
      default: true
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('DropshipperSettings', dropshipperSettingsSchema);
