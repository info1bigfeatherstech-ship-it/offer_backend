const mongoose = require('mongoose');

const referralCounterSchema = new mongoose.Schema(
  {
    storefront: {
      type: String,
      required: true,
      unique: true,
      default: 'ecomm',
      trim: true,
      lowercase: true
    },
    seq: {
      type: Number,
      default: 0,
      min: 0
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('ReferralCounter', referralCounterSchema);
