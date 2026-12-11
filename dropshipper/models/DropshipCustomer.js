'use strict';

/**
 * Per-partner customer CRM for dropship.
 * Isolation: every query MUST filter by dropshipperId.
 * Unique phone per partner (email optional, not unique).
 */

const mongoose = require('mongoose');

const dropshipCustomerSchema = new mongoose.Schema(
  {
    dropshipperId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Dropshipper',
      required: true,
      index: true
    },
    fullName: { type: String, required: true, trim: true, maxlength: 80 },
    phone: {
      type: String,
      required: true,
      trim: true,
      match: /^\d{10}$/
    },
    email: { type: String, trim: true, lowercase: true, default: '' },
    addressLine1: { type: String, trim: true, default: '' },
    addressLine2: { type: String, trim: true, default: '' },
    landmark: { type: String, trim: true, default: '' },
    city: { type: String, trim: true, default: '' },
    state: { type: String, trim: true, default: '' },
    postalCode: { type: String, trim: true, default: '' },
    country: { type: String, trim: true, default: 'India' },
    orderCount: { type: Number, default: 0, min: 0 },
    totalSalesInr: { type: Number, default: 0, min: 0 },
    firstOrderAt: { type: Date, default: null },
    lastOrderAt: { type: Date, default: null },
    lastOrderId: { type: String, default: null }
  },
  { timestamps: true }
);

dropshipCustomerSchema.index(
  { dropshipperId: 1, phone: 1 },
  { unique: true }
);
dropshipCustomerSchema.index({ dropshipperId: 1, email: 1 });
dropshipCustomerSchema.index({ dropshipperId: 1, lastOrderAt: -1 });

module.exports = mongoose.model('DropshipCustomer', dropshipCustomerSchema);
