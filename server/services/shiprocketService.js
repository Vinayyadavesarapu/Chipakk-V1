const crypto = require('crypto');

/**
 * THE MARSHANS (Store ID 2) — Shiprocket API v2 Integration Service
 *
 * Strictly scoped to Store ID 2 (THE MARSHANS). Never reads or alters Store 1 (CHIPAKK)
 * Velocity logistics or credentials.
 *
 * Responsibilities:
 *   - Authenticate with Shiprocket external API & cache JWT token with single-flight locking
 *   - Query live courier serviceability, prepaid freight charges & COD fees
 *   - Create Shiprocket forward orders for confirmed Prepaid & COD orders
 *   - Assign AWB, track shipments, cancel unshipped orders, and verify Shiprocket webhook x-api-key
 */

const DEFAULT_BASE_URL = 'https://apiv2.shiprocket.in';
const QUOTE_CACHE_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 8 * 24 * 60 * 60 * 1000; // Refresh proactively before 10-day Shiprocket expiry

let cachedToken = null;
let cachedTokenExpiresAt = 0;
let inFlightAuthPromise = null;
let lastAuthErrorReason = null;
const quoteCache = new Map();

const getShiprocketConfig = () => {
  const baseUrl = String(process.env.MARSHANS_SHIPROCKET_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const email = String(process.env.MARSHANS_SHIPROCKET_EMAIL || '').trim();
  const password = String(process.env.MARSHANS_SHIPROCKET_PASSWORD || '').trim();
  const pickupPincode = String(
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE || process.env.MARSHANS_PICKUP_PINCODE || ''
  ).trim();
  const pickupLocation = String(process.env.MARSHANS_SHIPROCKET_PICKUP_LOCATION || 'Primary').trim();
  const webhookSecret = String(process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET || '').trim();

  const missing = [];
  if (!email) missing.push('MARSHANS_SHIPROCKET_EMAIL');
  if (!password) missing.push('MARSHANS_SHIPROCKET_PASSWORD');
  if (!/^\d{6}$/.test(pickupPincode)) missing.push('MARSHANS_SHIPROCKET_PICKUP_PINCODE');

  return {
    baseUrl,
    email,
    password,
    pickupPincode,
    pickupLocation,
    webhookSecret,
    configured: missing.length === 0,
    missing
  };
};

const clearCaches = () => {
  cachedToken = null;
  cachedTokenExpiresAt = 0;
  inFlightAuthPromise = null;
  lastAuthErrorReason = null;
  quoteCache.clear();
};

const getAuthToken = async ({ forceRefresh = false } = {}) => {
  const cfg = getShiprocketConfig();
  if (!cfg.configured) {
    lastAuthErrorReason = 'shiprocket_unconfigured';
    return null;
  }

  const now = Date.now();
  if (!forceRefresh && cachedToken && now < cachedTokenExpiresAt) {
    return cachedToken;
  }

  if (inFlightAuthPromise) {
    return inFlightAuthPromise;
  }

  inFlightAuthPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${cfg.baseUrl}/v1/external/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: cfg.email, password: cfg.password }),
        signal: controller.signal
      }).finally(() => clearTimeout(timer));

      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.token) {
        cachedToken = null;
        cachedTokenExpiresAt = 0;
        lastAuthErrorReason = (res.status === 401 || res.status === 403) ? 'shiprocket_auth_failed' : 'shiprocket_unavailable';
        return null;
      }

      cachedToken = data.token;
      cachedTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
      lastAuthErrorReason = null;
      return cachedToken;
    } catch (err) {
      console.warn('[Shiprocket Auth] Failed to obtain token:', err.message);
      cachedToken = null;
      cachedTokenExpiresAt = 0;
      lastAuthErrorReason = err.name === 'AbortError' ? 'shiprocket_timeout' : 'shiprocket_unavailable';
      return null;
    } finally {
      inFlightAuthPromise = null;
    }
  })();

  return inFlightAuthPromise;
};

const shiprocketRequest = async (path, { method = 'GET', body = null, timeoutMs = 4000, retryOn401 = true } = {}) => {
  const cfg = getShiprocketConfig();
  if (!cfg.configured) {
    return { ok: false, status: 503, configured: false, reason: 'shiprocket_unconfigured', data: null, error: 'Shiprocket credentials not configured.' };
  }

  const token = await getAuthToken();
  if (!token) {
    const authReason = lastAuthErrorReason || 'shiprocket_auth_failed';
    const isTimeout = authReason === 'shiprocket_timeout';
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      configured: true,
      reason: authReason,
      data: null,
      error: isTimeout ? 'Shiprocket authentication timed out.' : 'Shiprocket authentication failed.'
    };
  }

  const url = `${cfg.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    }).finally(() => clearTimeout(timer));

    if (res.status === 401 && retryOn401) {
      clearCaches();
      const freshToken = await getAuthToken({ forceRefresh: true });
      if (!freshToken) {
        return { ok: false, status: 401, configured: true, reason: lastAuthErrorReason || 'shiprocket_auth_failed', data: null, error: 'Shiprocket session expired.' };
      }
      return shiprocketRequest(path, { method, body, timeoutMs, retryOn401: false });
    }

    const data = await res.json().catch(() => null);
    const reason = !res.ok
      ? ((res.status === 401 || res.status === 403) ? 'shiprocket_auth_failed' : 'shiprocket_unavailable')
      : null;
    return {
      ok: res.ok,
      status: res.status,
      configured: true,
      reason,
      data,
      error: res.ok ? null : (data?.message || data?.error || `Shiprocket HTTP ${res.status}`)
    };
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 504 : 503,
      configured: true,
      reason: isTimeout ? 'shiprocket_timeout' : 'shiprocket_unavailable',
      data: null,
      error: isTimeout ? 'Shiprocket request timed out' : err.message
    };
  }
};

const normalizeCourierSelection = (payload, requestedCod = false) => {
  const companies = payload?.data?.available_courier_companies;
  if (!Array.isArray(companies) || companies.length === 0) {
    return {
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      courier_id: null,
      courier_name: null,
      etd: null
    };
  }

  const recommendedId = payload?.data?.recommended_courier_company_id;
  const eligible = requestedCod
    ? companies.filter((c) => Number(c.cod) === 1 || c.cod === true)
    : companies;

  if (eligible.length === 0) {
    return {
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      courier_id: null,
      courier_name: null,
      etd: null
    };
  }

  const recommendedMatch = recommendedId
    ? eligible.find((c) => String(c.courier_company_id) === String(recommendedId))
    : null;

  const sortedByRate = [...eligible].sort((a, b) => {
    const rateA = Number(a.rate ?? a.freight_charge ?? Number.MAX_SAFE_INTEGER);
    const rateB = Number(b.rate ?? b.freight_charge ?? Number.MAX_SAFE_INTEGER);
    return rateA - rateB;
  });

  const chosen = recommendedMatch || sortedByRate[0];
  const freightRupees = Number(chosen.freight_charge ?? chosen.rate ?? 0);
  const codRupees = requestedCod ? Number(chosen.cod_charges ?? 0) : 0;

  return {
    serviceable: true,
    cod_available: requestedCod ? (Number(chosen.cod) === 1 || chosen.cod === true) : false,
    shipping_fee_paise: Math.max(0, Math.round((Number.isFinite(freightRupees) ? freightRupees : 0) * 100)),
    cod_fee_paise: requestedCod ? Math.max(0, Math.round((Number.isFinite(codRupees) ? codRupees : 0) * 100)) : 0,
    courier_id: chosen.courier_company_id || null,
    courier_name: chosen.courier_name || null,
    etd: chosen.etd || (chosen.estimated_delivery_days ? `${chosen.estimated_delivery_days} days` : null)
  };
};

/**
 * Check courier serviceability & rate for Store 2 (THE MARSHANS) using Shiprocket API v2.
 */
const checkServiceabilityAndRate = async ({
  storeId = 2,
  deliveryPincode,
  weightGrams = 500,
  dimensionsCm = null,
  declaredValueRupees = 0,
  cod = false,
  timeoutMs = 2500
} = {}) => {
  if (parseInt(storeId, 10) !== 2) {
    const err = new Error('Shiprocket service is restricted exclusively to Store ID 2 (THE MARSHANS).');
    err.statusCode = 403;
    throw err;
  }

  const cleanPin = String(deliveryPincode || '').trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return {
      available: false,
      configured: true,
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      reason: 'invalid_pincode'
    };
  }

  const cfg = getShiprocketConfig();
  if (!cfg.configured) {
    return {
      available: false,
      configured: false,
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      reason: 'shiprocket_unconfigured',
      missing: cfg.missing
    };
  }

  const weightKg = Math.max(0.5, Number(((Math.max(Number(weightGrams) || 500, 100)) / 1000).toFixed(2)));
  const isCodFlag = cod ? 1 : 0;
  const cacheKey = `${cfg.pickupPincode}|${cleanPin}|${weightKg}|${isCodFlag}`;
  const cached = quoteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const params = new URLSearchParams({
    pickup_postcode: cfg.pickupPincode,
    delivery_postcode: cleanPin,
    weight: String(weightKg),
    cod: String(isCodFlag)
  });

  if (declaredValueRupees && Number(declaredValueRupees) > 0) {
    params.set('declared_value', String(Math.round(Number(declaredValueRupees))));
  }
  if (dimensionsCm && dimensionsCm.length && dimensionsCm.breadth && dimensionsCm.height) {
    params.set('length', String(Math.max(1, Math.ceil(Number(dimensionsCm.length)))));
    params.set('breadth', String(Math.max(1, Math.ceil(Number(dimensionsCm.breadth)))));
    params.set('height', String(Math.max(1, Math.ceil(Number(dimensionsCm.height)))));
  }

  const res = await shiprocketRequest(`/v1/external/courier/serviceability/?${params.toString()}`, {
    method: 'GET',
    timeoutMs
  });

  const payloadErrorStatus = res?.data && !res.data.data
    ? Number(res.data.status_code || res.data.status || 0)
    : 0;

  if (!res.ok || !res.data || typeof res.data !== 'object' || payloadErrorStatus >= 400) {
    return {
      available: false,
      configured: true,
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      reason: res.reason || ((payloadErrorStatus === 401 || payloadErrorStatus === 403) ? 'shiprocket_auth_failed' : 'shiprocket_unavailable'),
      error: res.error || res?.data?.message || 'Shiprocket serviceability request failed.'
    };
  }

  const normalized = normalizeCourierSelection(res.data, Boolean(cod));
  const result = {
    available: true,
    configured: true,
    rate_source: 'shiprocket',
    pickup_pincode: cfg.pickupPincode,
    delivery_pincode: cleanPin,
    weight_kg: weightKg,
    ...normalized
  };

  quoteCache.set(cacheKey, { expiresAt: Date.now() + QUOTE_CACHE_TTL_MS, value: result });
  return result;
};

/**
 * Compute combined Prepaid shipping + COD eligibility & fee in one call (parallelized).
 */
const getCombinedDeliveryQuote = async ({
  deliveryPincode,
  weightGrams = 500,
  dimensionsCm = null,
  declaredValueRupees = 0,
  allowCod = true
} = {}) => {
  const [prepaid, codQuote] = await Promise.all([
    checkServiceabilityAndRate({
      storeId: 2,
      deliveryPincode,
      weightGrams,
      dimensionsCm,
      declaredValueRupees,
      cod: false
    }),
    allowCod
      ? checkServiceabilityAndRate({
          storeId: 2,
          deliveryPincode,
          weightGrams,
          dimensionsCm,
          declaredValueRupees,
          cod: true
        })
      : Promise.resolve(null)
  ]);

  if (!prepaid.available) {
    return {
      available: false,
      configured: prepaid.configured,
      serviceable: false,
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      reason: prepaid.reason,
      error: prepaid.error
    };
  }

  const codAvailable = Boolean(allowCod && codQuote && codQuote.available && codQuote.serviceable && codQuote.cod_available);

  return {
    available: true,
    configured: true,
    rate_source: 'shiprocket',
    serviceable: prepaid.serviceable,
    shipping_fee_paise: prepaid.serviceable ? prepaid.shipping_fee_paise : 0,
    cod_available: prepaid.serviceable && codAvailable,
    cod_fee_paise: (prepaid.serviceable && codAvailable) ? codQuote.cod_fee_paise : 0,
    courier_id: prepaid.courier_id,
    courier_name: prepaid.courier_name,
    etd: prepaid.etd
  };
};

/**
 * Create a Shiprocket adhoc forward order ONLY after verified Prepaid capture or confirmed COD order placement.
 */
const createAdhocOrder = async (orderData = {}) => {
  const cfg = getShiprocketConfig();
  if (!cfg.configured) {
    return { created: false, configured: false, reason: 'Shiprocket credentials not configured', missing: cfg.missing };
  }

  const payload = {
    order_id: String(orderData.order_number || '').trim(),
    order_date: orderData.order_date || new Date().toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: orderData.pickup_location || cfg.pickupLocation,
    billing_customer_name: String(orderData.billing_customer_name || 'Customer').trim(),
    billing_last_name: String(orderData.billing_last_name || '').trim(),
    billing_address: String(orderData.billing_address || '').trim(),
    billing_address_2: String(orderData.billing_address_2 || '').trim(),
    billing_city: String(orderData.billing_city || '').trim(),
    billing_pincode: String(orderData.billing_pincode || '').trim(),
    billing_state: String(orderData.billing_state || '').trim(),
    billing_country: String(orderData.billing_country || 'India').trim(),
    billing_email: String(orderData.billing_email || '').trim(),
    billing_phone: String(orderData.billing_phone || '').replace(/\D/g, '').slice(-10),
    shipping_is_billing: orderData.shipping_is_billing !== false,
    shipping_customer_name: String(orderData.shipping_customer_name || orderData.billing_customer_name || '').trim(),
    shipping_last_name: String(orderData.shipping_last_name || '').trim(),
    shipping_address: String(orderData.shipping_address || orderData.billing_address || '').trim(),
    shipping_address_2: String(orderData.shipping_address_2 || orderData.billing_address_2 || '').trim(),
    shipping_city: String(orderData.shipping_city || orderData.billing_city || '').trim(),
    shipping_pincode: String(orderData.shipping_pincode || orderData.billing_pincode || '').trim(),
    shipping_state: String(orderData.shipping_state || orderData.billing_state || '').trim(),
    shipping_country: String(orderData.shipping_country || 'India').trim(),
    shipping_phone: String(orderData.shipping_phone || orderData.billing_phone || '').replace(/\D/g, '').slice(-10),
    order_items: Array.isArray(orderData.order_items) ? orderData.order_items : [],
    payment_method: orderData.payment_method === 'COD' ? 'COD' : 'Prepaid',
    shipping_charges: Number(orderData.shipping_charges_rupees || 0),
    total_discount: Number(orderData.total_discount_rupees || 0),
    sub_total: Number(orderData.sub_total_rupees || 0),
    length: Math.max(10, Number(orderData.length_cm || 20)),
    breadth: Math.max(10, Number(orderData.breadth_cm || 20)),
    height: Math.max(5, Number(orderData.height_cm || 20)),
    weight: Math.max(0.5, Number(orderData.weight_kg || 0.5))
  };

  if (payload.payment_method === 'COD' && Number(orderData.cod_fee_rupees || 0) > 0) {
    // Include COD fee inside shipping_charges / transaction_charges so Shiprocket collects exact grand total
    payload.transaction_charges = Number(orderData.cod_fee_rupees);
  }

  const res = await shiprocketRequest('/v1/external/orders/create/adhoc', {
    method: 'POST',
    body: payload,
    timeoutMs: 8000
  });

  if (!res.ok || !res.data) {
    return {
      created: false,
      configured: true,
      error: res.error || 'Shiprocket order creation failed',
      raw: res.data || null
    };
  }

  return {
    created: true,
    configured: true,
    shiprocket_order_id: res.data.order_id || null,
    shiprocket_shipment_id: res.data.shipment_id || null,
    awb_code: res.data.awb_code || null,
    courier_name: res.data.courier_name || null,
    raw: res.data
  };
};

const assignAwb = async ({ shipmentId, courierId } = {}) => {
  if (!shipmentId) {
    return { assigned: false, error: 'shipmentId is required' };
  }
  const body = { shipment_id: Number(shipmentId) };
  if (courierId) body.courier_id = Number(courierId);
  const res = await shiprocketRequest('/v1/external/courier/assign/awb', {
    method: 'POST',
    body,
    timeoutMs: 8000
  });
  return {
    assigned: Boolean(res.ok && res.data?.awb_assign_status === 1),
    data: res.data || null,
    error: res.error
  };
};

const cancelShiprocketOrder = async (shiprocketOrderIds = []) => {
  const ids = (Array.isArray(shiprocketOrderIds) ? shiprocketOrderIds : [shiprocketOrderIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) return { cancelled: false, error: 'No valid Shiprocket order IDs' };

  const res = await shiprocketRequest('/v1/external/orders/cancel', {
    method: 'POST',
    body: { ids },
    timeoutMs: 6000
  });
  return {
    cancelled: Boolean(res.ok),
    data: res.data || null,
    error: res.error
  };
};

const trackByAwb = async (awbCode) => {
  const cleanAwb = String(awbCode || '').trim();
  if (!cleanAwb) return { tracked: false, error: 'AWB code is required' };
  const res = await shiprocketRequest(`/v1/external/courier/track/awb/${encodeURIComponent(cleanAwb)}`, {
    method: 'GET',
    timeoutMs: 6000
  });
  return {
    tracked: Boolean(res.ok && res.data),
    data: res.data || null,
    error: res.error
  };
};

const fetchPickupLocations = async () => {
  const res = await shiprocketRequest('/v1/external/settings/company/pickup', {
    method: 'GET',
    timeoutMs: 6000
  });
  const locations = res.data?.data?.shipping_address;
  return {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    locations: Array.isArray(locations) ? locations : [],
    data: res.data || null,
    error: res.error
  };
};

const requestPickup = async ({ shipmentId, pickupDate = null } = {}) => {
  const ids = (Array.isArray(shipmentId) ? shipmentId : [shipmentId])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { scheduled: false, pickup_status: 'invalid_shipment_id', error: 'shipmentId is required' };
  }
  const body = { shipment_id: ids };
  if (pickupDate && /^\d{4}-\d{2}-\d{2}$/.test(String(pickupDate).trim())) {
    body.pickup_date = [String(pickupDate).trim()];
  }
  const res = await shiprocketRequest('/v1/external/courier/generate/pickup', {
    method: 'POST',
    body,
    timeoutMs: 8000
  });
  const pStatus = res.data?.pickup_status;
  const scheduled = Boolean(res.ok && (pStatus === 1 || pStatus === true || res.data?.response?.pickup_scheduled_date));
  return {
    scheduled,
    pickup_status: scheduled ? 'scheduled' : (res.configured === false ? 'unconfigured' : 'failed'),
    pickup_scheduled_date: res.data?.response?.pickup_scheduled_date || pickupDate || null,
    pickup_token_number: res.data?.response?.pickup_token_number || null,
    data: res.data || null,
    error: scheduled ? null : (res.error || res.data?.message || 'Shiprocket pickup booking failed')
  };
};

const generateLabel = async ({ shipmentIds } = {}) => {
  const ids = (Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { generated: false, label_url: null, error: 'shipmentIds are required' };
  }
  const res = await shiprocketRequest('/v1/external/courier/generate/label', {
    method: 'POST',
    body: { shipment_id: ids },
    timeoutMs: 8000
  });
  const labelUrl = res.data?.label_url || null;
  const generated = Boolean(res.ok && (res.data?.label_created === 1 || Boolean(labelUrl)));
  return {
    generated,
    label_url: labelUrl,
    data: res.data || null,
    error: generated ? null : (res.error || res.data?.message || 'Failed to generate Shiprocket label')
  };
};

const generateManifest = async ({ shipmentIds } = {}) => {
  const ids = (Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { generated: false, manifest_url: null, error: 'shipmentIds are required' };
  }
  const res = await shiprocketRequest('/v1/external/manifests/generate', {
    method: 'POST',
    body: { shipment_id: ids },
    timeoutMs: 8000
  });
  const manifestUrl = res.data?.manifest_url || null;
  const generated = Boolean(res.ok && (res.data?.status === 1 || Boolean(manifestUrl)));
  return {
    generated,
    manifest_url: manifestUrl,
    data: res.data || null,
    error: generated ? null : (res.error || res.data?.message || 'Failed to generate Shiprocket manifest')
  };
};

const normalizeShiprocketTrackingStatus = (rawStatus = '') => {
  const upper = String(rawStatus || '').trim().toUpperCase();
  if (!upper) {
    return { rawStatus: upper, fulfillmentStatus: null, cfStatus: null, shippingState: null };
  }
  if (upper.includes('RTO DELIVERED')) {
    return { rawStatus: upper, fulfillmentStatus: 'CANCELLED', cfStatus: 'cancelled', shippingState: 'rto_delivered' };
  }
  if (upper.includes('RTO') || upper.includes('RETURN')) {
    return { rawStatus: upper, fulfillmentStatus: 'SHIPPED', cfStatus: 'shipped', shippingState: 'rto_initiated' };
  }
  if (upper === 'DELIVERED' || (upper.includes('DELIVERED') && !upper.includes('UNDELIVERED') && !upper.includes('FAILED'))) {
    return { rawStatus: upper, fulfillmentStatus: 'DELIVERED', cfStatus: 'delivered', shippingState: 'delivered' };
  }
  if (upper.includes('UNDELIVERED') || upper.includes('FAILED') || upper.includes('NDR')) {
    return { rawStatus: upper, fulfillmentStatus: 'SHIPPED', cfStatus: 'shipped', shippingState: 'delivery_failed' };
  }
  if (upper.includes('CANCEL')) {
    return { rawStatus: upper, fulfillmentStatus: 'CANCELLED', cfStatus: 'cancelled', shippingState: 'cancelled' };
  }
  if (upper.includes('OUT FOR DELIVERY') || upper === 'OFD') {
    return { rawStatus: upper, fulfillmentStatus: 'SHIPPED', cfStatus: 'shipped', shippingState: 'out_for_delivery' };
  }
  if (upper.includes('IN TRANSIT') || upper.includes('SHIPPED') || upper.includes('PICKED') || upper.includes('DISPATCH')) {
    return { rawStatus: upper, fulfillmentStatus: 'SHIPPED', cfStatus: 'shipped', shippingState: 'in_transit' };
  }
  return { rawStatus: upper, fulfillmentStatus: null, cfStatus: null, shippingState: upper.toLowerCase().replace(/\s+/g, '_') };
};

const verifyWebhookToken = (headerToken) => {
  const cfg = getShiprocketConfig();
  if (!cfg.webhookSecret || !headerToken || typeof headerToken !== 'string') {
    return false;
  }
  const expectedBuf = Buffer.from(cfg.webhookSecret, 'utf8');
  const providedBuf = Buffer.from(headerToken.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
};

module.exports = {
  getShiprocketConfig,
  clearCaches,
  getAuthToken,
  checkServiceabilityAndRate,
  getCombinedDeliveryQuote,
  createAdhocOrder,
  assignAwb,
  fetchPickupLocations,
  requestPickup,
  generateLabel,
  generateManifest,
  cancelShiprocketOrder,
  trackByAwb,
  normalizeShiprocketTrackingStatus,
  verifyWebhookToken
};
