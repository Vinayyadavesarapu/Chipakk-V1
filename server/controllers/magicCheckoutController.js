const magicCheckoutService = require('../services/magicCheckoutService');
const whatsappConsentService = require('../services/whatsappConsentService');
const { pool } = require('../config/database');
const { sendSuccess, sendError } = require('../utils/responseHandler');

const enforceMarshansStore = (req, res) => {
  const sid = req.storeId ? parseInt(req.storeId, 10) : 2;
  if (sid !== 2) {
    sendError(res, 'This checkout endpoint is restricted exclusively to THE MARSHANS (Store 2).', 403);
    return false;
  }
  return true;
};

/**
 * Public Guest/Auth Shiprocket Quote & COD Eligibility Endpoint
 * POST /api/marshans/shipping/quote
 */
const quoteDeliveryHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const {
      pincode,
      state = '',
      items,
      custom_forge_items,
      subtotal_paise,
      weight_grams,
      allow_cod = true
    } = req.body || {};

    const cleanPin = String(pincode || '').trim();
    if (!/^\d{6}$/.test(cleanPin)) {
      return sendError(res, 'A valid 6-digit PIN code is required.', 400);
    }

    let resolvedSubtotal = Math.max(0, parseInt(subtotal_paise, 10) || 0);
    let resolvedWeight = Math.max(100, parseInt(weight_grams, 10) || 500);
    let resolvedDims = null;
    let codAllowedByItems = Boolean(allow_cod);
    let codDenyReason = null;

    if ((Array.isArray(items) && items.length > 0) || (Array.isArray(custom_forge_items) && custom_forge_items.length > 0)) {
      try {
        const snap = await magicCheckoutService.resolveStore2ItemsSnapshot({
          items,
          customForgeItems: custom_forge_items,
          firebaseUser: req.user || null,
          guestSessionId: req.headers['x-session-id'] || null
        });
        resolvedSubtotal = snap.subtotal_paise;
        resolvedWeight = snap.total_weight_grams;
        resolvedDims = snap.package_dimensions_cm;
        codAllowedByItems = Boolean(allow_cod && snap.cod_eligible);
        codDenyReason = snap.cod_unavailable_reason || null;
      } catch (snapErr) {
        if (snapErr.statusCode && snapErr.statusCode >= 400 && snapErr.statusCode < 500) {
          return sendError(res, snapErr.message, snapErr.statusCode);
        }
        console.warn('[Marshans Quote Warning] DB snapshot unavailable; using payload item metadata for Shiprocket quote:', snapErr.message || snapErr.code || 'unknown');
        const fallbackSnap = magicCheckoutService.resolveQuoteMetadataFromPayload({
          items,
          customForgeItems: custom_forge_items,
          subtotalPaise: resolvedSubtotal,
          weightGrams: resolvedWeight,
          allowCod: Boolean(allow_cod)
        });
        resolvedSubtotal = fallbackSnap.subtotal_paise;
        resolvedWeight = fallbackSnap.total_weight_grams;
        resolvedDims = fallbackSnap.package_dimensions_cm;
        codAllowedByItems = fallbackSnap.cod_eligible;
        codDenyReason = fallbackSnap.cod_unavailable_reason;
      }
    }

    const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
      deliveryPincode: cleanPin,
      region: state,
      subtotalPaise: resolvedSubtotal,
      weightGrams: resolvedWeight,
      dimensionsCm: resolvedDims,
      allowCod: codAllowedByItems,
      codUnavailableReason: codDenyReason
    });

    if (!quote.available) {
      return res.status(503).json({
        success: false,
        error: {
          message: quote.message || 'Shipping serviceability is temporarily unavailable. Please try again later.',
          statusCode: 503
        },
        data: {
          available: false,
          pincode: cleanPin,
          serviceable: false,
          shipping_fee_paise: 0,
          shipping_fee_rupees: 0,
          cod_available: false,
          cod_fee_paise: 0,
          cod_fee_rupees: 0,
          cod_unavailable_reason: null,
          cod_max_amount_rupees: null,
          courier_name: null,
          etd: null,
          rate_source: quote.rate_source,
          configured: quote.configured
        },
        timestamp: new Date().toISOString()
      });
    }

    return sendSuccess(res, {
      available: true,
      pincode: cleanPin,
      serviceable: quote.serviceable,
      shipping_fee_paise: quote.shipping_fee_paise,
      shipping_fee_rupees: Math.round(quote.shipping_fee_paise / 100),
      cod_available: quote.cod_available,
      cod_fee_paise: quote.cod_fee_paise,
      cod_fee_rupees: Math.round(quote.cod_fee_paise / 100),
      cod_unavailable_reason: quote.cod_unavailable_reason || null,
      cod_max_amount_rupees: quote.cod_max_amount_rupees || null,
      courier_name: quote.courier_name || null,
      etd: quote.etd || null,
      rate_source: quote.rate_source,
      configured: quote.configured
    }, quote.serviceable ? 'Delivery rate calculated successfully' : `Delivery is not available for PIN code ${cleanPin}.`);
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

/**
 * Create Razorpay Magic Checkout Session + Item-Only Razorpay Order
 * POST /api/marshans/checkout/magic-order
 */
const createMagicOrderHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const guestSessionId = req.headers['x-session-id'] || req.body?.guest_session_id || null;
    const data = await magicCheckoutService.createMagicCheckoutSession({
      payload: req.body || {},
      firebaseUser: req.user || null,
      guestSessionId
    });
    return sendSuccess(res, data, 'Magic Checkout session initialized successfully', 201);
  } catch (err) {
    if (err.statusCode || err.status) return sendError(res, err.message, err.statusCode || err.status);
    return next(err);
  }
};

/**
 * Verify & Finalize Razorpay Magic Checkout Prepaid Order
 * POST /api/marshans/checkout/magic-verify
 */
const verifyMagicOrderHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return sendError(res, 'Missing Razorpay payment confirmation parameters.', 400);
    }

    const result = await magicCheckoutService.finalizeMagicCheckoutOrder({
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      paymentMode: 'ONLINE',
      source: 'frontend_verify'
    });

    if (!result.found) {
      return sendError(res, 'Checkout session not found or expired.', 404);
    }
    return sendSuccess(res, result, 'Order verified and confirmed');
  } catch (err) {
    if (err.statusCode || err.status) return sendError(res, err.message, err.statusCode || err.status);
    return next(err);
  }
};

/**
 * Create Direct Store 2 Order (Guest or Authenticated, Prepaid or COD)
 * POST /api/marshans/checkout/order
 */
const createDirectOrderHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const guestSessionId = req.headers['x-session-id'] || req.body?.guest_session_id || null;
    const order = await magicCheckoutService.createStore2DirectOrder({
      payload: req.body || {},
      firebaseUser: req.user || null,
      guestSessionId
    });
    return sendSuccess(res, order, 'Order created successfully', 201);
  } catch (err) {
    if (err.statusCode || err.status) return sendError(res, err.message, err.statusCode || err.status);
    return next(err);
  }
};

/**
 * Create Razorpay Payment for Direct Store 2 Order (Guest token OR Firebase token)
 * POST /api/marshans/checkout/payment/create
 */
const initiateDirectPaymentHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const { order_id, guest_order_token } = req.body || {};
    const result = await magicCheckoutService.initiateStore2DirectPayment({
      orderId: order_id,
      firebaseUser: req.user || null,
      guestOrderToken: guest_order_token || req.headers['x-guest-order-token'] || null
    });
    return sendSuccess(res, result, 'Gateway order initialized');
  } catch (err) {
    if (err.statusCode || err.status) return sendError(res, err.message, err.statusCode || err.status);
    return next(err);
  }
};

/**
 * Verify Razorpay Payment for Direct Store 2 Order (Guest token OR Firebase token)
 * POST /api/marshans/checkout/payment/verify
 */
const verifyDirectPaymentHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const {
      order_id,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      guest_order_token
    } = req.body || {};

    const result = await magicCheckoutService.verifyStore2DirectPayment({
      orderId: order_id,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      firebaseUser: req.user || null,
      guestOrderToken: guest_order_token || req.headers['x-guest-order-token'] || null
    });
    return sendSuccess(res, result, 'Payment verified successfully');
  } catch (err) {
    if (err.statusCode || err.status) return sendError(res, err.message, err.statusCode || err.status);
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// Razorpay S2S Magic Checkout Callbacks (RAW JSON contract, NO {success,data} wrapper)
// ---------------------------------------------------------------------------

/**
 * POST /api/razorpay/magic/promotions/list
 */
const magicGetPromotionsHandler = async (req, res, next) => {
  try {
    const result = await magicCheckoutService.getMagicPromotions(req.body || {});
    return res.status(200).json(result);
  } catch (err) {
    console.error('[Magic Checkout Get Promotions Error]', err.message);
    return res.status(200).json({ promotions: [] });
  }
};

/**
 * POST /api/razorpay/magic/promotions/apply
 */
const magicApplyPromotionHandler = async (req, res, next) => {
  try {
    const result = await magicCheckoutService.applyMagicPromotion(req.body || {});
    if (!result.valid) {
      return res.status(400).json({ failure_reason: result.failure_reason || 'Promotion code is invalid.' });
    }
    return res.status(200).json({ promotion: result.promotion });
  } catch (err) {
    console.error('[Magic Checkout Apply Promotion Error]', err.message);
    return res.status(400).json({ failure_reason: 'Unable to validate promotion code at this moment.' });
  }
};

/**
 * POST /api/razorpay/magic/shipping-info
 */
const magicShippingInfoHandler = async (req, res, next) => {
  try {
    const result = await magicCheckoutService.getMagicShippingInfo(req.body || {});
    return res.status(200).json(result);
  } catch (err) {
    console.error('[Magic Checkout Shipping Info Error]', err.message);
    return next(err);
  }
};

/**
 * Inbound Shiprocket Tracking Webhook (x-api-key header verified)
 * POST /api/shiprocket/webhook         (Store 2: THE MARSHANS)
 * POST /api/shiprocket/chipakk-webhook (Store 1: CHIPAKK)
 */
const respondWebhookOutcome = (res, result) => {
  if (result?.quarantined || result?.rejected) {
    return res.status(422).json({ success: false, ...result });
  }
  return res.status(200).json({ success: true, ...result });
};

const respondWebhookError = (res, next, err) => {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.quarantined ? { quarantined: true } : {})
    });
  }
  return next(err);
};

const shiprocketWebhookHandler = async (req, res, next) => {
  try {
    const headerToken = req.headers['x-api-key'] || req.headers['x-shiprocket-signature'] || '';
    const result = await magicCheckoutService.handleShiprocketWebhook(req.body || {}, String(headerToken), 2);
    return respondWebhookOutcome(res, result);
  } catch (err) {
    return respondWebhookError(res, next, err);
  }
};

const chipakkShiprocketWebhookHandler = async (req, res, next) => {
  try {
    const headerToken = req.headers['x-api-key'] || req.headers['x-shiprocket-signature'] || '';
    const result = await magicCheckoutService.handleShiprocketWebhook(req.body || {}, String(headerToken), 1);
    return respondWebhookOutcome(res, result);
  } catch (err) {
    return respondWebhookError(res, next, err);
  }
};

/**
 * Neutral Inbound Logistics Tracking Webhook (Store-isolated across Store 1 & Store 2)
 * POST /api/logistics/webhook
 */
const neutralLogisticsWebhookHandler = async (req, res, next) => {
  try {
    const headerToken = req.headers['x-api-key'] || req.headers['x-shiprocket-signature'] || '';
    const result = await magicCheckoutService.handleNeutralLogisticsWebhook(req.body || {}, String(headerToken));
    return respondWebhookOutcome(res, result);
  } catch (err) {
    return respondWebhookError(res, next, err);
  }
};

/**
 * Retrieve Order Confirmation safely for Auth Owner or Guest Confirmation Token
 * GET /api/marshans/checkout/order/:orderNumber
 */
const getCheckoutConfirmationOrderHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const guestToken = req.headers['x-guest-order-token'] || req.query?.guestToken || null;
    const order = await magicCheckoutService.getCheckoutConfirmationOrder({
      orderNumber: req.params.orderNumber,
      firebaseUser: req.user || null,
      guestOrderToken: guestToken
    });
    if (!order) {
      return sendError(res, 'Order not found.', 404);
    }
    return sendSuccess(res, order, 'Order confirmation retrieved');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

/**
 * Guest & Public Store 2 Order Tracking Lookup
 * POST /api/marshans/orders/track
 */
const trackGuestOrderHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const { order_number, orderNumber, contact, guest_order_token, guestOrderToken } = req.body || {};
    const tokenHeader = req.headers['x-guest-order-token'] || guest_order_token || guestOrderToken || null;
    const order = await magicCheckoutService.trackStore2GuestOrder({
      orderNumber: order_number || orderNumber || '',
      guestOrderToken: tokenHeader,
      firebaseUser: req.user || null
    });
    if (!order) {
      return sendError(res, 'Order not found for Store 2 (THE MARSHANS). Check your order number.', 404);
    }
    return sendSuccess(res, order, 'Order tracking details retrieved');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

/**
 * Store 2 Guest/Order-Verified WhatsApp Opt-Out
 * POST /api/marshans/whatsapp/opt-out
 */
const guestWhatsAppOptOutHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    const { order_number, orderNumber, guest_order_token, guestOrderToken } = req.body || {};
    const tokenHeader = req.headers['x-guest-order-token'] || guest_order_token || guestOrderToken || null;
    const result = await magicCheckoutService.optOutStore2GuestOrder({
      orderNumber: order_number || orderNumber || '',
      guestOrderToken: tokenHeader,
      firebaseUser: req.user || null
    });
    if (!result) {
      return sendError(res, 'Order not found for Store 2 (THE MARSHANS).', 404);
    }
    return sendSuccess(res, result, 'WhatsApp notifications have been opted out for your number.');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

/**
 * Store 2 Authenticated Customer WhatsApp Preference Lookup
 * GET /api/marshans/whatsapp/preferences
 */
const getCustomerWhatsAppPrefHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to view WhatsApp notification preferences.', 401);
    }
    const [uRows] = await pool.execute(
      'SELECT id, phone FROM users WHERE firebase_uid = ? LIMIT 1',
      [req.user.uid]
    );
    const phone = uRows?.[0]?.phone || req.user.phoneNumber || null;
    if (!phone) {
      return sendSuccess(res, { phone_available: false, opted_out: false }, 'No mobile number found on profile');
    }
    const pref = await whatsappConsentService.getPhonePreference({ phone });
    return sendSuccess(res, {
      phone_available: pref.phone_valid,
      masked_phone: pref.phone_normalized ? `${pref.phone_normalized.slice(0, 4)}****${pref.phone_normalized.slice(-2)}` : null,
      opted_out: Boolean(pref.opted_out),
      opted_out_at: pref.opted_out_at || null
    }, 'WhatsApp preference retrieved');
  } catch (err) {
    return next(err);
  }
};

/**
 * Store 2 Authenticated Customer WhatsApp Preference Update
 * PUT /api/marshans/whatsapp/preferences
 */
const updateCustomerWhatsAppPrefHandler = async (req, res, next) => {
  try {
    if (!enforceMarshansStore(req, res)) return;
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to update WhatsApp notification preferences.', 401);
    }
    const { opted_out } = req.body || {};
    if (typeof opted_out !== 'boolean') {
      return sendError(res, 'Boolean opted_out field is required.', 400);
    }
    const [uRows] = await pool.execute(
      'SELECT id, phone FROM users WHERE firebase_uid = ? LIMIT 1',
      [req.user.uid]
    );
    const customerId = uRows?.[0]?.id || null;
    const phone = uRows?.[0]?.phone || req.user.phoneNumber || null;
    if (!phone) {
      return sendError(res, 'No verified mobile number found on your customer profile.', 400);
    }
    const result = await whatsappConsentService.updateCustomerPreference({
      phone,
      optedOut: opted_out,
      customerId,
      source: 'customer_account_pref'
    });
    if (!result.ok) {
      const code = result.reason === 'CONSENT_TABLES_UNAVAILABLE' ? 503 : 400;
      return sendError(res, `Unable to update WhatsApp preference (${result.reason}).`, code);
    }
    return sendSuccess(res, {
      opted_out,
      outcome: result.outcome,
      masked_phone: `${result.phone.slice(0, 4)}****${result.phone.slice(-2)}`
    }, opted_out ? 'Opted out of WhatsApp notifications' : 'WhatsApp preference updated');
  } catch (err) {
    return next(err);
  }
};

module.exports = {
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
};
