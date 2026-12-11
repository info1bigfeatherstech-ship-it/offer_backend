'use strict';

/**
 * Dropship partner customer CRM.
 * Soft-fail upserts — never block order creation.
 * All reads require dropshipperId (admin passes partner id explicitly).
 */

const mongoose = require('mongoose');
const DropshipCustomer = require('../models/DropshipCustomer');
const Order = require('../../models/Order');
const logger = require('../../utils/logger');

const DROPSHIP_STOREFRONT = 'dropship';
const GMV_EXCLUDED = ['cancelled', 'payment_failed'];

function createError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function roundMoney(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function assertPartnerId(dropshipperId) {
  if (!dropshipperId || !mongoose.Types.ObjectId.isValid(String(dropshipperId))) {
    throw createError(400, 'INVALID_DROPSHIPPER', 'Invalid dropshipper id');
  }
  return new mongoose.Types.ObjectId(String(dropshipperId));
}

function serializeCustomer(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    dropshipperId: doc.dropshipperId ? String(doc.dropshipperId) : null,
    fullName: doc.fullName || '',
    phone: doc.phone || '',
    email: doc.email || '',
    addressLine1: doc.addressLine1 || '',
    addressLine2: doc.addressLine2 || '',
    landmark: doc.landmark || '',
    city: doc.city || '',
    state: doc.state || '',
    postalCode: doc.postalCode || '',
    country: doc.country || 'India',
    orderCount: Number(doc.orderCount) || 0,
    totalSalesInr: roundMoney(doc.totalSalesInr || 0),
    firstOrderAt: doc.firstOrderAt || null,
    lastOrderAt: doc.lastOrderAt || null,
    lastOrderId: doc.lastOrderId || null,
    updatedAt: doc.updatedAt || null,
    createdAt: doc.createdAt || null
  };
}

function addressFieldsFromSnapshot(snapshot = {}, fallback = {}) {
  const src = snapshot && typeof snapshot === 'object' ? snapshot : {};
  return {
    addressLine1: String(src.addressLine1 || fallback.addressLine1 || '').trim(),
    addressLine2: String(src.addressLine2 || fallback.addressLine2 || '').trim(),
    landmark: String(src.landmark || fallback.landmark || '').trim(),
    city: String(src.city || fallback.city || '').trim(),
    state: String(src.state || fallback.state || '').trim(),
    postalCode: String(src.postalCode || fallback.postalCode || '').trim(),
    country: String(src.country || fallback.country || 'India').trim() || 'India'
  };
}

/**
 * Upsert customer for a partner. Soft-fail wrapper available via maybeUpsertFromOrder.
 */
async function upsertCustomer({
  dropshipperId,
  fullName,
  phone,
  email,
  address,
  orderId,
  orderTotalInr,
  orderAt,
  incrementOrder = true
}) {
  const partnerOid = assertPartnerId(dropshipperId);
  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm || phoneNorm.length !== 10) {
    throw createError(400, 'INVALID_PHONE', 'Customer phone must be a 10-digit mobile');
  }
  const name = String(fullName || '').trim();
  if (!name) {
    throw createError(400, 'INVALID_NAME', 'Customer name is required');
  }
  const emailNorm = normalizeEmail(email);
  const addr = addressFieldsFromSnapshot(address);
  const when = orderAt ? new Date(orderAt) : new Date();
  const sale = Number(orderTotalInr);
  const saleSafe = Number.isFinite(sale) && sale > 0 ? roundMoney(sale) : 0;

  const existing = await DropshipCustomer.findOne({
    dropshipperId: partnerOid,
    phone: phoneNorm
  });

  if (!existing) {
    const created = await DropshipCustomer.create({
      dropshipperId: partnerOid,
      fullName: name,
      phone: phoneNorm,
      email: emailNorm,
      ...addr,
      orderCount: incrementOrder ? 1 : 0,
      totalSalesInr: incrementOrder ? saleSafe : 0,
      firstOrderAt: incrementOrder ? when : null,
      lastOrderAt: incrementOrder ? when : null,
      lastOrderId: incrementOrder && orderId ? String(orderId) : null
    });
    return created;
  }

  existing.fullName = name;
  if (emailNorm) existing.email = emailNorm;
  existing.addressLine1 = addr.addressLine1 || existing.addressLine1;
  existing.addressLine2 = addr.addressLine2 || existing.addressLine2;
  existing.landmark = addr.landmark || existing.landmark;
  existing.city = addr.city || existing.city;
  existing.state = addr.state || existing.state;
  existing.postalCode = addr.postalCode || existing.postalCode;
  existing.country = addr.country || existing.country || 'India';

  if (incrementOrder) {
    // Avoid double-count if same orderId already linked
    if (!orderId || existing.lastOrderId !== String(orderId)) {
      existing.orderCount = Number(existing.orderCount || 0) + 1;
      existing.totalSalesInr = roundMoney(Number(existing.totalSalesInr || 0) + saleSafe);
      if (!existing.firstOrderAt) existing.firstOrderAt = when;
      existing.lastOrderAt = when;
      existing.lastOrderId = orderId ? String(orderId) : existing.lastOrderId;
    }
  }

  await existing.save();
  return existing;
}

/**
 * Soft upsert from a saved Order document. Never throws to callers.
 */
async function maybeUpsertFromOrder(order, { email } = {}) {
  try {
    if (!order || order.storefront !== DROPSHIP_STOREFRONT) return null;
    const dropshipperId = order.dropshipMeta?.dropshipperId;
    if (!dropshipperId) return null;
    const phone =
      order.dropshipMeta?.customerPhone ||
      order.addressSnapshot?.phone ||
      '';
    const fullName =
      order.dropshipMeta?.customerName ||
      order.addressSnapshot?.fullName ||
      '';
    const emailNorm =
      normalizeEmail(email) ||
      normalizeEmail(order.dropshipMeta?.customerEmail) ||
      '';

    if (GMV_EXCLUDED.includes(String(order.orderStatus || ''))) {
      // Still keep CRM contact, but don't inflate sales for failed/cancelled creates
      // At create time status is pending — so sales count is fine.
    }

    return await upsertCustomer({
      dropshipperId,
      fullName,
      phone,
      email: emailNorm,
      address: order.addressSnapshot || {},
      orderId: order.orderId,
      orderTotalInr: order.totalAmount,
      orderAt: order.createdAt || new Date(),
      incrementOrder: true
    });
  } catch (err) {
    logger.warn('[dropshipCustomer] upsert from order skipped', {
      orderId: order?.orderId || null,
      message: err?.message || String(err),
      code: err?.code
    });
    return null;
  }
}

/**
 * Backfill / rebuild CRM rows from historical dropship orders for one partner.
 * Uses absolute order aggregates (not increments) so re-runs stay idempotent.
 */
async function syncCustomersFromOrders(dropshipperId, { limit = 500 } = {}) {
  const partnerOid = assertPartnerId(dropshipperId);
  const cap = Math.min(2000, Math.max(1, Number(limit) || 500));

  const grouped = await Order.aggregate([
    {
      $match: {
        storefront: DROPSHIP_STOREFRONT,
        'dropshipMeta.dropshipperId': partnerOid,
        orderStatus: { $nin: GMV_EXCLUDED }
      }
    },
    { $sort: { createdAt: 1 } },
    { $limit: cap },
    {
      $addFields: {
        _phone: {
          $substrCP: [
            {
              $ifNull: [
                '$dropshipMeta.customerPhone',
                { $ifNull: ['$addressSnapshot.phone', ''] }
              ]
            },
            0,
            20
          ]
        }
      }
    },
    {
      $group: {
        _id: '$_phone',
        orderCount: { $sum: 1 },
        totalSalesInr: { $sum: { $ifNull: ['$totalAmount', 0] } },
        firstOrderAt: { $min: '$createdAt' },
        lastOrderAt: { $max: '$createdAt' },
        lastOrderId: { $last: '$orderId' },
        fullName: {
          $last: {
            $ifNull: ['$dropshipMeta.customerName', '$addressSnapshot.fullName']
          }
        },
        email: { $last: { $ifNull: ['$dropshipMeta.customerEmail', ''] } },
        addressSnapshot: { $last: '$addressSnapshot' }
      }
    }
  ]);

  let upserted = 0;
  for (const row of grouped) {
    const phone = normalizePhone(row._id);
    if (!phone || phone.length !== 10) continue;
    const name = String(row.fullName || '').trim() || 'Customer';
    const addr = addressFieldsFromSnapshot(row.addressSnapshot || {});
    try {
      await DropshipCustomer.findOneAndUpdate(
        { dropshipperId: partnerOid, phone },
        {
          $set: {
            fullName: name,
            email: normalizeEmail(row.email),
            ...addr,
            orderCount: Number(row.orderCount) || 0,
            totalSalesInr: roundMoney(row.totalSalesInr || 0),
            firstOrderAt: row.firstOrderAt || null,
            lastOrderAt: row.lastOrderAt || null,
            lastOrderId: row.lastOrderId || null
          },
          $setOnInsert: {
            dropshipperId: partnerOid,
            phone
          }
        },
        { upsert: true, new: true }
      );
      upserted += 1;
    } catch (err) {
      logger.warn('[dropshipCustomer] sync row skipped', {
        phone,
        message: err?.message
      });
    }
  }
  return { scanned: grouped.length, upserted };
}

async function listCustomers(dropshipperId, opts = {}) {
  const partnerOid = assertPartnerId(dropshipperId);
  const page = Math.max(1, Number(opts.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
  const q = String(opts.q || '').trim();

  // Lazy backfill once when partner has zero CRM rows but has orders
  const existingCount = await DropshipCustomer.countDocuments({ dropshipperId: partnerOid });
  if (existingCount === 0) {
    const hasOrders = await Order.exists({
      storefront: DROPSHIP_STOREFRONT,
      'dropshipMeta.dropshipperId': partnerOid
    });
    if (hasOrders) {
      await syncCustomersFromOrders(partnerOid, { limit: 300 }).catch((err) => {
        logger.warn('[dropshipCustomer] lazy sync failed', { message: err?.message });
      });
    }
  }

  const filter = { dropshipperId: partnerOid };
  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digits = q.replace(/\D/g, '');
    filter.$or = [
      { fullName: { $regex: safe, $options: 'i' } },
      { email: { $regex: safe, $options: 'i' } },
      { city: { $regex: safe, $options: 'i' } },
      { postalCode: { $regex: safe, $options: 'i' } }
    ];
    if (digits.length >= 3) {
      filter.$or.push({ phone: { $regex: digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } });
    }
  }

  const [rows, total] = await Promise.all([
    DropshipCustomer.find(filter)
      .sort({ lastOrderAt: -1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    DropshipCustomer.countDocuments(filter)
  ]);

  return {
    customers: rows.map(serializeCustomer),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  };
}

/**
 * Autocomplete suggestions for create-order form (phone / email / name).
 */
async function searchCustomers(dropshipperId, opts = {}) {
  const partnerOid = assertPartnerId(dropshipperId);
  const q = String(opts.q || '').trim();
  const limit = Math.min(20, Math.max(1, Number(opts.limit) || 8));
  if (!q || q.length < 2) {
    return { customers: [] };
  }

  // Ensure CRM has something to search if partner has historical orders
  const existingCount = await DropshipCustomer.countDocuments({ dropshipperId: partnerOid });
  if (existingCount === 0) {
    await syncCustomersFromOrders(partnerOid, { limit: 200 }).catch(() => {});
  }

  const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const digits = q.replace(/\D/g, '');
  const or = [
    { fullName: { $regex: safe, $options: 'i' } },
    { email: { $regex: safe, $options: 'i' } }
  ];
  if (digits.length >= 3) {
    or.push({ phone: { $regex: `^${digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } });
  }

  const rows = await DropshipCustomer.find({
    dropshipperId: partnerOid,
    $or: or
  })
    .sort({ lastOrderAt: -1 })
    .limit(limit)
    .lean();

  return { customers: rows.map(serializeCustomer) };
}

async function getCustomer(dropshipperId, customerId) {
  const partnerOid = assertPartnerId(dropshipperId);
  if (!mongoose.Types.ObjectId.isValid(String(customerId || ''))) {
    throw createError(400, 'INVALID_ID', 'Invalid customer id');
  }
  const doc = await DropshipCustomer.findOne({
    _id: customerId,
    dropshipperId: partnerOid
  }).lean();
  if (!doc) throw createError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
  return serializeCustomer(doc);
}

/**
 * Admin: list customers across partners (optional dropshipperId filter).
 * Always returns partner identity with each customer row.
 */
async function listAdminCustomers(opts = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 20));
  const q = String(opts.q || '').trim();
  const filter = {};

  if (opts.dropshipperId) {
    filter.dropshipperId = assertPartnerId(opts.dropshipperId);
  }

  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digits = q.replace(/\D/g, '');
    filter.$or = [
      { fullName: { $regex: safe, $options: 'i' } },
      { email: { $regex: safe, $options: 'i' } },
      { city: { $regex: safe, $options: 'i' } },
      { postalCode: { $regex: safe, $options: 'i' } }
    ];
    if (digits.length >= 3) {
      filter.$or.push({
        phone: { $regex: digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
      });
    }
  }

  const [rows, total] = await Promise.all([
    DropshipCustomer.find(filter)
      .sort({ lastOrderAt: -1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('dropshipperId', 'fullName businessName email phone status')
      .lean(),
    DropshipCustomer.countDocuments(filter)
  ]);

  const customers = rows.map((doc) => {
    const partner = doc.dropshipperId && typeof doc.dropshipperId === 'object'
      ? doc.dropshipperId
      : null;
    const partnerId = partner?._id
      ? String(partner._id)
      : doc.dropshipperId
        ? String(doc.dropshipperId)
        : null;
    return {
      ...serializeCustomer({
        ...doc,
        dropshipperId: partnerId
      }),
      partner: partner
        ? {
            id: partnerId,
            fullName: partner.fullName || '',
            businessName: partner.businessName || '',
            email: partner.email || '',
            phone: partner.phone || '',
            status: partner.status || null,
            displayName:
              String(partner.fullName || '').trim() ||
              String(partner.businessName || '').trim() ||
              (partnerId ? `Partner ${partnerId.slice(-6)}` : 'Partner')
          }
        : null
    };
  });

  return {
    customers,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  };
}

module.exports = {
  serializeCustomer,
  upsertCustomer,
  maybeUpsertFromOrder,
  syncCustomersFromOrders,
  listCustomers,
  searchCustomers,
  getCustomer,
  listAdminCustomers,
  normalizePhone,
  normalizeEmail
};
