const crypto = require('crypto');

/**
 * Multi-Store — Shiprocket API v2 Integration Service
 *
 * Supports Store ID 1 (CHIPAKK) and Store ID 2 (THE MARSHANS) with strict
 * store-scoped seller credentials, pickup addresses, and webhook tokens.
 *
 * Responsibilities:
 *   - Authenticate with Shiprocket external API & cache JWT token with single-flight locking
 *   - Query live courier serviceability, prepaid freight charges & COD fees
 *   - Create Shiprocket forward & return orders for confirmed Prepaid & COD orders
 *   - Assign AWB, track shipments, cancel unshipped orders, handle NDR, and verify Shiprocket webhook x-api-key
 */

const DEFAULT_BASE_URL = 'https://apiv2.shiprocket.in';
const QUOTE_CACHE_TTL_MS = 5 * 60 * 1000;
const PICKUP_CACHE_TTL_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 8 * 24 * 60 * 60 * 1000; // Refresh proactively before 10-day Shiprocket expiry

const tokenCacheByStore = new Map();
const inFlightAuthByStore = new Map();
const lastAuthErrorByStore = new Map();
const pickupCacheByStore = new Map();
const quoteCache = new Map();
let testShiprocketTransport = null;

/**
 * Sets an optional mock HTTP transport for isolated dev/test execution without touching global.fetch.
 */
const setShiprocketTransportForTest = (fn) => {
  testShiprocketTransport = typeof fn === 'function' ? fn : null;
};

const getHttpFetch = () => testShiprocketTransport || global.fetch;

/**
 * Resolves strict store-isolated Shiprocket configuration.
 * Store ID 2 (THE MARSHANS) reads MARSHANS_SHIPROCKET_*.
 * Store ID 1 (CHIPAKK) reads CHIPAKK_SHIPROCKET_* only (never inherits Store 2).
 */
const getShiprocketConfig = (storeId = 2) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const prefix = sId === 1 ? 'CHIPAKK_SHIPROCKET' : 'MARSHANS_SHIPROCKET';
  const baseUrl = String(process.env[`${prefix}_BASE_URL`] || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const email = String(process.env[`${prefix}_EMAIL`] || '').trim();
  const password = String(process.env[`${prefix}_PASSWORD`] || '').trim();
  const pickupPincode = String(
    process.env[`${prefix}_PICKUP_PINCODE`] ||
    (sId === 2 ? process.env.MARSHANS_PICKUP_PINCODE : '') ||
    ''
  ).trim();
  const pickupLocation = String(process.env[`${prefix}_PICKUP_LOCATION`] || 'Primary').trim();
  const webhookSecret = String(process.env[`${prefix}_WEBHOOK_SECRET`] || '').trim();

  const missing = [];
  if (!email) missing.push(`${prefix}_EMAIL`);
  if (!password) missing.push(`${prefix}_PASSWORD`);
  if (!/^\d{6}$/.test(pickupPincode)) missing.push(`${prefix}_PICKUP_PINCODE`);

  const enabled = sId === 1
    ? String(process.env.CHIPAKK_SHIPROCKET_ENABLED || 'false').toLowerCase() === 'true'
    : String(process.env.MARSHANS_SHIPROCKET_ENABLED || 'true').toLowerCase() !== 'false';

  return {
    storeId: sId,
    enabled,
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

const clearCaches = (storeId = null) => {
  if (storeId === null || storeId === undefined) {
    tokenCacheByStore.clear();
    inFlightAuthByStore.clear();
    lastAuthErrorByStore.clear();
    pickupCacheByStore.clear();
    quoteCache.clear();
    return;
  }
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  tokenCacheByStore.delete(sId);
  inFlightAuthByStore.delete(sId);
  lastAuthErrorByStore.delete(sId);
  pickupCacheByStore.delete(sId);
  for (const k of quoteCache.keys()) {
    if (k.startsWith(`${sId}|`)) quoteCache.delete(k);
  }
};

const getAuthToken = async ({ forceRefresh = false, storeId = 2 } = {}) => {
  const cfg = getShiprocketConfig(storeId);
  if (!cfg.configured) {
    lastAuthErrorByStore.set(cfg.storeId, 'shiprocket_unconfigured');
    return null;
  }

  const cacheKey = `${cfg.storeId}:${cfg.email}`;
  const now = Date.now();
  const cached = tokenCacheByStore.get(cfg.storeId);
  if (!forceRefresh && cached && cached.cacheKey === cacheKey && now < cached.expiresAt) {
    return cached.token;
  }

  if (inFlightAuthByStore.has(cacheKey)) {
    return inFlightAuthByStore.get(cacheKey);
  }

  const authPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const httpFetch = getHttpFetch();
      const res = await httpFetch(`${cfg.baseUrl}/v1/external/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email: cfg.email, password: cfg.password }),
        signal: controller.signal
      }).finally(() => clearTimeout(timer));

      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.token) {
        tokenCacheByStore.delete(cfg.storeId);
        lastAuthErrorByStore.set(
          cfg.storeId,
          (res.status === 401 || res.status === 403) ? 'shiprocket_auth_failed' : 'shiprocket_unavailable'
        );
        return null;
      }

      tokenCacheByStore.set(cfg.storeId, {
        cacheKey,
        token: data.token,
        expiresAt: Date.now() + TOKEN_TTL_MS
      });
      lastAuthErrorByStore.delete(cfg.storeId);
      return data.token;
    } catch (err) {
      console.warn(`[Shiprocket Auth Store ${cfg.storeId}] Failed to obtain token:`, err.message);
      tokenCacheByStore.delete(cfg.storeId);
      lastAuthErrorByStore.set(
        cfg.storeId,
        err.name === 'AbortError' ? 'shiprocket_timeout' : 'shiprocket_unavailable'
      );
      return null;
    } finally {
      inFlightAuthByStore.delete(cacheKey);
    }
  })();

  inFlightAuthByStore.set(cacheKey, authPromise);
  return authPromise;
};

const shiprocketRequest = async (path, { method = 'GET', body = null, timeoutMs = 4000, retryOn401 = true, storeId = 2 } = {}) => {
  const cfg = getShiprocketConfig(storeId);
  if (!cfg.enabled) {
    return {
      ok: false, status: 403, configured: cfg.configured, enabled: false, reason: 'shiprocket_disabled',
      ambiguous: false, definite: true, data: null,
      error: `Shiprocket external API calls are disabled for Store ${cfg.storeId}.`
    };
  }
  if (!cfg.configured) {
    return {
      ok: false, status: 503, configured: false, reason: 'shiprocket_unconfigured',
      ambiguous: false, definite: true, data: null, error: 'Shiprocket credentials not configured.'
    };
  }

  const token = await getAuthToken({ storeId: cfg.storeId });
  if (!token) {
    const authReason = lastAuthErrorByStore.get(cfg.storeId) || 'shiprocket_auth_failed';
    const isTimeout = authReason === 'shiprocket_timeout';
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      configured: true,
      reason: authReason,
      ambiguous: false,
      definite: authReason === 'shiprocket_auth_failed',
      data: null,
      error: isTimeout ? 'Shiprocket authentication timed out.' : 'Shiprocket authentication failed.'
    };
  }

  const url = `${cfg.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const httpFetch = getHttpFetch();
    const res = await httpFetch(url, {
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
      tokenCacheByStore.delete(cfg.storeId);
      const freshToken = await getAuthToken({ forceRefresh: true, storeId: cfg.storeId });
      if (!freshToken) {
        return {
          ok: false, status: 401, configured: true,
          reason: lastAuthErrorByStore.get(cfg.storeId) || 'shiprocket_auth_failed',
          ambiguous: false, definite: true, data: null, error: 'Shiprocket session expired.'
        };
      }
      return shiprocketRequest(path, { method, body, timeoutMs, retryOn401: false, storeId: cfg.storeId });
    }

    const data = await res.json().catch(() => null);
    const isDefiniteClientErr = res.status >= 400 && res.status < 500;
    const isServerErrOrMalformed = res.status >= 500 || (res.ok && (!data || typeof data !== 'object'));
    const reason = !res.ok
      ? ((res.status === 401 || res.status === 403) ? 'shiprocket_auth_failed' : 'shiprocket_unavailable')
      : (isServerErrOrMalformed ? 'shiprocket_malformed_response' : null);

    return {
      ok: Boolean(res.ok && data && typeof data === 'object'),
      status: res.status,
      configured: true,
      reason,
      ambiguous: isServerErrOrMalformed,
      definite: isDefiniteClientErr,
      data,
      error: (res.ok && data && typeof data === 'object')
        ? null
        : (data?.message || data?.error || (isServerErrOrMalformed ? `Shiprocket ambiguous/malformed response (${res.status})` : `Shiprocket HTTP ${res.status}`))
    };
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 504 : 503,
      configured: true,
      reason: isTimeout ? 'shiprocket_timeout' : 'shiprocket_unavailable',
      ambiguous: true,
      definite: false,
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
  pickupLocation = null,
  cod = false,
  timeoutMs = 2500
} = {}) => {
  const sId = parseInt(storeId, 10);
  const store1ShiprocketEnabled = sId === 1 && String(process.env.CHIPAKK_SHIPROCKET_ENABLED || 'false').toLowerCase() === 'true';
  if (sId !== 2 && !store1ShiprocketEnabled) {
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

  const cfg = getShiprocketConfig(sId);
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
  const resolvedPickupLoc = String(pickupLocation || cfg.pickupLocation || 'Primary').trim();
  const hasDims = Boolean(
    dimensionsCm &&
    Number(dimensionsCm.length) > 0 &&
    Number(dimensionsCm.breadth) > 0 &&
    Number(dimensionsCm.height) > 0
  );
  const normL = hasDims ? Math.max(1, Math.ceil(Number(dimensionsCm.length))) : 0;
  const normB = hasDims ? Math.max(1, Math.ceil(Number(dimensionsCm.breadth))) : 0;
  const normH = hasDims ? Math.max(1, Math.ceil(Number(dimensionsCm.height))) : 0;
  const dimsKey = hasDims ? `${normL}x${normB}x${normH}` : 'none';
  const declaredInt = declaredValueRupees && Number(declaredValueRupees) > 0
    ? Math.round(Number(declaredValueRupees))
    : 0;

  const cacheKey = `${sId}|${cfg.pickupPincode}|${resolvedPickupLoc}|${cleanPin}|${weightKg}|${dimsKey}|${declaredInt}|${isCodFlag}`;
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

  if (declaredInt > 0) {
    params.set('declared_value', String(declaredInt));
  }
  if (hasDims) {
    params.set('length', String(normL));
    params.set('breadth', String(normB));
    params.set('height', String(normH));
  }

  const res = await shiprocketRequest(`/v1/external/courier/serviceability/?${params.toString()}`, {
    method: 'GET',
    timeoutMs,
    storeId: sId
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
    store_id: sId,
    pickup_pincode: cfg.pickupPincode,
    pickup_location: resolvedPickupLoc,
    delivery_pincode: cleanPin,
    weight_kg: weightKg,
    dimensions_cm: hasDims ? { length: normL, breadth: normB, height: normH } : null,
    declared_value_rupees: declaredInt,
    ...normalized
  };

  quoteCache.set(cacheKey, { expiresAt: Date.now() + QUOTE_CACHE_TTL_MS, value: result });
  return result;
};

/**
 * Compute combined Prepaid shipping + COD eligibility & fee in one call (parallelized).
 * COD freight (`cod_shipping_fee_paise`) and COD surcharge (`cod_fee_paise`) ALWAYS come
 * from the exact same eligible COD courier quote, never mixed with the Prepaid courier quote.
 */
const getCombinedDeliveryQuote = async ({
  storeId = 2,
  deliveryPincode,
  weightGrams = 500,
  dimensionsCm = null,
  declaredValueRupees = 0,
  pickupLocation = null,
  allowCod = true
} = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const [prepaid, codQuote] = await Promise.all([
    checkServiceabilityAndRate({
      storeId: sId,
      deliveryPincode,
      weightGrams,
      dimensionsCm,
      declaredValueRupees,
      pickupLocation,
      cod: false
    }),
    allowCod
      ? checkServiceabilityAndRate({
          storeId: sId,
          deliveryPincode,
          weightGrams,
          dimensionsCm,
          declaredValueRupees,
          pickupLocation,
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
      cod_shipping_fee_paise: 0,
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
    courier_id: prepaid.courier_id,
    courier_name: prepaid.courier_name,
    etd: prepaid.etd,
    cod_available: prepaid.serviceable && codAvailable,
    cod_shipping_fee_paise: (prepaid.serviceable && codAvailable) ? codQuote.shipping_fee_paise : 0,
    cod_fee_paise: (prepaid.serviceable && codAvailable) ? codQuote.cod_fee_paise : 0,
    cod_courier_id: codAvailable ? codQuote.courier_id : null,
    cod_courier_name: codAvailable ? codQuote.courier_name : null,
    cod_etd: codAvailable ? codQuote.etd : null
  };
};

/**
 * Create a Shiprocket adhoc forward order ONLY after verified Prepaid capture or confirmed COD order placement.
 */
const createAdhocOrder = async (orderData = {}, { storeId = 2 } = {}) => {
  const cfg = getShiprocketConfig(storeId);
  if (!cfg.enabled) {
    return {
      created: false, configured: cfg.configured, enabled: false, ambiguous: false, definite: true,
      status: 403, error: `Shiprocket dispatch is disabled for Store ${cfg.storeId} until credentials & pickup are verified.`,
      reason: 'shiprocket_disabled'
    };
  }
  if (!cfg.configured) {
    return {
      created: false, configured: false, ambiguous: false, definite: true,
      reason: 'Shiprocket credentials not configured', missing: cfg.missing
    };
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
    length: Math.max(1, Number(orderData.length_cm || 20)),
    breadth: Math.max(1, Number(orderData.breadth_cm || 20)),
    height: Math.max(1, Number(orderData.height_cm || 20)),
    weight: Math.max(0.5, Number(orderData.weight_kg || 0.5))
  };

  if (payload.payment_method === 'COD' && Number(orderData.cod_fee_rupees || 0) > 0) {
    // Include COD fee inside transaction_charges so Shiprocket collects exact grand total
    payload.transaction_charges = Number(orderData.cod_fee_rupees);
  }

  const res = await shiprocketRequest('/v1/external/orders/create/adhoc', {
    method: 'POST',
    body: payload,
    timeoutMs: 8000,
    storeId: cfg.storeId
  });

  if (!res.ok || !res.data || (!res.data.order_id && !res.data.shipment_id)) {
    const isAmbiguous = Boolean(res.ambiguous || (res.ok && (!res.data?.order_id && !res.data?.shipment_id)));
    return {
      created: false,
      configured: true,
      ambiguous: isAmbiguous,
      definite: !isAmbiguous,
      status: res.status,
      error: res.error || (res.ok ? 'Shiprocket returned malformed order response without order_id' : 'Shiprocket order creation failed'),
      raw: res.data || null
    };
  }

  return {
    created: true,
    configured: true,
    ambiguous: false,
    definite: false,
    shiprocket_order_id: res.data.order_id || null,
    shiprocket_shipment_id: res.data.shipment_id || null,
    awb_code: res.data.awb_code || null,
    courier_name: res.data.courier_name || null,
    raw: res.data
  };
};

const lookupOrdersBySearch = async (searchQuery, storeId = 2) => {
  const cleanQ = String(searchQuery || '').trim();
  if (!cleanQ) return { ok: false, orders: [], error: 'Search query is required' };
  const params = new URLSearchParams({ search: cleanQ });
  const res = await shiprocketRequest(`/v1/external/orders?${params.toString()}`, {
    method: 'GET',
    timeoutMs: 6000,
    storeId
  });
  const list = Array.isArray(res.data?.data) ? res.data.data : [];
  return {
    ok: Boolean(res.ok),
    ambiguous: Boolean(res.ambiguous),
    orders: list,
    data: res.data || null,
    error: res.error
  };
};

const getShiprocketOrderById = async (shiprocketOrderId, storeId = 2) => {
  const srId = parseInt(shiprocketOrderId, 10);
  if (isNaN(srId) || srId <= 0) return { ok: false, order: null, error: 'Valid Shiprocket order ID required' };
  const res = await shiprocketRequest(`/v1/external/orders/show/${srId}`, {
    method: 'GET',
    timeoutMs: 6000,
    storeId
  });
  return {
    ok: Boolean(res.ok && res.data?.data),
    ambiguous: Boolean(res.ambiguous),
    order: res.data?.data || null,
    data: res.data || null,
    error: res.error
  };
};

const assignAwb = async ({ shipmentId, courierId, storeId = 2 } = {}) => {
  if (!shipmentId) {
    return { assigned: false, ambiguous: false, definite: true, error: 'shipmentId is required' };
  }
  const body = { shipment_id: Number(shipmentId) };
  if (courierId) body.courier_id = Number(courierId);
  const res = await shiprocketRequest('/v1/external/courier/assign/awb', {
    method: 'POST',
    body,
    timeoutMs: 8000,
    storeId
  });
  const assigned = Boolean(res.ok && res.data?.awb_assign_status === 1);
  return {
    assigned,
    ambiguous: !assigned && Boolean(res.ambiguous),
    definite: !assigned && Boolean(res.definite),
    data: res.data || null,
    error: res.error || (!assigned ? (res.data?.message || 'Failed to assign AWB') : null)
  };
};

const cancelShiprocketOrder = async (shiprocketOrderIds = [], storeId = 2) => {
  const ids = (Array.isArray(shiprocketOrderIds) ? shiprocketOrderIds : [shiprocketOrderIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) return { cancelled: false, error: 'No valid Shiprocket order IDs' };

  const res = await shiprocketRequest('/v1/external/orders/cancel', {
    method: 'POST',
    body: { ids },
    timeoutMs: 6000,
    storeId
  });
  return {
    cancelled: Boolean(res.ok),
    ambiguous: Boolean(res.ambiguous),
    data: res.data || null,
    error: res.error
  };
};

const trackByAwb = async (awbCode, storeId = 2) => {
  const cleanAwb = String(awbCode || '').trim();
  if (!cleanAwb) return { tracked: false, error: 'AWB code is required' };
  const res = await shiprocketRequest(`/v1/external/courier/track/awb/${encodeURIComponent(cleanAwb)}`, {
    method: 'GET',
    timeoutMs: 6000,
    storeId
  });
  return {
    tracked: Boolean(res.ok && res.data),
    data: res.data || null,
    error: res.error
  };
};

const fetchPickupLocations = async ({ storeId = 2, forceRefresh = false } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cached = pickupCacheByStore.get(sId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const res = await shiprocketRequest('/v1/external/settings/company/pickup', {
    method: 'GET',
    timeoutMs: 6000,
    storeId: sId
  });
  const locations = res.data?.data?.shipping_address;
  const result = {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    locations: Array.isArray(locations) ? locations : [],
    data: res.data || null,
    error: res.error
  };
  if (result.ok) {
    pickupCacheByStore.set(sId, { expiresAt: Date.now() + PICKUP_CACHE_TTL_MS, value: result });
  }
  return result;
};

/**
 * Verifies pickup location availability & verification flags against Shiprocket API before creating shipments.
 */
const verifyPickupLocation = async ({ storeId = 2, pickupLocation = null, forceRefresh = false } = {}) => {
  const cfg = getShiprocketConfig(storeId);
  if (!cfg.configured) {
    return { verified: false, status: 'unconfigured', pickupLocation: null, reason: 'SHIPROCKET_UNCONFIGURED' };
  }
  const targetName = String(pickupLocation || cfg.pickupLocation || 'Primary').trim();
  const res = await fetchPickupLocations({ storeId: cfg.storeId, forceRefresh });
  if (!res.ok) {
    return {
      verified: false,
      status: 'unavailable',
      pickupLocation: targetName,
      reason: 'PICKUP_LOCATION_LOOKUP_FAILED',
      error: res.error
    };
  }
  if (!Array.isArray(res.locations) || res.locations.length === 0) {
    return {
      verified: false,
      status: 'empty',
      pickupLocation: targetName,
      reason: 'PICKUP_LOCATIONS_EMPTY'
    };
  }

  const matched = res.locations.find(
    (loc) => String(loc.pickup_location || '').trim().toLowerCase() === targetName.toLowerCase()
  );
  if (!matched) {
    return {
      verified: false,
      status: 'missing',
      pickupLocation: targetName,
      reason: 'PICKUP_LOCATION_NOT_FOUND',
      availableLocations: res.locations.map((l) => l.pickup_location).filter(Boolean)
    };
  }

  const phoneUnverified = matched.phone_verified !== undefined && Number(matched.phone_verified) === 0;
  const inactive = matched.status !== undefined && Number(matched.status) === 0;
  if (phoneUnverified || inactive) {
    return {
      verified: false,
      status: 'unverified',
      pickupLocation: matched.pickup_location,
      location: matched,
      reason: phoneUnverified ? 'PICKUP_PHONE_UNVERIFIED' : 'PICKUP_LOCATION_INACTIVE'
    };
  }

  return {
    verified: true,
    status: 'verified',
    pickupLocation: matched.pickup_location,
    location: matched,
    reason: null
  };
};

const requestPickup = async ({ shipmentId, pickupDate = null, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shipmentId) ? shipmentId : [shipmentId])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { scheduled: false, pickup_status: 'invalid_shipment_id', ambiguous: false, error: 'shipmentId is required' };
  }
  const body = { shipment_id: ids };
  if (pickupDate && /^\d{4}-\d{2}-\d{2}$/.test(String(pickupDate).trim())) {
    body.pickup_date = [String(pickupDate).trim()];
  }
  const res = await shiprocketRequest('/v1/external/courier/generate/pickup', {
    method: 'POST',
    body,
    timeoutMs: 8000,
    storeId
  });
  const pStatus = res.data?.pickup_status;
  const scheduled = Boolean(res.ok && (pStatus === 1 || pStatus === true || res.data?.response?.pickup_scheduled_date));
  return {
    scheduled,
    ambiguous: !scheduled && Boolean(res.ambiguous),
    pickup_status: scheduled ? 'scheduled' : (res.configured === false ? 'unconfigured' : 'failed'),
    pickup_scheduled_date: res.data?.response?.pickup_scheduled_date || pickupDate || null,
    pickup_token_number: res.data?.response?.pickup_token_number || null,
    data: res.data || null,
    error: scheduled ? null : (res.error || res.data?.message || 'Shiprocket pickup booking failed')
  };
};

const generateLabel = async ({ shipmentIds, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { generated: false, label_url: null, error: 'shipmentIds are required' };
  }
  const res = await shiprocketRequest('/v1/external/courier/generate/label', {
    method: 'POST',
    body: { shipment_id: ids },
    timeoutMs: 8000,
    storeId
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

const generateManifest = async ({ shipmentIds, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) {
    return { generated: false, manifest_url: null, error: 'shipmentIds are required' };
  }
  const res = await shiprocketRequest('/v1/external/manifests/generate', {
    method: 'POST',
    body: { shipment_id: ids },
    timeoutMs: 8000,
    storeId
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

const printManifest = async ({ shiprocketOrderIds, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shiprocketOrderIds) ? shiprocketOrderIds : [shiprocketOrderIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) return { printed: false, manifest_url: null, error: 'shiprocketOrderIds are required' };
  const res = await shiprocketRequest('/v1/external/manifests/print', {
    method: 'POST',
    body: { order_ids: ids },
    timeoutMs: 8000,
    storeId
  });
  const manifestUrl = res.data?.manifest_url || null;
  return {
    printed: Boolean(res.ok && manifestUrl),
    manifest_url: manifestUrl,
    data: res.data || null,
    error: manifestUrl ? null : (res.error || res.data?.message || 'Failed to print manifest')
  };
};

const printOrderInvoice = async ({ shiprocketOrderIds, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shiprocketOrderIds) ? shiprocketOrderIds : [shiprocketOrderIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) return { generated: false, invoice_url: null, error: 'shiprocketOrderIds are required' };
  const res = await shiprocketRequest('/v1/external/orders/print/invoice', {
    method: 'POST',
    body: { ids },
    timeoutMs: 8000,
    storeId
  });
  const invoiceUrl = res.data?.invoice_url || null;
  return {
    generated: Boolean(res.ok && (res.data?.is_invoice_created || invoiceUrl)),
    invoice_url: invoiceUrl,
    data: res.data || null,
    error: invoiceUrl ? null : (res.error || res.data?.message || 'Failed to generate Shiprocket invoice')
  };
};

const generateCombinedLabelInvoice = async ({ shipmentIds, storeId = 2 } = {}) => {
  const ids = (Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds])
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id) && id > 0);
  if (ids.length === 0) return { generated: false, url: null, error: 'shipmentIds are required' };
  const res = await shiprocketRequest('/v1/external/courier/generate/label-invoice', {
    method: 'POST',
    body: { shipment_id: ids },
    timeoutMs: 8000,
    storeId
  });
  const url = res.data?.label_url || res.data?.url || null;
  return {
    generated: Boolean(res.ok && url),
    url,
    data: res.data || null,
    error: url ? null : (res.error || res.data?.message || 'Failed to generate combined label-invoice PDF')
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

const computeEligiblePickupDate = ({ cutoffIst = '14:00:00', carrierPickupDates = null, now = new Date() } = {}) => {
  const istOffsetMs = 330 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const parts = String(cutoffIst || '14:00:00').trim().split(':').map((n) => parseInt(n, 10));
  const cutHour = Number.isFinite(parts[0]) ? parts[0] : 14;
  const cutMin = Number.isFinite(parts[1]) ? parts[1] : 0;

  const currentMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  const cutoffMinutes = cutHour * 60 + cutMin;
  const sameDayMissed = currentMinutes >= cutoffMinutes;

  const formatIstDate = (d) => d.toISOString().slice(0, 10);
  const candidate = new Date(istNow.getTime());
  if (sameDayMissed) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  // Never assume Sunday pickup unless carrier explicitly supplied Sunday in carrierPickupDates
  const validCarrierDates = Array.isArray(carrierPickupDates)
    ? carrierPickupDates.map((d) => String(d).trim().slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
    : [];

  if (validCarrierDates.length > 0) {
    const earliestAllowed = formatIstDate(candidate);
    const matching = validCarrierDates.find((d) => d >= earliestAllowed);
    if (matching) {
      return {
        pickupDate: matching,
        confirmedByCarrier: true,
        sameDayAssumed: false,
        afterCutoff: sameDayMissed,
        source: 'carrier_availability'
      };
    }
  }

  // Never fabricate or infer confirmed carrier pickup slots from weekday arithmetic alone
  return {
    pickupDate: null,
    confirmedByCarrier: false,
    sameDayAssumed: false,
    afterCutoff: sameDayMissed,
    source: 'carrier_dates_unavailable'
  };
};

const getNdrShipments = async ({ storeId = 2, page = 1, perPage = 25 } = {}) => {
  const res = await shiprocketRequest(`/v1/external/ndr/all?page=${encodeURIComponent(page)}&per_page=${encodeURIComponent(perPage)}`, {
    method: 'GET',
    timeoutMs: 8000,
    storeId
  });
  return {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    shipments: Array.isArray(res.data?.data) ? res.data.data : [],
    data: res.data || null,
    error: res.ok ? null : (res.error || res.data?.message || 'Unable to fetch Shiprocket NDR shipments')
  };
};

const submitNdrAction = async ({ storeId = 2, awbCode, action = 're-attempt', comments = '', deferredDate = null } = {}) => {
  const cleanAwb = String(awbCode || '').trim();
  if (!cleanAwb) {
    return { submitted: false, error: 'awbCode is required' };
  }
  const normalizedAction = String(action || 're-attempt').trim().toLowerCase() === 'return' ? 'return' : 're-attempt';
  const body = { action: normalizedAction };
  if (comments && String(comments).trim()) body.comments = String(comments).trim().slice(0, 240);
  if (deferredDate && /^\d{4}-\d{2}-\d{2}$/.test(String(deferredDate).trim())) {
    body.deferred_date = String(deferredDate).trim();
  }
  const res = await shiprocketRequest(`/v1/external/ndr/${encodeURIComponent(cleanAwb)}/action`, {
    method: 'POST',
    body,
    timeoutMs: 8000,
    storeId
  });
  return {
    submitted: Boolean(res.ok),
    ambiguous: !res.ok && Boolean(res.ambiguous),
    data: res.data || null,
    error: res.ok ? null : (res.error || res.data?.message || 'Failed to submit NDR action')
  };
};

const createReturnOrder = async ({ storeId = 2, returnOrder } = {}) => {
  if (!returnOrder || !returnOrder.order_id) {
    return { created: false, error: 'Valid return order details are required' };
  }
  const res = await shiprocketRequest('/v1/external/orders/create/return', {
    method: 'POST',
    body: returnOrder,
    timeoutMs: 10000,
    storeId
  });
  const created = Boolean(res.ok && (res.data?.order_id || res.data?.shipment_id));
  return {
    created,
    ambiguous: !created && Boolean(res.ambiguous),
    shiprocket_order_id: res.data?.order_id || null,
    shiprocket_shipment_id: res.data?.shipment_id || null,
    status: res.data?.status || null,
    data: res.data || null,
    error: created ? null : (res.error || res.data?.message || 'Failed to create Shiprocket return order')
  };
};

const getWalletBalance = async ({ storeId = 2 } = {}) => {
  const res = await shiprocketRequest('/v1/external/account/details/wallet-balance', {
    method: 'GET',
    timeoutMs: 6000,
    storeId
  });
  const balanceRaw = res.data?.data?.balance_amount ?? res.data?.balance_amount ?? null;
  return {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    balance_rupees: balanceRaw !== null && balanceRaw !== undefined ? Number(balanceRaw) : null,
    data: res.data || null,
    error: res.ok ? null : (res.error || res.data?.message || 'Unable to fetch Shiprocket wallet balance')
  };
};

const getWalletStatement = async ({ storeId = 2, page = 1, perPage = 25 } = {}) => {
  const res = await shiprocketRequest(`/v1/external/account/details/statement?page=${encodeURIComponent(page)}&per_page=${encodeURIComponent(perPage)}`, {
    method: 'GET',
    timeoutMs: 8000,
    storeId
  });
  return {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    transactions: Array.isArray(res.data?.data) ? res.data.data : [],
    data: res.data || null,
    error: res.ok ? null : (res.error || res.data?.message || 'Unable to fetch Shiprocket wallet statement')
  };
};

const verifyWebhookToken = (headerToken, storeId = 2) => {
  const cfg = getShiprocketConfig(storeId);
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
  setShiprocketTransportForTest,
  getAuthToken,
  checkServiceabilityAndRate,
  getCombinedDeliveryQuote,
  createAdhocOrder,
  lookupOrdersBySearch,
  getShiprocketOrderById,
  assignAwb,
  fetchPickupLocations,
  verifyPickupLocation,
  computeEligiblePickupDate,
  requestPickup,
  generateLabel,
  generateManifest,
  printManifest,
  printOrderInvoice,
  generateCombinedLabelInvoice,
  cancelShiprocketOrder,
  trackByAwb,
  getNdrShipments,
  submitNdrAction,
  createReturnOrder,
  getWalletBalance,
  getWalletStatement,
  normalizeShiprocketTrackingStatus,
  verifyWebhookToken
};
