'use strict';

const dropshipPartnerDashboardService = require('../services/dropshipPartnerDashboard.service');
const dropshipCustomerService = require('../services/dropshipCustomer.service');
const logger = require('../../utils/logger');

function respondError(res, statusCode, code, message) {
  return res.status(statusCode).json({ success: false, code, message });
}

function handleError(res, err, label) {
  const status = err?.statusCode || 500;
  if (status >= 500) {
    logger.error(`[partnerDashboard] ${label}`, { message: err?.message });
  }
  return respondError(
    res,
    status,
    err?.code || 'PARTNER_DASHBOARD_ERROR',
    err?.message || 'Request failed'
  );
}

/** GET /api/dropshipper/me/profile */
exports.getProfile = async (req, res) => {
  try {
    const profile = await dropshipPartnerDashboardService.getPartnerProfile(req.dropshipperId);
    return res.json({ success: true, profile });
  } catch (err) {
    return handleError(res, err, 'profile');
  }
};

/** GET /api/dropshipper/me/analytics */
exports.getAnalytics = async (req, res) => {
  try {
    const data = await dropshipPartnerDashboardService.getPartnerAnalytics(req.dropshipperId, {
      from: req.query.from,
      to: req.query.to
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return handleError(res, err, 'analytics');
  }
};

/** GET /api/dropshipper/customers */
exports.listCustomers = async (req, res) => {
  try {
    const data = await dropshipCustomerService.listCustomers(req.dropshipperId, {
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q || req.query.search
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return handleError(res, err, 'listCustomers');
  }
};

/** GET /api/dropshipper/customers/search?q= */
exports.searchCustomers = async (req, res) => {
  try {
    const data = await dropshipCustomerService.searchCustomers(req.dropshipperId, {
      q: req.query.q || req.query.search,
      limit: req.query.limit
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return handleError(res, err, 'searchCustomers');
  }
};

/** GET /api/dropshipper/customers/:id */
exports.getCustomer = async (req, res) => {
  try {
    const customer = await dropshipCustomerService.getCustomer(
      req.dropshipperId,
      req.params.id
    );
    return res.json({ success: true, customer });
  } catch (err) {
    return handleError(res, err, 'getCustomer');
  }
};
