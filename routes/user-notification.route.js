const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');
const {
  getUnreadCount,
  listNotifications,
  markAsRead,
  markAllAsRead
} = require('../controllers/user-notification.controller');

/**
 * Reads (unread-count / list) use accountRead; mark-read mutations use write.
 * Limiters sit AFTER verifyToken so buckets are per userId.
 * Do not remount a blanket /api/notifications write limiter in server.js.
 */

router.use(verifyToken);

router.get('/unread-count', limiters.accountRead, getUnreadCount);
router.get('/', limiters.accountRead, listNotifications);
router.patch('/read-all', limiters.write, markAllAsRead);
router.patch('/:id/read', limiters.write, markAsRead);

module.exports = router;
