const express = require('express');
const router = express.Router();
const { addAddress, getAddresses, updateAddress, deleteAddress } = require('../controllers/address.controller');
const { verifyToken } = require('../middlewares/auth.middleware');
const { limiters } = require('../middlewares/rate-limiter.middleware');

/**
 * Address GET uses accountRead; mutations use write.
 * Limiters AFTER verifyToken for per-user buckets.
 * Do not remount a blanket /api/addresses write limiter in server.js.
 */

router.post('/', verifyToken, limiters.write, addAddress);
router.get('/', verifyToken, limiters.accountRead, getAddresses);
router.put('/:id', verifyToken, limiters.write, updateAddress);
router.delete('/:id', verifyToken, limiters.write, deleteAddress);

module.exports = router;
