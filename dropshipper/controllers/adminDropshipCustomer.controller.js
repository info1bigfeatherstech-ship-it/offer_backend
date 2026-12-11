'use strict';

const dropshipCustomerService = require('../services/dropshipCustomer.service');
const logger = require('../../utils/logger');

function respondError(res, statusCode, code, message) {
  return res.status(statusCode).json({ success: false, code, message });
}

/**
 * GET /api/admin/dropshipper/accounts/:id/customers
 * Admin can list customers for one partner only (scoped by :id).
 */
exports.listPartnerCustomers = async (req, res) => {
  try {
    const data = await dropshipCustomerService.listCustomers(req.params.id, {
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q || req.query.search
    });
    return res.json({ success: true, dropshipperId: String(req.params.id), ...data });
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) {
      logger.error('[adminDropshipCustomer] list failed', { message: err?.message });
    }
    return respondError(
      res,
      status,
      err?.code || 'DROPSHIP_CUSTOMERS_FAILED',
      err?.message || 'Could not load customers'
    );
  }
};

/**
 * GET /api/admin/dropshipper/customers
 * Cross-partner customer CRM. Optional ?dropshipperId= to scope one partner.
 */
exports.listCustomers = async (req, res) => {
  try {
    const data = await dropshipCustomerService.listAdminCustomers({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q || req.query.search,
      dropshipperId: req.query.dropshipperId || req.query.partnerId || undefined
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) {
      logger.error('[adminDropshipCustomer] cross-list failed', { message: err?.message });
    }
    return respondError(
      res,
      status,
      err?.code || 'DROPSHIP_CUSTOMERS_FAILED',
      err?.message || 'Could not load customers'
    );
  }
};
