const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const { uploadReviewImages } = require('../middlewares/upload.middleware');
const {
  getMyReviewForProduct,
  getReviewEligibilityForProduct,
  getReviewableItemsForOrder,
  createCustomerReview,
  updateCustomerReview,
  deleteCustomerReview
} = require('../controllers/product-review.controller');

/**
 * Review eligibility / list reads use accountRead; create/update/delete use write.
 * Limiters AFTER verifyToken for per-user buckets.
 * Do not remount a blanket /api/product-reviews write limiter in server.js.
 */

router.get(
  '/eligibility/:productId',
  verifyToken,
  limiters.accountRead,
  getReviewEligibilityForProduct
);
router.get(
  '/order/:orderId/items',
  verifyToken,
  limiters.accountRead,
  getReviewableItemsForOrder
);
router.get('/mine/:productId', verifyToken, limiters.accountRead, getMyReviewForProduct);
router.post('/', verifyToken, limiters.write, uploadReviewImages, createCustomerReview);
router.put('/:id', verifyToken, limiters.write, uploadReviewImages, updateCustomerReview);
router.delete('/:id', verifyToken, limiters.write, deleteCustomerReview);

module.exports = router;
