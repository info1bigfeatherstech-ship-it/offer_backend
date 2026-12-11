const mongoose = require('mongoose');

const LEDGER_TYPES = [
  'earn',
  'redeem',
  'redeem_restore',
  'earn_clawback',
  'expire',
  'adjust',
  'referral_reward',
  'referral_clawback'
];

const loyaltyPointLedgerSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    storefront: {
      type: String,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    type: {
      type: String,
      required: true,
      enum: LEDGER_TYPES
    },
    /** Signed integer: positive for credit, negative for debit */
    points: {
      type: Number,
      required: true
    },
    balanceAfter: {
      type: Number,
      required: true,
      min: 0
    },
    orderId: {
      type: String,
      default: null,
      index: true
    },
    orderMongoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null
    },
    /**
     * Deterministic idempotency key per movement, e.g.:
     *   earn:<orderId>, redeem:<orderId>, redeem_restore:<orderId>,
     *   earn_clawback:<orderId>, referral_reward:<orderId>,
     *   referral_clawback:<orderId>, adjust:<uuid>
     */
    idempotencyKey: {
      type: String,
      required: true,
      trim: true
    },
    rupeeValue: {
      type: Number,
      default: 0
    },
    expiresAt: {
      type: Date,
      default: null,
      index: true
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    note: {
      type: String,
      default: '',
      maxlength: 500
    }
  },
  { timestamps: true }
);

// CRITICAL: Prevents double-credit or double-debit across retries/webhooks.
loyaltyPointLedgerSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
loyaltyPointLedgerSchema.index({ userId: 1, createdAt: -1 });
loyaltyPointLedgerSchema.index({ userId: 1, storefront: 1, createdAt: -1 });

loyaltyPointLedgerSchema.statics.LEDGER_TYPES = LEDGER_TYPES;

module.exports = mongoose.model('LoyaltyPointLedger', loyaltyPointLedgerSchema);
