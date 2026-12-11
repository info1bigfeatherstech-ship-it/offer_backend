const mongoose = require('mongoose');

const LEDGER_TYPES = [
  'return_credit',
  'redeem',
  'redeem_restore',
  'adjust',
  'clawback'
];

const creditPointLedgerSchema = new mongoose.Schema(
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
    /** Signed integer: + credit, - debit. 1 point = ₹1 */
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
     * Deterministic idempotency key, e.g.:
     *   return_credit:<orderId>
     *   redeem:<orderId>
     *   redeem_restore:<orderId>
     *   clawback:<orderId>
     *   adjust:<uuid>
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

creditPointLedgerSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
creditPointLedgerSchema.index({ userId: 1, createdAt: -1 });
creditPointLedgerSchema.index({ orderId: 1, type: 1 });

creditPointLedgerSchema.statics.LEDGER_TYPES = LEDGER_TYPES;

module.exports = mongoose.model('CreditPointLedger', creditPointLedgerSchema);
