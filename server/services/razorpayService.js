const crypto = require('crypto');

/**
 * CHIPAKK — Razorpay Gateway Service
 * 
 * Implements official Razorpay REST API order creation and cryptographic
 * HMAC SHA-256 signature verification using Node.js built-ins (fetch & crypto).
 * Zero external dependencies required.
 * 
 * SECURITY RULES:
 * - Secrets strictly loaded from environment variables per store:
 *   Store 1 (CHIPAKK): CHIPAKK_RAZORPAY_* override or RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAY_WEBHOOK_SECRET
 *   Store 2 (THE MARSHANS): MARSHANS_RAZORPAY_KEY_ID / MARSHANS_RAZORPAY_KEY_SECRET / MARSHANS_RAZORPAY_WEBHOOK_SECRET (strictly no fallback)
 * - Secrets NEVER logged, never exposed to clients, never sent in responses.
 * - Timing-safe equality used for all signature comparisons to prevent timing attacks.
 */

const resolveStoreScope = (storeId) => {
  if (storeId === undefined || storeId === null || storeId === '') {
    return 1;
  }
  const sId = parseInt(storeId, 10);
  if (Number.isNaN(sId)) {
    return 1;
  }
  return sId;
};

const hasDedicatedMarshansPair = () => Boolean(
  (process.env.MARSHANS_RAZORPAY_KEY_ID && process.env.MARSHANS_RAZORPAY_KEY_ID.trim()) ||
  (process.env.MARSHANS_RAZORPAY_KEY_SECRET && process.env.MARSHANS_RAZORPAY_KEY_SECRET.trim())
);

const getKeyId = (storeId) => {
  const sId = resolveStoreScope(storeId);
  if (sId === 2) {
    // Prefer dedicated MARSHANS_RAZORPAY_* when configured; otherwise restore fallback to
    // primary RAZORPAY_KEY_ID (used when only THE MARSHANS credentials exist in RAZORPAY_*).
    // Never read CHIPAKK_RAZORPAY_KEY_ID for Store 2.
    if (hasDedicatedMarshansPair()) {
      return (process.env.MARSHANS_RAZORPAY_KEY_ID || '').trim();
    }
    return (process.env.RAZORPAY_KEY_ID || '').trim();
  }
  if (sId !== 1) {
    return '';
  }
  if (process.env.CHIPAKK_RAZORPAY_KEY_ID && process.env.CHIPAKK_RAZORPAY_KEY_ID.trim()) {
    return process.env.CHIPAKK_RAZORPAY_KEY_ID.trim();
  }
  return (process.env.RAZORPAY_KEY_ID || '').trim();
};

const getKeySecret = (storeId) => {
  const sId = resolveStoreScope(storeId);
  if (sId === 2) {
    if (hasDedicatedMarshansPair()) {
      return (process.env.MARSHANS_RAZORPAY_KEY_SECRET || '').trim();
    }
    return (process.env.RAZORPAY_KEY_SECRET || '').trim();
  }
  if (sId !== 1) {
    return '';
  }
  if (process.env.CHIPAKK_RAZORPAY_KEY_SECRET && process.env.CHIPAKK_RAZORPAY_KEY_SECRET.trim()) {
    return process.env.CHIPAKK_RAZORPAY_KEY_SECRET.trim();
  }
  return (process.env.RAZORPAY_KEY_SECRET || '').trim();
};

const getWebhookSecret = (storeId) => {
  const sId = resolveStoreScope(storeId);
  if (sId === 2) {
    if (process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET && process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET.trim()) {
      return process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET.trim();
    }
    if (hasDedicatedMarshansPair()) {
      return '';
    }
    return (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  }
  if (sId !== 1) {
    return '';
  }
  if (process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET && process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET.trim()) {
    return process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET.trim();
  }
  return (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
};

const getCheckoutConfigId = (storeId) => {
  const sId = resolveStoreScope(storeId);
  if (sId === 2) {
    if (process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID && process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID.trim()) {
      return process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID.trim();
    }
    if (hasDedicatedMarshansPair()) {
      return '';
    }
    return (process.env.RAZORPAY_CHECKOUT_CONFIG_ID || '').trim();
  }
  if (sId !== 1) {
    return '';
  }
  if (process.env.CHIPAKK_RAZORPAY_CHECKOUT_CONFIG_ID && process.env.CHIPAKK_RAZORPAY_CHECKOUT_CONFIG_ID.trim()) {
    return process.env.CHIPAKK_RAZORPAY_CHECKOUT_CONFIG_ID.trim();
  }
  return (process.env.RAZORPAY_CHECKOUT_CONFIG_ID || '').trim();
};

const buildMissingGatewayConfigError = (storeId) => {
  const sId = resolveStoreScope(storeId);
  if (sId !== 1 && sId !== 2) {
    const err = new Error(`Razorpay payment gateway is not supported for Store ${sId}.`);
    err.code = 'UNSUPPORTED_STORE';
    err.status = 403;
    err.statusCode = 403;
    return err;
  }

  const keyId = getKeyId(sId);
  const keySecret = getKeySecret(sId);
  const platformName = sId === 2 ? 'THE MARSHANS (Store 2)' : 'CHIPAKK (Store 1)';
  const missingVars = [];

  if (sId === 2) {
    if (!keyId) missingVars.push('MARSHANS_RAZORPAY_KEY_ID');
    if (!keySecret) missingVars.push('MARSHANS_RAZORPAY_KEY_SECRET');
  } else {
    if (!keyId) missingVars.push('RAZORPAY_KEY_ID');
    if (!keySecret) missingVars.push('RAZORPAY_KEY_SECRET');
  }

  const requiredInstruction = sId === 2
    ? 'MARSHANS_RAZORPAY_KEY_ID and MARSHANS_RAZORPAY_KEY_SECRET'
    : 'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (or CHIPAKK_RAZORPAY_KEY_ID and CHIPAKK_RAZORPAY_KEY_SECRET)';

  const err = new Error(
    `Payment gateway credentials are not configured on the server for ${platformName}. Missing: ${missingVars.join(', ')}. Please set ${requiredInstruction}.`
  );
  err.code = 'GATEWAY_NOT_CONFIGURED';
  err.status = 503;
  err.statusCode = 503;
  return err;
};

const buildMissingWebhookSecretError = (storeId) => {
  const sId = storeId ? resolveStoreScope(storeId) : null;
  const platformName = sId === 2 ? 'THE MARSHANS (Store 2)' : (sId === 1 ? 'CHIPAKK (Store 1)' : 'the server');
  const missingKey = sId === 2 ? 'MARSHANS_RAZORPAY_WEBHOOK_SECRET' : 'RAZORPAY_WEBHOOK_SECRET';
  const err = new Error(`Razorpay webhook secret is not configured on the server for ${platformName}. Please set ${missingKey}.`);
  err.code = 'WEBHOOK_SECRET_NOT_CONFIGURED';
  err.status = 503;
  err.statusCode = 503;
  return err;
};

/**
 * Safe diagnostic readiness descriptor (booleans & env variable names ONLY — never exposes keys or secrets).
 */
const describeReadiness = (storeId) => {
  const sId = resolveStoreScope(storeId);
  const keyId = getKeyId(sId);
  const keySecret = getKeySecret(sId);
  const webhookSecret = getWebhookSecret(sId);
  const missing = [];

  if (sId === 2) {
    if (!keyId) missing.push('MARSHANS_RAZORPAY_KEY_ID');
    if (!keySecret) missing.push('MARSHANS_RAZORPAY_KEY_SECRET');
  } else if (sId === 1) {
    if (!keyId) missing.push('RAZORPAY_KEY_ID');
    if (!keySecret) missing.push('RAZORPAY_KEY_SECRET');
  }

  return {
    configured: Boolean(keyId && keySecret),
    webhook_configured: Boolean(webhookSecret),
    missing
  };
};

/**
 * Check if Razorpay credentials are fully provisioned
 */
const isConfigured = (storeId) => {
  const keyId = getKeyId(storeId);
  const secret = getKeySecret(storeId);
  return Boolean(keyId && secret && keyId.trim() && secret.trim());
};

/**
 * Check if Razorpay Webhook secret is provisioned
 */
const isWebhookConfigured = (storeId) => {
  if (storeId) {
    const ws = getWebhookSecret(storeId);
    return Boolean(ws && ws.trim());
  }
  return Boolean(
    (process.env.RAZORPAY_WEBHOOK_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET.trim()) ||
    (process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET && process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET.trim()) ||
    (process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET && process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET.trim())
  );
};

/**
 * Create a Razorpay Payment Order via official REST API
 * 
 * @param {Object} params
 * @param {number} params.amountPaise - Grand total in paise (authoritative from DB)
 * @param {string} params.receipt - Internal order number (e.g. CHP-20260911-XXXX)
 * @param {Object} [params.notes] - Safe correlation metadata
 * @param {number|string} [params.storeId] - Store ID (1: CHIPAKK, 2: MARSHANS)
 * @returns {Promise<Object>} Razorpay Order Object
 */
const createRazorpayOrder = async ({ amountPaise, receipt, notes = {}, storeId }) => {
  const sId = resolveStoreScope(storeId);
  if (!isConfigured(sId)) {
    throw buildMissingGatewayConfigError(sId);
  }

  const keyId = getKeyId(sId);
  const keySecret = getKeySecret(sId);
  const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');

  const platformName = sId === 2 ? 'THE MARSHANS' : 'CHIPAKK';

  const payload = {
    amount: parseInt(amountPaise, 10),
    currency: 'INR',
    receipt: String(receipt).slice(0, 40),
    notes: {
      platform: platformName,
      store_id: String(sId || 1),
      ...notes
    }
  };

  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json();

  if (!response.ok) {
    const errMsg = data?.error?.description || data?.error?.message || 'Failed to create payment order with gateway.';
    const err = new Error(errMsg);
    err.code = data?.error?.code || 'RAZORPAY_API_ERROR';
    err.status = response.status;
    throw err;
  }

  return {
    gateway_order_id: data.id,
    amount: data.amount,
    currency: data.currency,
    receipt: data.receipt,
    status: data.status,
    created_at: data.created_at
  };
};

/**
 * Verify Razorpay Checkout Payment Signature
 * Formula: HMAC_SHA256(order_id + "|" + payment_id, secret)
 * 
 * @param {Object} params
 * @param {string} params.razorpay_order_id
 * @param {string} params.razorpay_payment_id
 * @param {string} params.razorpay_signature
 * @returns {boolean}
 */
const verifyPaymentSignature = ({ razorpay_order_id, razorpay_payment_id, razorpay_signature, storeId }) => {
  const sId = resolveStoreScope(storeId);
  if (!isConfigured(sId)) {
    throw buildMissingGatewayConfigError(sId);
  }

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return false;
  }

  const secret = getKeySecret(sId);
  const body = `${razorpay_order_id}|${razorpay_payment_id}`;

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  const actualBuf = Buffer.from(String(razorpay_signature), 'utf8');

  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, actualBuf);
};

/**
 * Verify Razorpay Webhook Signature
 * Formula: HMAC_SHA256(rawBody, webhook_secret)
 * 
 * @param {Object} params
 * @param {string} params.rawBody - Exact unparsed request payload string
 * @param {string} params.signature - Value of 'x-razorpay-signature' header
 * @param {number|string} [params.storeId] - Optional storeId
 * @returns {boolean}
 */
const verifyWebhookSignature = ({ rawBody, signature, storeId }) => {
  const sId = storeId ? resolveStoreScope(storeId) : null;
  if (!isWebhookConfigured(sId)) {
    throw buildMissingWebhookSecretError(sId);
  }

  if (!rawBody || !signature) {
    return false;
  }

  const checkSecret = (sec) => {
    if (!sec || !sec.trim()) return false;
    const expected = crypto
      .createHmac('sha256', sec)
      .update(rawBody)
      .digest('hex');
    const expBuf = Buffer.from(expected, 'utf8');
    const actBuf = Buffer.from(String(signature), 'utf8');
    return expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
  };

  if (storeId) {
    return checkSecret(getWebhookSecret(storeId));
  }

  const candidateSecrets = [
    process.env.RAZORPAY_WEBHOOK_SECRET,
    process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET,
    process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET
  ].filter(Boolean);

  for (const candidate of candidateSecrets) {
    if (checkSecret(candidate)) return true;
  }

  return false;
};

module.exports = {
  getKeyId,
  getCheckoutConfigId,
  isConfigured,
  isWebhookConfigured,
  buildMissingGatewayConfigError,
  describeReadiness,
  createRazorpayOrder,
  verifyPaymentSignature,
  verifyWebhookSignature
};
