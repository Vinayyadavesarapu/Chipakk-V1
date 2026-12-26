const express = require('express');
const { verifyFirebaseToken } = require('../middleware/auth');
const { optionalFirebaseAuth } = require('./magicCheckout');
const {
  createCustomerOrderHandler,
  getCustomerOrdersHandler,
  getCustomerOrderByIdHandler,
  getCustomerOrderTrackingHandler,
  checkOrderServiceabilityHandler
} = require('../controllers/orderController');
const { trackOrderPublicOrGuestHandler } = require('../controllers/fulfillmentController');
const { getCustomerInvoiceHandler } = require('../controllers/taxController');

const router = express.Router();

// Lightweight public tracking rate limiter (60 req/min/IP)
const guestTrackBuckets = new Map();
const guestTrackLimiter = (req, res, next) => {
  const key = req.ip || 'unknown';
  const now = Date.now();
  let bucket = guestTrackBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60000 };
    guestTrackBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (guestTrackBuckets.size > 5000) {
    for (const [k, v] of guestTrackBuckets.entries()) {
      if (now > v.resetAt) guestTrackBuckets.delete(k);
    }
  }
  if (bucket.count > 60) {
    return res.status(429).json({ success: false, error: 'Too many tracking requests. Please slow down.' });
  }
  return next();
};

// Public / Guest OR Authenticated Order Tracking Lookup (Store 1 & Store 2 isolated)
router.post('/track', guestTrackLimiter, optionalFirebaseAuth, trackOrderPublicOrGuestHandler);

// Require authenticated customer session for all remaining customer order routes
router.use(verifyFirebaseToken);

// Customer Orders API
router.post('/', createCustomerOrderHandler);
router.post('/serviceability', checkOrderServiceabilityHandler);
router.get('/', getCustomerOrdersHandler);
router.get('/:id', getCustomerOrderByIdHandler);
router.get('/:id/tracking', getCustomerOrderTrackingHandler);
router.get('/:id/invoice', getCustomerInvoiceHandler);

module.exports = router;
