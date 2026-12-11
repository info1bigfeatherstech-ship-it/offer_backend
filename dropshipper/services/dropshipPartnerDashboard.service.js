'use strict';

/**
 * Dropshipper self-serve profile + analytics.
 * Scoped strictly to the authenticated partner id.
 */

const mongoose = require('mongoose');
const Product = require('../../models/Product');
const Order = require('../../models/Order');
const Dropshipper = require('../models/Dropshipper');
const DropshipperRegistrationRequest = require('../models/DropshipperRegistrationRequest');
const DropshipCustomer = require('../models/DropshipCustomer');
const dropshipCustomerService = require('./dropshipCustomer.service');
const { mongoDropshipCatalogActiveFilter } = require('../utils/dropshipCatalog');

const DROPSHIP_STOREFRONT = 'dropship';
const GMV_EXCLUDED = ['cancelled', 'payment_failed'];

function createError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function roundMoney(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function assertId(id) {
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
    throw createError(401, 'UNAUTHORIZED', 'Dropshipper account required');
  }
  return new mongoose.Types.ObjectId(String(id));
}

function subscriptionActive(doc) {
  if (!doc || doc.status !== 'active') return false;
  const exp = doc.subscriptionExpiresAt ? new Date(doc.subscriptionExpiresAt) : null;
  return Boolean(exp && exp.getTime() > Date.now());
}

/**
 * Merge joining-fee payment (registration request) + renewalHistory.
 * Read-only; never mutates DB. Soft-fails registration lookup.
 */
async function buildSubscriptionPaymentHistory(dropshipperDoc) {
  const rows = [];

  if (Array.isArray(dropshipperDoc?.renewalHistory)) {
    for (const r of dropshipperDoc.renewalHistory) {
      rows.push({
        type: 'renewal',
        label: 'Renewal',
        paidAt: r.paidAt || null,
        amountInr: r.amountInr != null ? roundMoney(r.amountInr) : null,
        previousExpiresAt: r.previousExpiresAt || null,
        nextExpiresAt: r.nextExpiresAt || null,
        durationMonths: r.durationMonths != null ? Number(r.durationMonths) : null,
        razorpayPaymentId: r.razorpayPaymentId || null,
        razorpayOrderId: r.razorpayOrderId || null
      });
    }
  }

  try {
    let request = null;
    if (dropshipperDoc?.registrationRequestId) {
      request = await DropshipperRegistrationRequest.findById(
        dropshipperDoc.registrationRequestId
      )
        .select('amountPaidInr amountDueInr payment subscriptionYears status')
        .lean();
    }
    if (!request && dropshipperDoc?._id) {
      request = await DropshipperRegistrationRequest.findOne({
        dropshipperId: dropshipperDoc._id,
        'payment.status': 'paid'
      })
        .sort({ 'payment.paidAt': -1 })
        .select('amountPaidInr amountDueInr payment subscriptionYears status')
        .lean();
    }

    if (request && request.payment?.status === 'paid') {
      const years = Number(request.subscriptionYears);
      const durationMonths =
        Number.isFinite(years) && years > 0
          ? Math.floor(years) * 12
          : dropshipperDoc.subscriptionDurationMonths != null
            ? Number(dropshipperDoc.subscriptionDurationMonths)
            : 12;
      rows.push({
        type: 'joining',
        label: 'Joining fee',
        paidAt: request.payment.paidAt || dropshipperDoc.subscriptionStartedAt || null,
        amountInr: roundMoney(
          request.amountPaidInr != null ? request.amountPaidInr : request.amountDueInr || 0
        ),
        previousExpiresAt: null,
        nextExpiresAt: dropshipperDoc.subscriptionExpiresAt || null,
        durationMonths: Number.isFinite(durationMonths) ? durationMonths : null,
        razorpayPaymentId: request.payment.razorpayPaymentId || null,
        razorpayOrderId: request.payment.razorpayOrderId || null
      });
    }
  } catch (_) {
    /* joining fee optional in history */
  }

  rows.sort((a, b) => {
    const ta = a.paidAt ? new Date(a.paidAt).getTime() : 0;
    const tb = b.paidAt ? new Date(b.paidAt).getTime() : 0;
    return tb - ta;
  });

  return rows.slice(0, 40);
}

async function getPartnerProfile(dropshipperId) {
  const oid = assertId(dropshipperId);
  const doc = await Dropshipper.findById(oid).lean();
  if (!doc) throw createError(404, 'ACCOUNT_NOT_FOUND', 'Dropshipper account not found');

  const paymentHistory = await buildSubscriptionPaymentHistory(doc);

  return {
    id: String(doc._id),
    fullName: doc.fullName || '',
    email: doc.email || '',
    phone: doc.phone || '',
    whatsappNumber: doc.whatsappNumber || '',
    businessName: doc.businessName || '',
    permanentAddress: doc.permanentAddress || '',
    haveShop: doc.haveShop === true,
    businessAddress: doc.businessAddress || '',
    deliveryAddress: doc.deliveryAddress || '',
    sellingPlaceFrom: doc.sellingPlaceFrom || '',
    sellingZoneCity: doc.sellingZoneCity || '',
    productCategory: doc.productCategory || '',
    monthlyEstimatedPurchase: doc.monthlyEstimatedPurchase ?? null,
    status: doc.status,
    subscriptionYears: doc.subscriptionYears ?? null,
    subscriptionDurationMonths: doc.subscriptionDurationMonths ?? null,
    subscriptionStartedAt: doc.subscriptionStartedAt || null,
    subscriptionExpiresAt: doc.subscriptionExpiresAt || null,
    subscriptionActive: subscriptionActive(doc),
    /** @deprecated Prefer paymentHistory */
    renewals: paymentHistory,
    paymentHistory,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

async function countListedDropshipProducts() {
  // Index-friendly count — same active filter as partner catalog
  const listedProducts = await Product.countDocuments(mongoDropshipCatalogActiveFilter());
  return { listedProducts, listedVariants: null };
}

/** Parse YYYY-MM-DD as local calendar day (avoids UTC midnight skew). */
function parseAnalyticsDay(value, endOfDay = false) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!y || !mo || !d) return null;
    return endOfDay
      ? new Date(y, mo - 1, d, 23, 59, 59, 999)
      : new Date(y, mo - 1, d, 0, 0, 0, 0);
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  if (endOfDay) dt.setHours(23, 59, 59, 999);
  return dt;
}

async function getPartnerAnalytics(dropshipperId, opts = {}) {
  const oid = assertId(dropshipperId);

  const from = parseAnalyticsDay(opts.from, false);
  const to = parseAnalyticsDay(opts.to, true);
  const createdAt = {};
  if (from) createdAt.$gte = from;
  if (to) createdAt.$lte = to;

  const match = {
    storefront: DROPSHIP_STOREFRONT,
    'dropshipMeta.dropshipperId': oid
  };
  if (Object.keys(createdAt).length) match.createdAt = createdAt;

  const [statsRows, customerCount, productCounts] = await Promise.all([
    Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          pendingOrders: {
            $sum: { $cond: [{ $eq: ['$orderStatus', 'pending'] }, 1, 0] }
          },
          confirmedOrders: {
            $sum: { $cond: [{ $eq: ['$orderStatus', 'confirmed'] }, 1, 0] }
          },
          shippedOrders: {
            $sum: { $cond: [{ $eq: ['$orderStatus', 'shipped'] }, 1, 0] }
          },
          deliveredOrders: {
            $sum: { $cond: [{ $eq: ['$orderStatus', 'delivered'] }, 1, 0] }
          },
          cancelledOrders: {
            $sum: { $cond: [{ $eq: ['$orderStatus', 'cancelled'] }, 1, 0] }
          },
          totalSalesInr: {
            $sum: {
              $cond: [
                { $in: ['$orderStatus', GMV_EXCLUDED] },
                0,
                { $ifNull: ['$totalAmount', 0] }
              ]
            }
          },
          firstOrderAt: { $min: '$createdAt' },
          lastOrderAt: { $max: '$createdAt' }
        }
      }
    ]),
    DropshipCustomer.countDocuments({ dropshipperId: oid }),
    countListedDropshipProducts()
  ]);

  // Lazy CRM sync if partner has orders but zero customers
  let customers = customerCount;
  if (customerCount === 0) {
    const hasOrders = await Order.exists({
      storefront: DROPSHIP_STOREFRONT,
      'dropshipMeta.dropshipperId': oid
    });
    if (hasOrders) {
      await dropshipCustomerService.syncCustomersFromOrders(oid).catch(() => {});
      customers = await DropshipCustomer.countDocuments({ dropshipperId: oid });
    }
  }

  const st = statsRows[0] || {};
  return {
    dateRange: {
      from: from && !Number.isNaN(from.getTime()) ? from.toISOString() : null,
      to: to && !Number.isNaN(to.getTime()) ? to.toISOString() : null
    },
    stats: {
      totalOrders: Number(st.totalOrders) || 0,
      pendingOrders: Number(st.pendingOrders) || 0,
      confirmedOrders: Number(st.confirmedOrders) || 0,
      shippedOrders: Number(st.shippedOrders) || 0,
      deliveredOrders: Number(st.deliveredOrders) || 0,
      cancelledOrders: Number(st.cancelledOrders) || 0,
      totalSalesInr: roundMoney(st.totalSalesInr || 0),
      customerCount: customers,
      listedProducts: productCounts.listedProducts,
      firstOrderAt: st.firstOrderAt || null,
      lastOrderAt: st.lastOrderAt || null
    }
  };
}

module.exports = {
  getPartnerProfile,
  getPartnerAnalytics,
  buildSubscriptionPaymentHistory
};
