const express = require('express');
const router = express.Router();
const wishlistController = require('../controllers/wishlist.controller');
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const {
  resolveStorefrontMiddleware,
  requireWholesaleUserForWholesaleStorefront
} = require('../middlewares/storefront.middleware');

/**
 * Wishlist GET uses accountRead; mutations use write.
 * Limiters AFTER verifyToken for per-user buckets.
 * Do not remount a blanket /api/wishlist write limiter in server.js.
 */

router.get(
  '/',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.accountRead,
  wishlistController.getWishlist
);

router.post(
  '/add',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.addToWishlist
);

router.delete(
  '/remove/:productSlug',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.removeFromWishlist
);

router.post(
  '/merge',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.mergeWishlist
);

router.delete(
  '/remove-bulk',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.removeBulkFromWishlist
);

router.delete(
  '/clear',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.clearWishlist
);

router.post(
  '/move-to-cart',
  resolveStorefrontMiddleware,
  verifyToken,
  requireWholesaleUserForWholesaleStorefront,
  limiters.write,
  wishlistController.moveToCart
);

module.exports = router;
