'use strict';

const dropshipOrderService = require('../services/dropshipOrder.service');
const dropshipAnalyticsService = require('../services/dropshipAnalytics.service');
const logger = require('../../utils/logger');

function respondError(res, statusCode, code, message) {
  return res.status(statusCode).json({ success: false, code, message });
}

/** GET /api/admin/dropshipper/analytics — per-partner order & sales rollup */
exports.getAnalytics = async (req, res) => {
  try {
    const data = await dropshipAnalyticsService.getDropshipPartnerAnalytics({
      from: req.query.from,
      to: req.query.to,
      q: req.query.q || req.query.search,
      limit: req.query.limit
    });
    return res.json({ success: true, data });
  } catch (err) {
    logger.error('[adminDropshipOrder] analytics failed', { message: err?.message });
    return respondError(
      res,
      500,
      'DROPSHIP_ANALYTICS_FAILED',
      err?.message || 'Analytics failed'
    );
  }
};

/**
 * GET /api/admin/dropshipper/accounts/:id/analytics
 * Single partner profile + stats + paginated orders (storefront=dropship only).
 */
exports.getPartnerDetail = async (req, res) => {
  try {
    const data = await dropshipAnalyticsService.getDropshipPartnerDetail(req.params.id, {
      from: req.query.from,
      to: req.query.to,
      page: req.query.page,
      limit: req.query.limit,
      orderStatus: req.query.orderStatus,
      q: req.query.q || req.query.search
    });
    return res.json({ success: true, data });
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) {
      logger.error('[adminDropshipOrder] partner detail failed', { message: err?.message });
    }
    return respondError(
      res,
      status,
      err?.code || 'DROPSHIP_PARTNER_DETAIL_FAILED',
      err?.message || 'Partner detail failed'
    );
  }
};

exports.listOrders = async (req, res) => {
  try {
    const result = await dropshipOrderService.listAdminDropshipOrders({
      page: req.query.page,
      limit: req.query.limit,
      ref: req.query.ref || req.query.dropshipRef,
      q: req.query.q || req.query.search,
      paymentStatus: req.query.paymentStatus,
      orderStatus: req.query.orderStatus,
      dropshipperId: req.query.dropshipperId,
      from: req.query.from,
      to: req.query.to
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) {
      logger.error('[adminDropshipOrder] list failed', { message: err?.message });
    }
    return respondError(
      res,
      status,
      err?.code || 'DROPSHIP_ORDER_LIST_FAILED',
      err?.message || 'List failed'
    );
  }
};

exports.getOrder = async (req, res) => {
  try {
    const order = await dropshipOrderService.getAdminDropshipOrder(req.params.orderId);
    if (!order) {
      return respondError(res, 404, 'ORDER_NOT_FOUND', 'Dropship order not found');
    }
    return res.json({
      success: true,
      order: dropshipOrderService.serializeDropshipOrder(order)
    });
  } catch (err) {
    logger.error('[adminDropshipOrder] get failed', { message: err?.message });
    return respondError(res, 500, 'DROPSHIP_ORDER_GET_FAILED', err?.message || 'Get failed');
  }
};
