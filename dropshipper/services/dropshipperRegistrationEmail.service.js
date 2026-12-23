'use strict';

/**
 * Dropshipper registration mail.
 *
 * Admin-facing mail always goes to DROPSHIPPER_NOTIFY_EMAIL
 * (fallback: GIFT_ENQUIRY_NOTIFY_EMAIL, then the business inbox).
 * Never uses a logged-in admin user's personal email.
 *
 * Applicant-facing mail goes only to the applicant's registered email.
 *
 * All public enqueue helpers swallow errors so payment / approval
 * cannot roll back because SMTP failed.
 */

const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const logger = require('../../utils/logger');
const DropshipperRegistrationRequest = require('../models/DropshipperRegistrationRequest');

const DEFAULT_NOTIFY_EMAIL = 'offerwalebaba1@gmail.com';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEND_ATTEMPTS = 3;

let cachedTransporter = null;

function isProduction() {
  const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase();
  const appEnv = String(process.env.APP_ENV || '').toLowerCase();
  return nodeEnv === 'production' || appEnv === 'production';
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return email.length > 3 && email.length <= 120 && EMAIL_RE.test(email) && !email.includes('..');
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function formatInr(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '—';
  return `₹${n.toLocaleString('en-IN')}`;
}

function formatIst(date) {
  if (!date) return '—';
  try {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  } catch {
    return '—';
  }
}

function isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1';
}

function parseOrigin(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

function firstFrontendOrigin() {
  const parts = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    const url = parseOrigin(part);
    if (!url) continue;
    if (!isProduction() || !isLocalHost(url.hostname)) {
      return `${url.protocol}//${url.host}`;
    }
  }
  const publicUrl = parseOrigin(process.env.ECOMM_PUBLIC_URL || process.env.ECOMM_FRONTEND_URL);
  if (publicUrl) return `${publicUrl.protocol}//${publicUrl.host}`;
  return isProduction() ? 'https://offerwalebaba.com' : 'http://localhost:5173';
}

/**
 * Dedicated admin inbox for every dropshipper-related admin notification.
 * Never reads request/session user email.
 */
function resolveDropshipperNotifyEmail() {
  const candidates = [
    process.env.DROPSHIPPER_NOTIFY_EMAIL,
    process.env.GIFT_ENQUIRY_NOTIFY_EMAIL,
    DEFAULT_NOTIFY_EMAIL
  ];
  for (const candidate of candidates) {
    const email = normalizeEmail(candidate);
    if (isValidEmail(email)) return email;
  }
  return DEFAULT_NOTIFY_EMAIL;
}

function resolveDropshipperPortalOrigin() {
  const candidates = [
    process.env.DROPSHIPPER_PORTAL_URL,
    process.env.DROPSHIPPER_FRONTEND_URL
  ];
  for (const candidate of candidates) {
    const url = parseOrigin(candidate);
    if (!url) continue;
    if (isProduction() && isLocalHost(url.hostname)) continue;
    return `${url.protocol}//${url.host}`;
  }
  if (!isProduction()) return 'http://localhost:5174';
  logger.warn('[dropshipperEmail] DROPSHIPPER_PORTAL_URL is not set; using storefront activate path');
  return firstFrontendOrigin();
}

function activatePathForOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.port === '5174' || /(^|\.)dropship/i.test(url.hostname)) return '/activate';
    if (/offerwalebaba/i.test(url.hostname) || url.port === '5173') return '/dropshipper/activate';
    return '/activate';
  } catch {
    return '/activate';
  }
}

function buildDropshipperActivateUrl({ email, phone } = {}) {
  const origin = resolveDropshipperPortalOrigin().replace(/\/$/, '');
  const url = new URL(`${origin}${activatePathForOrigin(origin)}`);
  const normalizedEmail = normalizeEmail(email);
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  if (isValidEmail(normalizedEmail)) url.searchParams.set('email', normalizedEmail);
  if (digits.length === 10) url.searchParams.set('phone', digits);
  return url.toString();
}

function buildAdminRequestsUrl() {
  const origin = firstFrontendOrigin().replace(/\/$/, '');
  return `${origin}/babadash?tab=dropshippers&ctab=requests`;
}

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  const user = String(process.env.EMAIL_USER || '').trim();
  const pass = String(process.env.EMAIL_PASSWORD || '').trim();
  if (!user || !pass) {
    const err = new Error('Email transport not configured: set EMAIL_USER and EMAIL_PASSWORD.');
    err.code = 'EMAIL_NOT_CONFIGURED';
    throw err;
  }
  cachedTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass }
  });
  return cachedTransporter;
}

async function sendMail(options) {
  const fromUser = String(process.env.EMAIL_USER || '').trim();
  const transporter = getTransporter();
  return transporter.sendMail({
    from: `"Offer Wale Baba Dropship" <${fromUser}>`,
    ...options
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWithRetry(label, fn) {
  let lastErr = null;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (err?.code === 'EMAIL_NOT_CONFIGURED') break;
      logger.warn(`[dropshipperEmail] ${label} attempt ${attempt} failed`, {
        code: err?.code,
        message: err?.message || String(err)
      });
      if (attempt < SEND_ATTEMPTS) await sleep(400 * attempt);
    }
  }
  throw lastErr || new Error(`${label} failed`);
}

function requestSnapshot(doc) {
  return {
    id: String(doc._id || ''),
    applicationNumber: String(doc.applicationNumber || ''),
    fullName: doc.fullName || '',
    email: normalizeEmail(doc.email),
    phone: String(doc.phone || ''),
    whatsappNumber: String(doc.whatsappNumber || ''),
    businessName: doc.businessName || '',
    sellingPlaceFrom: doc.sellingPlaceFrom || '',
    sellingZoneCity: doc.sellingZoneCity || '',
    productCategory: doc.productCategory || '',
    monthlyEstimatedPurchase: doc.monthlyEstimatedPurchase,
    amountPaidInr: doc.amountPaidInr,
    paymentId: doc.payment?.razorpayPaymentId || '',
    paidAt: doc.payment?.paidAt || null
  };
}

function adminPaidRequestBodies(snap) {
  const adminUrl = buildAdminRequestsUrl();
  const rows = [
    ['Name', snap.fullName],
    ['Email', snap.email],
    ['Phone', snap.phone],
    ['WhatsApp', snap.whatsappNumber],
    ['Business', snap.businessName || '—'],
    ['Selling from', snap.sellingPlaceFrom || '—'],
    ['City / zone', snap.sellingZoneCity || '—'],
    ['Category', snap.productCategory || '—'],
    ['Monthly estimate', formatInr(snap.monthlyEstimatedPurchase)],
    ['Amount paid', formatInr(snap.amountPaidInr)],
    ['Paid at', formatIst(snap.paidAt)],
    ['Payment id', snap.paymentId || '—'],
    ['Application number', snap.applicationNumber || snap.id]
  ];
  const text = [
    'A dropshipper registration payment was verified and is waiting for admin approval.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Review requests: ${adminUrl}`
  ].join('\n');
  const htmlRows = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 0;color:#777;width:180px;">${escapeHtml(k)}</td><td style="padding:6px 0;">${escapeHtml(v)}</td></tr>`
    )
    .join('');
  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:24px;border:1px solid #eee;border-radius:10px;">
  <h2 style="margin:0 0 12px 0;color:#1a1a1a;font-size:20px;">New dropshipper request</h2>
  <p style="color:#555;line-height:1.6;margin:0 0 16px 0;">Payment is verified. This application is pending admin approval.</p>
  <table style="width:100%;border-collapse:collapse;margin:0 0 16px 0;font-size:14px;color:#333;">${htmlRows}</table>
  <p style="margin:16px 0 0 0;"><a href="${escapeHtml(adminUrl)}" style="color:#1d4ed8;">Open dropshipper requests</a></p>
</div>`.trim();
  return {
    subject: `Dropshipper request pending approval — ${snap.fullName || snap.email || snap.id}`,
    text,
    html
  };
}

function applicantApprovedBodies({ snap, activateUrl }) {
  const steps =
    'Open the activate page, enter your registered email or phone, request an OTP, then set your password.';
  const text = [
    `Hi ${snap.fullName || 'Partner'},`,
    '',
    'Your Offer Wale Baba dropshipper request has been accepted.',
    '',
    `Activate your account here: ${activateUrl}`,
    '',
    steps,
    '',
    'After activation, log in with your email and the password you set.',
    '',
    '— Offer Wale Baba'
  ].join('\n');
  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:24px;border:1px solid #eee;border-radius:10px;">
  <h2 style="margin:0 0 12px 0;color:#1a1a1a;font-size:20px;">Your dropshipper request is accepted</h2>
  <p style="color:#555;line-height:1.6;margin:0 0 16px 0;">Hi ${escapeHtml(snap.fullName || 'Partner')}, your Offer Wale Baba dropshipper application has been approved.</p>
  <p style="margin:0 0 16px 0;"><a href="${escapeHtml(activateUrl)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;">Activate account and set password</a></p>
  <p style="color:#555;line-height:1.6;margin:0 0 16px 0;word-break:break-all;">If the button does not work, open this link:<br/>${escapeHtml(activateUrl)}</p>
  <p style="color:#555;line-height:1.6;margin:0 0 16px 0;">${escapeHtml(steps)}</p>
  <p style="color:#666;margin:16px 0 0 0;">After activation, log in with your email and the password you set.</p>
</div>`.trim();
  return {
    subject: 'Your dropshipper request is accepted — Offer Wale Baba',
    text,
    html
  };
}

const CLAIM_STALE_MS = 2 * 60 * 1000;

async function claimEmailSend(requestId, sentField, claimedField, extraFilter) {
  if (!mongoose.Types.ObjectId.isValid(String(requestId || ''))) return null;
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS);
  return DropshipperRegistrationRequest.findOneAndUpdate(
    {
      _id: requestId,
      [sentField]: null,
      $or: [{ [claimedField]: null }, { [claimedField]: { $lt: staleBefore } }],
      ...extraFilter
    },
    { $set: { [claimedField]: new Date() } },
    { new: true }
  );
}

async function markEmailSent(requestId, sentField, claimedField) {
  await DropshipperRegistrationRequest.updateOne(
    { _id: requestId },
    { $set: { [sentField]: new Date(), [claimedField]: null } }
  );
}

async function releaseEmailClaim(requestId, claimedField) {
  await DropshipperRegistrationRequest.updateOne(
    { _id: requestId },
    { $set: { [claimedField]: null } }
  );
}

async function sendAdminPaidRequestEmail(doc) {
  const to = resolveDropshipperNotifyEmail();
  if (!isValidEmail(to)) {
    const err = new Error('Dropshipper notify inbox is invalid');
    err.code = 'NOTIFY_EMAIL_INVALID';
    throw err;
  }
  const snap = requestSnapshot(doc);
  const bodies = adminPaidRequestBodies(snap);
  await sendMail({
    to,
    replyTo: isValidEmail(snap.email) ? snap.email : undefined,
    subject: bodies.subject,
    text: bodies.text,
    html: bodies.html
  });
  logger.info('[dropshipperEmail] admin paid-request notify sent', {
    requestId: snap.id,
    to
  });
}

async function sendApplicantApprovedEmail({ request }) {
  const snap = requestSnapshot(request);
  if (!isValidEmail(snap.email)) {
    const err = new Error('Applicant email is invalid');
    err.code = 'APPLICANT_EMAIL_INVALID';
    throw err;
  }
  const notifyInbox = resolveDropshipperNotifyEmail();
  if (snap.email === notifyInbox) {
    logger.warn('[dropshipperEmail] applicant email matches admin inbox; still sending partner mail to applicant', {
      requestId: snap.id
    });
  }
  const activateUrl = buildDropshipperActivateUrl({ email: snap.email, phone: snap.phone });
  const bodies = applicantApprovedBodies({ snap, activateUrl });
  await sendMail({
    to: snap.email,
    subject: bodies.subject,
    text: bodies.text,
    html: bodies.html
  });
  logger.info('[dropshipperEmail] applicant approval mail sent', {
    requestId: snap.id
  });
}

async function processAdminPaidRequestEmail(requestId) {
  const existing = await DropshipperRegistrationRequest.findById(requestId).lean();
  if (!existing) return;
  if (existing.payment?.status !== 'paid') return;
  if (existing.status !== 'pending_admin') return;
  if (existing.adminPaidRequestEmailSentAt) return;

  const doc = await claimEmailSend(
    requestId,
    'adminPaidRequestEmailSentAt',
    'adminPaidRequestEmailClaimedAt',
    {
      status: 'pending_admin',
      'payment.status': 'paid'
    }
  );
  if (!doc) return;

  try {
    await sendWithRetry('admin paid-request notify', () => sendAdminPaidRequestEmail(doc));
    await markEmailSent(doc._id, 'adminPaidRequestEmailSentAt', 'adminPaidRequestEmailClaimedAt');
  } catch (err) {
    try {
      await releaseEmailClaim(doc._id, 'adminPaidRequestEmailClaimedAt');
    } catch (releaseErr) {
      logger.error('[dropshipperEmail] failed to release admin notify claim', {
        requestId: String(doc._id),
        message: releaseErr?.message || String(releaseErr)
      });
    }
    throw err;
  }
}

async function processApplicantApprovedEmail({ requestId }) {
  const existing = await DropshipperRegistrationRequest.findById(requestId).lean();
  if (!existing) return;
  if (!['pending_otp', 'active'].includes(existing.status)) return;
  if (existing.applicantApprovedEmailSentAt) return;

  const doc = await claimEmailSend(
    requestId,
    'applicantApprovedEmailSentAt',
    'applicantApprovedEmailClaimedAt',
    { status: { $in: ['pending_otp', 'active'] } }
  );
  if (!doc) return;

  try {
    await sendWithRetry('applicant approval mail', () => sendApplicantApprovedEmail({ request: doc }));
    await markEmailSent(doc._id, 'applicantApprovedEmailSentAt', 'applicantApprovedEmailClaimedAt');
  } catch (err) {
    try {
      await releaseEmailClaim(doc._id, 'applicantApprovedEmailClaimedAt');
    } catch (releaseErr) {
      logger.error('[dropshipperEmail] failed to release applicant approval claim', {
        requestId: String(doc._id),
        message: releaseErr?.message || String(releaseErr)
      });
    }
    throw err;
  }
}

function enqueueSafe(label, work) {
  setImmediate(() => {
    Promise.resolve()
      .then(work)
      .catch((err) => {
        logger.error(`[dropshipperEmail] ${label} failed`, {
          code: err?.code,
          message: err?.message || String(err)
        });
      });
  });
}

function enqueueAdminPaidRequestEmail(requestId) {
  const id = String(requestId || '').trim();
  if (!id) return;
  enqueueSafe('admin paid-request notify', () => processAdminPaidRequestEmail(id));
}

function enqueueApplicantApprovedEmail({ requestId } = {}) {
  const id = String(requestId || '').trim();
  if (!id) return;
  enqueueSafe('applicant approval mail', () => processApplicantApprovedEmail({ requestId: id }));
}

module.exports = {
  DEFAULT_NOTIFY_EMAIL,
  resolveDropshipperNotifyEmail,
  resolveDropshipperPortalOrigin,
  buildDropshipperActivateUrl,
  buildAdminRequestsUrl,
  enqueueAdminPaidRequestEmail,
  enqueueApplicantApprovedEmail
};
