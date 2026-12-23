'use strict';

/**
 * Dropship subscription policy helpers (duration, min orders, expiry warnings).
 * Defaults preserve legacy behaviour: 12 months, min-orders/expiry emails OFF until admin enables.
 * Never throws into HTTP paths for email — soft-fail + log only.
 */

const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const Order = require('../../models/Order');
const logger = require('../../utils/logger');

const DEFAULT_DURATION_MONTHS = 12;
const DEFAULT_MIN_ORDERS_PER_MONTH = 0; // 0 = feature disabled
const DEFAULT_EXPIRY_WARNING_DAYS = 0; // 0 = feature disabled
/** Min-order reminders start only after this many days from first activation. */
const MIN_ORDERS_GRACE_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DROPSHIP_STOREFRONT = 'dropship';

let cachedTransporter = null;

function roundMoney(n) {
  return Math.round(Number(n) * 100) / 100;
}

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function addMonths(date, months) {
  const base = date instanceof Date ? date : new Date(date);
  const next = new Date(base.getTime());
  const day = next.getDate();
  next.setMonth(next.getMonth() + Number(months || 0));
  // Handle month-end overflow (Jan 31 + 1 month → Mar 3 in some engines); clamp to last day
  if (next.getDate() < day) {
    next.setDate(0);
  }
  return next;
}

function durationMonthsFromSettings(doc) {
  const months = Number(doc?.subscriptionDurationMonths);
  if (Number.isFinite(months) && months >= 1 && months <= 120) {
    return Math.floor(months);
  }
  const years = Number(doc?.subscriptionYears);
  if (Number.isFinite(years) && years >= 1 && years <= 10) {
    return Math.floor(years) * 12;
  }
  return DEFAULT_DURATION_MONTHS;
}

function minOrdersPerMonthFromSettings(doc) {
  return clampInt(doc?.minOrdersPerMonth, 0, 1000, DEFAULT_MIN_ORDERS_PER_MONTH);
}

function expiryWarningDaysFromSettings(doc) {
  return clampInt(doc?.expiryWarningDays, 0, 90, DEFAULT_EXPIRY_WARNING_DAYS);
}

function formatDurationLabel(months) {
  const m = clampInt(months, 1, 120, DEFAULT_DURATION_MONTHS);
  if (m % 12 === 0) {
    const y = m / 12;
    return y === 1 ? '1 year' : `${y} years`;
  }
  return m === 1 ? '1 month' : `${m} months`;
}

function daysUntil(date) {
  if (!date) return null;
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.ceil((t - Date.now()) / (24 * 60 * 60 * 1000));
}

function parseValidDate(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Clock for the min-order grace window.
 * Prefer first activation (`subscriptionStartedAt`). Renewal does not reset it.
 * Fall back to document `createdAt` only when activation time is missing.
 */
function minOrdersGraceAnchor(account) {
  return (
    parseValidDate(account?.subscriptionStartedAt) ||
    parseValidDate(account?.createdAt) ||
    null
  );
}

/**
 * True while a partner is still inside the 7-day post-activation grace.
 * Missing/invalid dates do not grant grace, so legacy partners stay on the monthly check.
 * Future timestamps (clock skew) stay inside grace.
 */
function isWithinMinOrdersGrace(account, now = new Date()) {
  const startedAt = minOrdersGraceAnchor(account);
  if (!startedAt) return false;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return false;
  const elapsed = nowMs - startedAt.getTime();
  if (elapsed < 0) return true;
  return elapsed < MIN_ORDERS_GRACE_DAYS * MS_PER_DAY;
}

function currentMonthKey(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function monthRangeUtc(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

/**
 * Count partner dropship orders in the current UTC calendar month.
 * Excludes cancelled / payment_failed so abandoned checkouts don't inflate compliance.
 */
async function countPartnerOrdersThisMonth(dropshipperId) {
  if (!dropshipperId || !mongoose.Types.ObjectId.isValid(String(dropshipperId))) {
    return 0;
  }
  const idRaw = String(dropshipperId);
  const oid = new mongoose.Types.ObjectId(idRaw);
  const { start, end } = monthRangeUtc();

  return Order.countDocuments({
    storefront: DROPSHIP_STOREFRONT,
    createdAt: { $gte: start, $lt: end },
    orderStatus: { $nin: ['cancelled', 'payment_failed'] },
    $or: [
      { 'dropshipMeta.dropshipperId': oid },
      { 'dropshipMeta.dropshipperId': idRaw },
      { userId: oid }
    ]
  });
}

/**
 * Batch month order counts for a page of partners (one aggregation).
 * @returns {Map<string, number>}
 */
async function countPartnerOrdersThisMonthByIds(dropshipperIds) {
  const ids = [
    ...new Set(
      (dropshipperIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    )
  ];
  const map = new Map(ids.map((id) => [id, 0]));
  if (!ids.length) return map;

  const oids = ids.map((id) => new mongoose.Types.ObjectId(id));
  const { start, end } = monthRangeUtc();

  const rows = await Order.aggregate([
    {
      $match: {
        storefront: DROPSHIP_STOREFRONT,
        createdAt: { $gte: start, $lt: end },
        orderStatus: { $nin: ['cancelled', 'payment_failed'] },
        $or: [
          { 'dropshipMeta.dropshipperId': { $in: oids } },
          { 'dropshipMeta.dropshipperId': { $in: ids } },
          { userId: { $in: oids } }
        ]
      }
    },
    {
      $addFields: {
        partnerKey: {
          $toString: {
            $ifNull: ['$dropshipMeta.dropshipperId', '$userId']
          }
        }
      }
    },
    { $group: { _id: '$partnerKey', count: { $sum: 1 } } }
  ]);

  for (const row of rows) {
    const key = String(row?._id || '');
    if (key && map.has(key)) {
      map.set(key, Number(row.count) || 0);
    }
  }
  return map;
}

/**
 * Build warning objects for dashboard / admin / email / WhatsApp.
 * Returns [] when features are disabled or partner is not active.
 * @param {object} [opts]
 * @param {number} [opts.ordersThisMonth] Precomputed count (list/batch path).
 */
async function buildSubscriptionWarnings(account, settingsDoc, opts = {}) {
  if (!account || account.status !== 'active') return [];

  const warnings = [];
  const warnDays = expiryWarningDaysFromSettings(settingsDoc);
  const minOrders = minOrdersPerMonthFromSettings(settingsDoc);
  const expiresAt = account.subscriptionExpiresAt
    ? new Date(account.subscriptionExpiresAt)
    : null;

  if (warnDays > 0 && expiresAt && Number.isFinite(expiresAt.getTime())) {
    const daysLeft = daysUntil(expiresAt);
    if (daysLeft != null && daysLeft >= 0 && daysLeft <= warnDays) {
      warnings.push({
        type: 'subscription_expiring',
        severity: daysLeft <= 3 ? 'high' : 'medium',
        daysLeft,
        expiresAt: expiresAt.toISOString(),
        message:
          daysLeft === 0
            ? 'Your dropship subscription expires today. Renew now to avoid interruption.'
            : `Your dropship subscription expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. Renew soon to stay active.`
      });
    }
  }

  // New partners get 7 days after activation before min-order reminders apply.
  // Expiry warnings are independent and still run during this window.
  if (minOrders > 0 && !isWithinMinOrdersGrace(account)) {
    const ordersThisMonth =
      opts.ordersThisMonth != null && Number.isFinite(Number(opts.ordersThisMonth))
        ? Math.max(0, Math.floor(Number(opts.ordersThisMonth)))
        : await countPartnerOrdersThisMonth(account._id || account.id);
    if (ordersThisMonth < minOrders) {
      const shortBy = minOrders - ordersThisMonth;
      warnings.push({
        type: 'min_orders_short',
        severity: 'medium',
        ordersThisMonth,
        minOrdersPerMonth: minOrders,
        shortBy,
        monthKey: currentMonthKey(),
        message: `You have placed ${ordersThisMonth} order${ordersThisMonth === 1 ? '' : 's'} this month. Minimum required: ${minOrders} (short by ${shortBy}).`
      });
    }
  }

  return warnings;
}

function buildWhatsAppWarningText(account, warnings) {
  const name = String(account?.fullName || account?.businessName || 'Partner').trim();
  const lines = [
    `Hi ${name},`,
    '',
    'This is a reminder from Offer Wale Baba Dropship Support.',
    ''
  ];
  for (const w of warnings || []) {
    if (w.type === 'subscription_expiring') {
      const dateLabel = w.expiresAt
        ? new Date(w.expiresAt).toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric'
          })
        : 'soon';
      lines.push(
        `• Subscription: expires on ${dateLabel} (${w.daysLeft} day(s) left). Please renew to avoid interruption.`
      );
    }
    if (w.type === 'min_orders_short') {
      lines.push(
        `• Monthly orders: ${w.ordersThisMonth}/${w.minOrdersPerMonth} this month (short by ${w.shortBy}). Please place more orders to meet the minimum.`
      );
    }
  }
  lines.push('', 'Thank you,', 'Offer Wale Baba Dropship Team');
  return lines.join('\n');
}

function buildWhatsAppWarnUrl(account, warnings) {
  const phone = String(account?.whatsappNumber || account?.phone || '').replace(/\D/g, '');
  if (!phone || !(warnings || []).length) return null;
  const withCountry = phone.length === 10 ? `91${phone}` : phone;
  const text = buildWhatsAppWarningText(account, warnings);
  return `https://wa.me/${withCountry}?text=${encodeURIComponent(text)}`;
}

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  const user = String(process.env.EMAIL_USER || '').trim();
  const pass = String(process.env.EMAIL_PASSWORD || '').trim();
  if (!user || !pass) {
    const err = new Error('Email transport not configured');
    err.code = 'EMAIL_NOT_CONFIGURED';
    throw err;
  }
  cachedTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass }
  });
  return cachedTransporter;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Send at most one email per warning type per window (expiry date / calendar month).
 * Soft-fails — never throws to callers.
 */
async function maybeSendWarningEmails(accountDoc, warnings) {
  try {
    if (!accountDoc || !Array.isArray(warnings) || warnings.length === 0) return;
    const email = String(accountDoc.email || '').trim();
    if (!email) return;

    // Copy so a failed send never mutates the mongoose doc in-memory.
    const prev = accountDoc.subscriptionWarningState || {};
    const nextState = {
      lastExpiryEmailForExpiresAt: prev.lastExpiryEmailForExpiresAt || null,
      lastMinOrdersEmailMonthKey: prev.lastMinOrdersEmailMonthKey || null,
      lastEmailSentAt: prev.lastEmailSentAt || null
    };
    const toSend = [];

    for (const w of warnings) {
      if (w.type === 'subscription_expiring' && w.expiresAt) {
        const key = new Date(w.expiresAt).toISOString();
        if (nextState.lastExpiryEmailForExpiresAt === key) continue;
        toSend.push({ ...w, _dedupeKey: 'expiry', _dedupeValue: key });
      }
      if (w.type === 'min_orders_short' && w.monthKey) {
        if (nextState.lastMinOrdersEmailMonthKey === w.monthKey) continue;
        toSend.push({ ...w, _dedupeKey: 'minOrders', _dedupeValue: w.monthKey });
      }
    }

    if (!toSend.length) return;

    const bulletsHtml = toSend
      .map((w) => `<li style="margin:0 0 8px 0;">${escapeHtml(w.message)}</li>`)
      .join('');
    const bulletsText = toSend.map((w) => `• ${w.message}`).join('\n');

    const transporter = getTransporter();
    const from = String(process.env.EMAIL_USER || '').trim();
    await transporter.sendMail({
      from: `"Offer Wale Baba Dropship" <${from}>`,
      to: email,
      subject: 'Dropship account reminder — action needed',
      text: `Hi ${accountDoc.fullName || 'Partner'},\n\n${bulletsText}\n\nLogin to your dropship dashboard for details.\n\n— Offer Wale Baba`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111;line-height:1.5">
        <p>Hi ${escapeHtml(accountDoc.fullName || 'Partner')},</p>
        <p>Please review these reminders for your dropship account:</p>
        <ul>${bulletsHtml}</ul>
        <p>Login to your dropship dashboard for details and renewal options.</p>
        <p style="color:#666">— Offer Wale Baba Dropship</p>
      </div>`
    });

    // Persist dedupe keys only after successful send.
    for (const item of toSend) {
      if (item._dedupeKey === 'expiry') {
        nextState.lastExpiryEmailForExpiresAt = item._dedupeValue;
      }
      if (item._dedupeKey === 'minOrders') {
        nextState.lastMinOrdersEmailMonthKey = item._dedupeValue;
      }
    }
    nextState.lastEmailSentAt = new Date();
    accountDoc.subscriptionWarningState = nextState;
    if (typeof accountDoc.markModified === 'function') {
      accountDoc.markModified('subscriptionWarningState');
    }
    await accountDoc.save();
  } catch (err) {
    logger.warn('[dropshipSubscriptionPolicy] warning email skipped', {
      dropshipperId: accountDoc?._id ? String(accountDoc._id) : null,
      code: err?.code,
      message: err?.message || String(err)
    });
  }
}

module.exports = {
  DEFAULT_DURATION_MONTHS,
  DEFAULT_MIN_ORDERS_PER_MONTH,
  DEFAULT_EXPIRY_WARNING_DAYS,
  MIN_ORDERS_GRACE_DAYS,
  addMonths,
  durationMonthsFromSettings,
  minOrdersPerMonthFromSettings,
  expiryWarningDaysFromSettings,
  formatDurationLabel,
  isWithinMinOrdersGrace,
  countPartnerOrdersThisMonth,
  countPartnerOrdersThisMonthByIds,
  buildSubscriptionWarnings,
  buildWhatsAppWarningText,
  buildWhatsAppWarnUrl,
  maybeSendWarningEmails,
  roundMoney,
  clampInt
};
