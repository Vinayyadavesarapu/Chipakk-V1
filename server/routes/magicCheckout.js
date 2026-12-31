const express = require('express');
const { getAuth } = require('../config/firebase');
const { sendError } = require('../utils/responseHandler');
const {
  quoteDeliveryHandler,
  createMagicOrderHandler,
  verifyMagicOrderHandler,
  createDirectOrderHandler,
  initiateDirectPaymentHandler,
  verifyDirectPaymentHandler,
  getCheckoutConfirmationOrderHandler,
  trackGuestOrderHandler,
  guestWhatsAppOptOutHandler,
  getCustomerWhatsAppPrefHandler,
  updateCustomerWhatsAppPrefHandler,
  magicGetPromotionsHandler,
  magicApplyPromotionHandler,
  magicShippingInfoHandler,
  shiprocketWebhookHandler,
  chipakkShiprocketWebhookHandler,
  neutralLogisticsWebhookHandler
} = require('../controllers/magicCheckoutController');

const marshansRouter = express.Router();
const razorpayMagicRouter = express.Router();
const shiprocketRouter = express.Router();
const logisticsWebhookRouter = express.Router();

/**
 * Optional Firebase authentication middleware for routes that support BOTH
 * authenticated Google customers (token verified) and anonymous guest checkout.
 */
const optionalFirebaseAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split('Bearer ')[1]?.trim();
    if (token) {
      try {
        const auth = getAuth();
        const decoded = await auth.verifyIdToken(token);
        req.user = {
          uid: decoded.uid,
          email: decoded.email || null,
          emailVerified: decoded.email_verified || false,
          name: decoded.name || null,
          phoneNumber: decoded.phone_number || null,
          token: decoded
        };
      } catch (err) {
        return sendError(res, 'Invalid or expired authentication token.', 401);
      }
    }
  }
  return next();
};

// Lightweight in-memory rate limiter for public S2S & guest quote endpoints (zero dependencies)
const createRateLimiter = ({ windowMs = 60000, max = 90 } = {}) => {
  const buckets = new Map();
  return (req, res, next) => {
    const key = `${req.ip || 'unknown'}:${req.path}`;
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (buckets.size > 5000) {
      for (const [k, v] of buckets.entries()) {
        if (now > v.resetAt) buckets.delete(k);
      }
    }
    if (entry.count > max) {
      return res.status(429).json({ success: false, error: 'Too many requests. Please slow down.' });
    }
    return next();
  };
};

const publicQuoteLimiter = createRateLimiter({ windowMs: 60000, max: 90 });
const magicS2SLimiter = createRateLimiter({ windowMs: 60000, max: 180 });

// THE MARSHANS (Store 2) Shipping Quote & Guest/Auth Checkout
marshansRouter.post('/shipping/quote', publicQuoteLimiter, optionalFirebaseAuth, quoteDeliveryHandler);
marshansRouter.post('/checkout/magic-order', optionalFirebaseAuth, createMagicOrderHandler);
marshansRouter.post('/checkout/magic-verify', optionalFirebaseAuth, verifyMagicOrderHandler);
marshansRouter.post('/checkout/order', optionalFirebaseAuth, createDirectOrderHandler);
marshansRouter.get('/checkout/order/:orderNumber', optionalFirebaseAuth, getCheckoutConfirmationOrderHandler);
marshansRouter.post('/orders/track', publicQuoteLimiter, optionalFirebaseAuth, trackGuestOrderHandler);
marshansRouter.post('/whatsapp/opt-out', publicQuoteLimiter, optionalFirebaseAuth, guestWhatsAppOptOutHandler);
marshansRouter.get('/whatsapp/preferences', optionalFirebaseAuth, getCustomerWhatsAppPrefHandler);
marshansRouter.put('/whatsapp/preferences', optionalFirebaseAuth, updateCustomerWhatsAppPrefHandler);
marshansRouter.post('/checkout/payment/create', optionalFirebaseAuth, initiateDirectPaymentHandler);
marshansRouter.post('/checkout/payment/verify', optionalFirebaseAuth, verifyDirectPaymentHandler);

// Razorpay Magic Checkout S2S Callbacks (public unauthenticated by Razorpay contract; rate-limited + session-validated)
razorpayMagicRouter.post('/promotions/list', magicS2SLimiter, magicGetPromotionsHandler);
razorpayMagicRouter.post('/promotions/apply', magicS2SLimiter, magicApplyPromotionHandler);
razorpayMagicRouter.post('/shipping-info', magicS2SLimiter, magicShippingInfoHandler);

// Shiprocket Inbound Webhooks (isolated cryptographic verification per store)
shiprocketRouter.post('/webhook', shiprocketWebhookHandler);
shiprocketRouter.post('/chipakk-webhook', chipakkShiprocketWebhookHandler);
shiprocketRouter.post('/webhook/chipakk', chipakkShiprocketWebhookHandler);

// Neutral Logistics Webhook (/api/logistics/webhook) for shared/per-store carrier integrations
logisticsWebhookRouter.post('/webhook', neutralLogisticsWebhookHandler);

module.exports = {
  marshansRouter,
  razorpayMagicRouter,
  shiprocketRouter,
  logisticsWebhookRouter,
  optionalFirebaseAuth
};
