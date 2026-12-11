const User = require('../models/User');
const CreditPointLedger = require('../models/CreditPointLedger');
const creditPointsService = require('../services/creditPoints.service');
const logger = require('../utils/logger');

function handleError(res, err, fallbackCode, fallbackMessage) {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || fallbackCode,
      message: err.message,
      ...(err.details ? { details: err.details } : {})
    });
  }
  logger.error(`[creditPoints.controller] ${fallbackCode}`, {
    message: err?.message,
    stack: err?.stack
  });
  return res.status(500).json({
    success: false,
    code: fallbackCode,
    message: fallbackMessage
  });
}

/**
 * GET /api/credit-points/me
 */
exports.getMyCreditPoints = async (req, res) => {
  try {
    const userId = req.userId;
    await creditPointsService.ensureUserCreditBalanceSynced(userId);

    const userDoc = await User.findById(userId).select('creditPoints').lean();
    const balance = Math.max(0, Math.floor(Number(userDoc?.creditPoints?.balance || 0)));
    const lifetimeEarned = Math.max(0, Math.floor(Number(userDoc?.creditPoints?.lifetimeEarned || 0)));
    const lifetimeRedeemed = Math.max(
      0,
      Math.floor(Number(userDoc?.creditPoints?.lifetimeRedeemed || 0))
    );

    return res.json({
      success: true,
      code: 'CREDIT_POINTS_ME_OK',
      points: {
        balance,
        lifetimeEarned,
        lifetimeRedeemed,
        approxInr: balance,
        rupeePerPoint: 1,
        canRedeem: balance > 0
      }
    });
  } catch (err) {
    return handleError(res, err, 'CREDIT_POINTS_ME_FAILED', 'Failed to load credit points wallet');
  }
};

/**
 * GET /api/credit-points/me/ledger?page=1&limit=20
 */
exports.getMyLedger = async (req, res) => {
  try {
    const userId = req.userId;
    const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query?.limit) || 20)));
    const skip = (page - 1) * limit;

    const filter = { userId };

    const [rows, total] = await Promise.all([
      CreditPointLedger.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CreditPointLedger.countDocuments(filter)
    ]);

    const entries = rows.map((row) => ({
      _id: row._id,
      type: row.type,
      points: row.points,
      balanceAfter: row.balanceAfter,
      orderId: row.orderId,
      rupeeValue: row.rupeeValue,
      note: row.note,
      createdAt: row.createdAt
    }));

    return res.json({
      success: true,
      code: 'CREDIT_POINTS_LEDGER_OK',
      entries,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1
      }
    });
  } catch (err) {
    return handleError(res, err, 'CREDIT_POINTS_LEDGER_FAILED', 'Failed to load credit points history');
  }
};
