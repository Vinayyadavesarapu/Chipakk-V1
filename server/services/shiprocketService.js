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
const CHANNEL_CACHE_TTL_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 8 * 24 * 60 * 60 * 1000; // Refresh proactively before 10-day Shiprocket expiry
const DISPATCH_EVIDENCE_MAX_AGE_MS = 60 * 1000;
const HISTORICAL_DEFAULT_CHANNEL_ID = 13324889;
const DISPATCH_EVIDENCE_SYM = Symbol('shiprocket_dispatch_verified_evidence');
const PICKUP_EVIDENCE_SYM = Symbol('shiprocket_pickup_verified_evidence');
const CHANNEL_EVIDENCE_SYM = Symbol('shiprocket_channel_verified_evidence');

const tokenCacheByStore = new Map();
const inFlightAuthByStore = new Map();
const lastAuthErrorByStore = new Map();
const pickupCacheByStore = new Map();
const channelCacheByStore = new Map();
const quoteCache = new Map();
let testShiprocketTransport = null;

/**
 * Sets an optional mock HTTP transport for isolated dev/test execution without touching global.fetch.
 */
const setShiprocketTransportForTest = (fn) => {
  testShiprocketTransport = typeof fn === 'function' ? fn : null;
};

const getHttpFetch = () => testShiprocketTransport || global.fetch;

const parseStrictBoolean = (raw) => {
  if (raw === true || raw === 1) return true;
  if (raw === false || raw === 0 || raw === undefined || raw === null) return false;
  const s = String(raw).trim().toLowerCase();
  return s === 'true' || s === '1';
};

const parseStrictPositiveInt = (raw) => {
  if (raw === undefined || raw === null) return { provided: false, valid: true, value: null };
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    return { provided: true, valid: false, value: null };
  }
  const str = String(raw).trim();
  if (str === '') return { provided: false, valid: true, value: null };
  if (!/^\d+$/.test(str)) return { provided: true, valid: false, value: null };
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: num };
};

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
  const rawPickupId = String(process.env[`${prefix}_PICKUP_ID`] || '').trim();
  const parsedPickupId = /^\d+$/.test(rawPickupId) ? parseInt(rawPickupId, 10) : null;
  const pickupAddress = String(process.env[`${prefix}_PICKUP_ADDRESS`] || '').trim() || null;
  const rawCompanyId = String(process.env[`${prefix}_COMPANY_ID`] || '').trim();
  const parsedCompanyId = /^\d+$/.test(rawCompanyId) ? parseInt(rawCompanyId, 10) : null;
  const rawChannelId = String(process.env[`${prefix}_CHANNEL_ID`] || '').trim();
  const parsedChannelId = /^\d+$/.test(rawChannelId) ? parseInt(rawChannelId, 10) : null;
  const brandName = String(process.env[`${prefix}_BRAND_NAME`] || (sId === 1 ? 'CHIPAKK' : 'THE MARSHANS')).trim();
  const webhookSecret = String(process.env[`${prefix}_WEBHOOK_SECRET`] || '').trim();
  const sharedWebhookSecret = String(process.env.SHIPROCKET_WEBHOOK_SECRET || '').trim();
  const requireOtp = parseStrictBoolean(process.env[`${prefix}_REQUIRE_PICKUP_OTP`]);
  const apiOnlyPickupAllowed = parseStrictBoolean(process.env[`${prefix}_API_ONLY_PICKUP_ALLOWED`]);
  const rawRequireVerified = process.env[`${prefix}_REQUIRE_VERIFIED_PICKUP`];
  const requireVerifiedPickup = rawRequireVerified === undefined
    ? true
    : parseStrictBoolean(rawRequireVerified);

  const missing = [];
  if (!email) missing.push(`${prefix}_EMAIL`);
  if (!password) missing.push(`${prefix}_PASSWORD`);
  if (!/^\d{6}$/.test(pickupPincode)) missing.push(`${prefix}_PICKUP_PINCODE`);

  const enabled = sId === 1
    ? parseStrictBoolean(process.env.CHIPAKK_SHIPROCKET_ENABLED)
    : String(process.env.MARSHANS_SHIPROCKET_ENABLED || 'true').trim().toLowerCase() !== 'false';

  return {
    storeId: sId,
    enabled,
    baseUrl,
    email,
    password,
    pickupPincode,
    pickupLocation,
    pickupLocationId: parsedPickupId,
    pickupAddress,
    companyId: parsedCompanyId,
    channelId: parsedChannelId,
    brandName,
    webhookSecret,
    sharedWebhookSecret,
    requireOtp,
    apiOnlyPickupAllowed,
    requireVerifiedPickup,
    configured: missing.length === 0,
    missing
  };
};

/**
 * Validates that Store 1 & Store 2 never share the same Shiprocket Custom Channel ID,
 * never use the unbranded historical default channel (13324889) for new dispatch,
 * and always bind their own explicit channel_id and seller company_id from authoritative config.
 */
const checkSharedSellerChannelIsolation = (storeId, overrideChannelId = null, overrideCompanyId = null) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const opts = (overrideChannelId && typeof overrideChannelId === 'object' && !Array.isArray(overrideChannelId))
    ? overrideChannelId
    : { channelId: overrideChannelId, companyId: overrideCompanyId };

  const storeCfg = opts.storeConfig || getShiprocketConfig(sId);
  const peerStoreId = sId === 1 ? 2 : 1;
  const peerCfg = opts.peerConfig || getShiprocketConfig(peerStoreId);

  if (storeCfg?.settings_conflict) {
    return {
      isolated: false,
      code: storeCfg.settings_conflict.code || 'SETTINGS_CONFLICT',
      reason: storeCfg.settings_conflict.message || `Store ${sId} has conflicting DB and environment Shiprocket settings.`
    };
  }

  const sess1 = tokenCacheByStore.get(1) || null;
  const sess2 = tokenCacheByStore.get(2) || null;
  const reqCid = opts.companyId !== undefined && opts.companyId !== null && String(opts.companyId).trim() !== ''
    ? parseInt(opts.companyId, 10)
    : null;
  const reqChan = opts.channelId !== undefined && opts.channelId !== null && String(opts.channelId).trim() !== ''
    ? parseInt(opts.channelId, 10)
    : null;

  const myBaseCid = storeCfg.companyId ?? storeCfg.shiprocket_company_id ?? null;
  const peerBaseCid = opts.peerCompanyId ?? peerCfg.companyId ?? peerCfg.shiprocket_company_id ?? null;
  const mySessCid = (sId === 1 ? sess1 : sess2)?.companyId || null;
  const activeCid = reqCid || myBaseCid || mySessCid || null;
  const peerCid = peerBaseCid || (peerStoreId === 1 ? sess1 : sess2)?.companyId || null;

  const myBaseChan = storeCfg.channelId ?? storeCfg.shiprocket_channel_id ?? null;
  const peerBaseChan = opts.peerChannelId ?? peerCfg.channelId ?? peerCfg.shiprocket_channel_id ?? null;
  const activeChan = reqChan || myBaseChan || null;
  const peerChan = peerBaseChan || null;

  if (!activeChan || !Number.isFinite(Number(activeChan)) || Number(activeChan) <= 0) {
    return {
      isolated: false,
      code: 'SHIPROCKET_CHANNEL_ID_REQUIRED',
      reason: `Store ${sId} requires an explicit store-specific Shiprocket Custom channel_id before shipment creation.`
    };
  }
  if (Number(activeChan) === HISTORICAL_DEFAULT_CHANNEL_ID) {
    return {
      isolated: false,
      code: 'LEGACY_DEFAULT_CHANNEL_FORBIDDEN',
      reason: `Historical default Shiprocket channel ${HISTORICAL_DEFAULT_CHANNEL_ID} cannot be used for new Store ${sId} shipment creation.`
    };
  }
  if (!activeCid || !Number.isFinite(Number(activeCid)) || Number(activeCid) <= 0) {
    return {
      isolated: false,
      code: 'SELLER_COMPANY_ID_REQUIRED',
      reason: `Store ${sId} requires explicit seller company_id verification before shipment creation.`
    };
  }

  if (peerChan && Number(activeChan) === Number(peerChan)) {
    return {
      isolated: false,
      code: 'SHARED_SELLER_CHANNEL_CONFLICT',
      reason: `CHIPAKK (Store 1) and THE MARSHANS (Store 2) cannot share Shiprocket channel_id ${activeChan}.`
    };
  }
  if (activeCid && peerCid && Number(activeCid) === Number(peerCid) && (!peerChan || Number(activeChan) === Number(peerChan))) {
    return {
      isolated: false,
      code: 'CHANNEL_ID_REQUIRED_FOR_SHARED_SELLER',
      reason: `Store ${sId} and Store ${peerStoreId} both share seller company_id ${activeCid}; both stores require distinct configured channel_ids.`
    };
  }
  return { isolated: true, code: null, reason: null };
};

const clearCaches = (storeId = null) => {
  if (storeId === null || storeId === undefined) {
    tokenCacheByStore.clear();
    inFlightAuthByStore.clear();
    lastAuthErrorByStore.clear();
    pickupCacheByStore.clear();
    channelCacheByStore.clear();
    quoteCache.clear();
    return;
  }
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  tokenCacheByStore.delete(sId);
  inFlightAuthByStore.delete(sId);
  lastAuthErrorByStore.delete(sId);
  pickupCacheByStore.delete(sId);
  channelCacheByStore.delete(sId);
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

      const rawComp = data.company_id !== undefined && data.company_id !== null ? String(data.company_id).trim() : '';
      const companyId = /^\d+$/.test(rawComp) && parseInt(rawComp, 10) > 0 ? parseInt(rawComp, 10) : null;
      const sellerUserId = (data.id !== undefined && data.id !== null && /^\d+$/.test(String(data.id).trim()))
        ? parseInt(String(data.id).trim(), 10)
        : null;
      tokenCacheByStore.set(cfg.storeId, {
        cacheKey,
        token: data.token,
        companyId,
        sellerUserId,
        authEmail: data.email ? String(data.email).trim() : null,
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
  pickupPincode = null,
  includeCourierCandidates = false,
  forceRefresh = false,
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

  if (pickupPincode != null && (!/^\d{6}$/.test(String(pickupPincode)) || String(pickupPincode) !== String(cfg.pickupPincode))) {
    return { available: false, serviceable: false, reason: 'PICKUP_PINCODE_CONFLICT' };
  }
  const weightKg = includeCourierCandidates
    ? Math.max(0.5, Math.ceil(Number(weightGrams) / 10) / 100)
    : Math.max(0.5, Number(((Math.max(Number(weightGrams) || 500, 100)) / 1000).toFixed(2)));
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
  if (!forceRefresh && !includeCourierCandidates && cached && cached.expiresAt > Date.now()) {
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
    ...normalized,
    ...(includeCourierCandidates ? { couriers: Array.isArray(res.data?.data?.available_courier_companies) ? res.data.data.available_courier_companies : [] } : {})
  };

  if (!includeCourierCandidates) quoteCache.set(cacheKey, { expiresAt: Date.now() + QUOTE_CACHE_TTL_MS, value: result });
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
 * Validates non-forgable dispatch evidence freshness (<= 60s) and exact match
 * against authoritative store config for both pickup and channel ownership.
 */
const isDispatchEvidenceValid = (evidence, {
  storeId,
  authCfg,
  maxAgeMs = DISPATCH_EVIDENCE_MAX_AGE_MS
} = {}) => {
  if (!evidence || evidence[DISPATCH_EVIDENCE_SYM] !== true) return false;
  if (Number(evidence.storeId) !== Number(storeId)) return false;
  if (!Number.isFinite(evidence.verifiedAtMs) || (Date.now() - evidence.verifiedAtMs) > maxAgeMs) return false;

  const p = evidence.pickupCheck;
  const c = evidence.channelCheck;
  if (!p || p[PICKUP_EVIDENCE_SYM] !== true || p.verified !== true) return false;
  if (!c || c[CHANNEL_EVIDENCE_SYM] !== true || c.verified !== true) return false;

  const expLoc = String(authCfg.pickupLocation || 'Primary').trim().toLowerCase();
  if (String(p.pickupLocation || '').trim().toLowerCase() !== expLoc) return false;
  if (authCfg.pickupLocationId && Number(p.pickupLocationId) !== Number(authCfg.pickupLocationId)) return false;
  if (authCfg.pickupPincode && String(p.pickupPincode || '').trim() !== String(authCfg.pickupPincode).trim()) return false;
  if (authCfg.pickupAddress) {
    const expAddrNorm = normalizePickupAddrText(authCfg.pickupAddress);
    const evAddrNorm = normalizePickupAddrText(p.pickupFullAddressNormalized || p.pickupAddress || '');
    if (!expAddrNorm || !evAddrNorm || expAddrNorm !== evAddrNorm) return false;
  }
  if (authCfg.companyId && Number(p.sellerCompanyId) !== Number(authCfg.companyId)) return false;
  if (Boolean(p.api_only_authorized) !== Boolean(!authCfg.requireOtp && authCfg.apiOnlyPickupAllowed)) return false;

  if (!authCfg.channelId || Number(c.channelId) !== Number(authCfg.channelId)) return false;
  if (Number(c.channelId) === HISTORICAL_DEFAULT_CHANNEL_ID) return false;
  if (authCfg.companyId && Number(c.sellerCompanyId) !== Number(authCfg.companyId)) return false;
  if (authCfg.brandName) {
    const expBrand = normalizePickupAddrText(authCfg.brandName);
    const evBrand = normalizePickupAddrText(c.channelName || c.brandName || '');
    if (!evBrand || (evBrand !== expBrand && !evBrand.includes(expBrand))) return false;
  }
  return true;
};

/**
 * Resolves authoritative per-store config combining DB store_logistics_settings (when installed)
 * and env vars, failing closed on DB-vs-env disagreement without peeking peer caches for defaults.
 */
const resolveAuthoritativeStoreConfig = async (storeId = 2) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const peerId = sId === 1 ? 2 : 1;
  const cfg = getShiprocketConfig(sId);
  const peerBase = getShiprocketConfig(peerId);
  let storeDbCfg = null;
  let peerDbCfg = null;
  let dbConflict = null;

  const fulfillmentService = require('./fulfillmentService');
  if (typeof fulfillmentService.getEffectiveStoreLogisticsSettings === 'function') {
    let sRes = null;
    let pRes = null;
    try {
      [sRes, pRes] = await Promise.all([
        fulfillmentService.getEffectiveStoreLogisticsSettings(sId, { strict: true }),
        fulfillmentService.getEffectiveStoreLogisticsSettings(peerId, { strict: true })
      ]);
    } catch (cfgErr) {
      // Never swallow DB/peer settings errors in production or real DB environments;
      // only tolerate ECONNREFUSED/ENOTFOUND/ER_ACCESS_DENIED_ERROR in DB-less unit test runs.
      const rootCode = cfgErr?.causeCode || cfgErr?.code || cfgErr?.errors?.[0]?.code || '';
      const dbMissingInUnitTest = process.env.NODE_ENV !== 'production' &&
        ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(rootCode);
      if (!dbMissingInUnitTest) {
        throw cfgErr;
      }
    }
    if (sRes) {
      if (sRes.settings_conflict) dbConflict = sRes.settings_conflict;
      storeDbCfg = {
        ...cfg,
        pickupLocation: sRes.pickup_location_name || cfg.pickupLocation,
        pickupLocationId: sRes.pickup_location_id ?? cfg.pickupLocationId,
        pickupAddress: sRes.pickup_address || cfg.pickupAddress,
        pickupPincode: sRes.pickup_pincode || cfg.pickupPincode,
        companyId: sRes.shiprocket_company_id ?? cfg.companyId,
        channelId: sRes.shiprocket_channel_id ?? cfg.channelId,
        brandName: sRes.brand_name || cfg.brandName,
        apiOnlyPickupAllowed: Boolean(sRes.api_only_pickup_allowed),
        settings_conflict: sRes.settings_conflict || null
      };
    }
    if (pRes) {
      peerDbCfg = {
        ...peerBase,
        pickupLocation: pRes.pickup_location_name || peerBase.pickupLocation,
        pickupLocationId: pRes.pickup_location_id ?? peerBase.pickupLocationId,
        pickupAddress: pRes.pickup_address || peerBase.pickupAddress,
        pickupPincode: pRes.pickup_pincode || peerBase.pickupPincode,
        companyId: pRes.shiprocket_company_id ?? peerBase.companyId,
        channelId: pRes.shiprocket_channel_id ?? peerBase.channelId,
        brandName: pRes.brand_name || peerBase.brandName,
        apiOnlyPickupAllowed: Boolean(pRes.api_only_pickup_allowed),
        settings_conflict: pRes.settings_conflict || null
      };
    }
  }

  return {
    storeConfig: storeDbCfg || cfg,
    peerConfig: peerDbCfg || peerBase,
    settingsConflict: dbConflict
  };
};

/**
 * Create a Shiprocket adhoc forward order ONLY after verified Prepaid capture or confirmed COD order placement.
 */
const createAdhocOrder = async (orderData = {}, { storeId = 2, verificationEvidence = null, authoritativeSettings = null } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const resolvedAuth = authoritativeSettings
    ? {
        storeConfig: {
          ...getShiprocketConfig(sId),
          pickupLocation: authoritativeSettings.pickup_location_name ?? authoritativeSettings.pickupLocation ?? getShiprocketConfig(sId).pickupLocation,
          pickupLocationId: authoritativeSettings.pickup_location_id ?? authoritativeSettings.pickupLocationId ?? getShiprocketConfig(sId).pickupLocationId,
          pickupAddress: authoritativeSettings.pickup_address ?? authoritativeSettings.pickupAddress ?? getShiprocketConfig(sId).pickupAddress,
          pickupPincode: authoritativeSettings.pickup_pincode ?? authoritativeSettings.pickupPincode ?? getShiprocketConfig(sId).pickupPincode,
          companyId: authoritativeSettings.shiprocket_company_id ?? authoritativeSettings.companyId ?? getShiprocketConfig(sId).companyId,
          channelId: authoritativeSettings.shiprocket_channel_id ?? authoritativeSettings.channelId ?? getShiprocketConfig(sId).channelId,
          brandName: authoritativeSettings.brand_name ?? authoritativeSettings.brandName ?? getShiprocketConfig(sId).brandName,
          apiOnlyPickupAllowed: authoritativeSettings.api_only_pickup_allowed !== undefined
            ? parseStrictBoolean(authoritativeSettings.api_only_pickup_allowed)
            : getShiprocketConfig(sId).apiOnlyPickupAllowed,
          settings_conflict: authoritativeSettings.settings_conflict || null
        },
        peerConfig: null,
        settingsConflict: authoritativeSettings.settings_conflict || null
      }
    : await resolveAuthoritativeStoreConfig(sId);

  const cfg = resolvedAuth.storeConfig;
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
  if (resolvedAuth.settingsConflict || cfg.settings_conflict) {
    const conflict = resolvedAuth.settingsConflict || cfg.settings_conflict;
    return {
      created: false,
      configured: true,
      ambiguous: false,
      definite: true,
      status: 409,
      reason: conflict.code || 'SETTINGS_CONFLICT',
      error: conflict.message || 'Conflicting Shiprocket DB and environment configuration blocked dispatch.'
    };
  }

  // Never allow caller orderData to alter, weaken, or override authoritative pickup/channel/seller/API-only settings
  const hasConflictOverride = (
    (orderData.channel_id !== undefined && orderData.channel_id !== null && String(orderData.channel_id).trim() !== '' && Number(orderData.channel_id) !== Number(cfg.channelId)) ||
    (orderData.seller_company_id !== undefined && orderData.seller_company_id !== null && String(orderData.seller_company_id).trim() !== '' && Number(orderData.seller_company_id) !== Number(cfg.companyId)) ||
    (orderData.pickup_location_id !== undefined && orderData.pickup_location_id !== null && String(orderData.pickup_location_id).trim() !== '' && Number(orderData.pickup_location_id) !== Number(cfg.pickupLocationId)) ||
    (orderData.pickup_pincode !== undefined && orderData.pickup_pincode !== null && String(orderData.pickup_pincode).trim() !== '' && String(orderData.pickup_pincode).trim() !== String(cfg.pickupPincode || '').trim()) ||
    (orderData.pickup_location !== undefined && orderData.pickup_location !== null && String(orderData.pickup_location).trim() !== '' && String(orderData.pickup_location).trim().toLowerCase() !== String(cfg.pickupLocation || 'Primary').trim().toLowerCase()) ||
    (orderData.pickup_address !== undefined && orderData.pickup_address !== null && String(orderData.pickup_address).trim() !== '' && cfg.pickupAddress && normalizePickupAddrText(orderData.pickup_address) !== normalizePickupAddrText(cfg.pickupAddress)) ||
    (orderData.api_only_pickup_allowed !== undefined && orderData.api_only_pickup_allowed !== null && parseStrictBoolean(orderData.api_only_pickup_allowed) !== Boolean(cfg.apiOnlyPickupAllowed))
  );
  if (hasConflictOverride) {
    return {
      created: false,
      configured: true,
      ambiguous: false,
      definite: true,
      status: 403,
      reason: 'CALLER_SHIPPING_OVERRIDE_FORBIDDEN',
      error: 'Order payload attempted to override authoritative pickup, channel, seller, or API-only configuration.'
    };
  }

  let evidence = verificationEvidence;
  if (!isDispatchEvidenceValid(evidence, { storeId: cfg.storeId, authCfg: cfg })) {
    const freshCheck = await verifyDispatchPrerequisites({
      storeId: cfg.storeId,
      pickupLocation: cfg.pickupLocation,
      pickupLocationId: cfg.pickupLocationId,
      pickupAddress: cfg.pickupAddress,
      pickupPincode: cfg.pickupPincode,
      sellerCompanyId: cfg.companyId,
      apiOnlyPickupAllowed: cfg.apiOnlyPickupAllowed,
      channelId: cfg.channelId,
      brandName: cfg.brandName,
      storeConfig: cfg,
      peerConfig: resolvedAuth.peerConfig,
      forceRefresh: true
    });
    if (!freshCheck.verified) {
      return {
        created: false,
        configured: true,
        ambiguous: false,
        definite: true,
        status: 403,
        reason: freshCheck.reason,
        error: freshCheck.error || `Shiprocket dispatch blocked (${freshCheck.reason}).`,
        pickup_check: freshCheck.pickupCheck || null,
        channel_check: freshCheck.channelCheck || null
      };
    }
    evidence = freshCheck;
  }

  const verifiedPickup = evidence.pickupCheck;
  const verifiedChannel = evidence.channelCheck;

  const payload = {
    order_id: String(orderData.order_number || '').trim(),
    order_date: orderData.order_date || new Date().toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: verifiedPickup.pickupLocation,
    channel_id: verifiedChannel.channelId,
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

  const buyerCompanyName = String(orderData.buyer_company_name || orderData.billing_company_name || '').trim();
  if (buyerCompanyName) {
    // Shiprocket createOrder `company_name` represents the buyer's company, never merchant brand
    payload.company_name = buyerCompanyName.slice(0, 120);
  }
  if (orderData.invoice_number) {
    payload.invoice_number = String(orderData.invoice_number).trim().slice(0, 60);
  }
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

  const createdAwb = sanitizeAwbCode(res.data.awb_code || '');

  return {
    created: true,
    configured: true,
    ambiguous: false,
    definite: false,
    shiprocket_order_id: res.data.order_id || null,
    shiprocket_shipment_id: res.data.shipment_id || null,
    awb_code: createdAwb || null,
    courier_name: res.data.courier_name || null,
    seller_company_id: verifiedPickup.sellerCompanyId || tokenCacheByStore.get(cfg.storeId)?.companyId || null,
    pickup_location_id: verifiedPickup.pickupLocationId || null,
    phone_verified: verifiedPickup.phone_verified,
    channel_id: verifiedChannel.channelId,
    brand_name: verifiedChannel.channelName || cfg.brandName || null,
    raw: res.data
  };
};

const lookupOrdersBySearch = async (searchQueryOrOpts, storeId = 2) => {
  const opts = (searchQueryOrOpts && typeof searchQueryOrOpts === 'object' && !Array.isArray(searchQueryOrOpts))
    ? searchQueryOrOpts
    : { searchQuery: searchQueryOrOpts, storeId };
  const sId = parseInt(opts.storeId !== undefined ? opts.storeId : storeId, 10) === 1 ? 1 : 2;
  const cleanQ = String(opts.searchQuery || '').trim();
  if (!cleanQ) return { ok: false, orders: [], sellerCompanyId: null, error: 'Search query is required' };
  const params = new URLSearchParams({ search: cleanQ });
  const res = await shiprocketRequest(`/v1/external/orders?${params.toString()}`, {
    method: 'GET',
    timeoutMs: 6000,
    storeId: sId
  });
  const sellerCompanyId = tokenCacheByStore.get(sId)?.companyId || null;
  if (!res.ok) {
    return {
      ok: false,
      ambiguous: Boolean(res.ambiguous),
      orders: [],
      sellerCompanyId,
      data: res.data || null,
      error: res.error || 'Shiprocket search lookup failed'
    };
  }
  if (!res.data || typeof res.data !== 'object' || !Array.isArray(res.data.data)) {
    return {
      ok: false,
      ambiguous: true,
      malformed: true,
      orders: [],
      sellerCompanyId,
      data: res.data || null,
      error: 'Shiprocket search returned malformed payload (missing data array); cannot verify remote absence.'
    };
  }
  const list = res.data.data;
  const pagination = res.data.meta?.pagination;
  if (pagination && typeof pagination === 'object') {
    const totalPages = Number(pagination.total_pages || 1);
    const total = Number(pagination.total ?? list.length);
    if ((Number.isFinite(totalPages) && totalPages > 1) || (Number.isFinite(total) && list.length < total)) {
      return {
        ok: false,
        ambiguous: true,
        incomplete: true,
        orders: list,
        sellerCompanyId,
        data: res.data,
        error: `Shiprocket search returned truncated page (${list.length}/${total}, ${totalPages} pages); cannot confirm absence.`
      };
    }
  }
  return {
    ok: true,
    exhaustive: true,
    ambiguous: false,
    orders: list,
    sellerCompanyId,
    data: res.data,
    error: null
  };
};

const getShiprocketOrderById = async (shiprocketOrderIdOrOpts, storeId = 2) => {
  const opts = (shiprocketOrderIdOrOpts && typeof shiprocketOrderIdOrOpts === 'object' && !Array.isArray(shiprocketOrderIdOrOpts))
    ? shiprocketOrderIdOrOpts
    : { shiprocketOrderId: shiprocketOrderIdOrOpts, storeId };
  const sId = parseInt(opts.storeId !== undefined ? opts.storeId : storeId, 10) === 1 ? 1 : 2;
  const parsedSrId = parseStrictPositiveInt(opts.shiprocketOrderId);
  if (!parsedSrId.provided || !parsedSrId.valid) {
    return { ok: false, order: null, sellerCompanyId: null, error: 'Valid Shiprocket order ID required' };
  }
  const srId = parsedSrId.value;
  const res = await shiprocketRequest(`/v1/external/orders/show/${srId}`, {
    method: 'GET',
    timeoutMs: 6000,
    storeId: sId
  });
  const sellerCompanyId = tokenCacheByStore.get(sId)?.companyId || null;
  if (!res.ok) {
    return {
      ok: false,
      ambiguous: Boolean(res.ambiguous),
      order: null,
      sellerCompanyId,
      data: res.data || null,
      error: res.error || 'Shiprocket order lookup failed'
    };
  }
  const orderObj = res.data?.data;
  if (!orderObj || typeof orderObj !== 'object' || Array.isArray(orderObj)) {
    return {
      ok: false,
      ambiguous: true,
      malformed: true,
      order: null,
      sellerCompanyId,
      data: res.data || null,
      error: 'Shiprocket order lookup returned malformed payload.'
    };
  }
  return {
    ok: true,
    ambiguous: false,
    order: orderObj,
    sellerCompanyId,
    data: res.data,
    error: null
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
  const res = await shiprocketRequest('/v1/external/settings/company/pickup?isActive=1&is_order_creation=1', {
    method: 'GET',
    timeoutMs: 6000,
    storeId: sId
  });
  const locations = res.data?.data?.shipping_address;
  const sessionMeta = tokenCacheByStore.get(sId) || null;
  const respCompanyIdRaw = res.data?.data?.company_id ?? null;
  const respCompanyId = (respCompanyIdRaw !== null && /^\d+$/.test(String(respCompanyIdRaw).trim()) && parseInt(String(respCompanyIdRaw).trim(), 10) > 0)
    ? parseInt(String(respCompanyIdRaw).trim(), 10)
    : null;
  const sellerCompanyId = sessionMeta?.companyId || respCompanyId || null;

  const result = {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    locations: Array.isArray(locations) ? locations : [],
    sellerCompanyId,
    sellerUserId: sessionMeta?.sellerUserId || null,
    data: res.data || null,
    error: res.error
  };
  if (result.ok) {
    pickupCacheByStore.set(sId, { expiresAt: Date.now() + PICKUP_CACHE_TTL_MS, value: result });
  }
  return result;
};

const normalizePickupAddrText = (str) => String(str || '')
  .toLowerCase()
  .replace(/\bpin\s*code\b/g, ' ')
  .replace(/\bpincode\b/g, ' ')
  .replace(/\bpin\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const isConfirmedPickupActive = (rawStatus) => {
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') return false;
  if (typeof rawStatus === 'boolean') return rawStatus === true;
  if (typeof rawStatus === 'number') return rawStatus === 1 || rawStatus === 2;
  const norm = String(rawStatus).trim().toLowerCase();
  return norm === '1' || norm === '2' || norm === 'true' || norm === 'active' || norm === 'enabled';
};

const parsePhoneVerifiedState = (rawPhoneVerified) => {
  if (rawPhoneVerified === true || rawPhoneVerified === 1) return 'verified';
  if (rawPhoneVerified === false || rawPhoneVerified === 0) return 'unverified';
  if (rawPhoneVerified === undefined || rawPhoneVerified === null) return 'unknown';
  if (typeof rawPhoneVerified === 'number' || typeof rawPhoneVerified === 'object') return 'unknown';
  const norm = String(rawPhoneVerified).trim().toLowerCase();
  if (norm === '1' || norm === 'true' || norm === 'verified') return 'verified';
  if (norm === '0' || norm === 'false' || norm === 'unverified') return 'unverified';
  return 'unknown';
};

const parseOtpVerified = (rawPhoneVerified) => parsePhoneVerifiedState(rawPhoneVerified) === 'verified';

/**
 * Verifies pickup location availability, seller-account ownership, unique active row,
 * bound pickup ID, nickname, confirmed active status (1 or 2), complete normalized address,
 * PIN code, country, and contact details.
 * Per Shiprocket Ticket #10780636, Seller-Panel OTP (`phone_verified=0`) can be satisfied by
 * API-only eligibility ONLY when explicitly authorized per store AND bound to approved ID/address/PIN.
 * Keeps `phone_verified` / `otp_verified` truthfully distinct from `api_eligible` and `dispatch_eligible`.
 */
const verifyPickupLocation = async ({
  storeId = 2,
  pickupLocation = null,
  pickupLocationId = null,
  pickupAddress = null,
  pickupPincode = null,
  apiOnlyPickupAllowed = null,
  sellerCompanyId = null,
  forceRefresh = true,
  requireOtp = null
} = {}) => {
  const cfg = getShiprocketConfig(storeId);
  if (!cfg.configured) {
    return {
      verified: false,
      dispatch_eligible: false,
      api_eligible: false,
      otp_verified: false,
      phone_verified: false,
      api_only_authorized: cfg.apiOnlyPickupAllowed,
      active: false,
      status: 'unconfigured',
      pickupLocation: null,
      pickupLocationId: null,
      sellerCompanyId: null,
      reason: 'SHIPROCKET_UNCONFIGURED'
    };
  }

  const targetName = String(pickupLocation || cfg.pickupLocation || 'Primary').trim();
  const targetId = pickupLocationId !== null && pickupLocationId !== undefined && String(pickupLocationId).trim() !== ''
    ? parseInt(pickupLocationId, 10)
    : cfg.pickupLocationId;
  const expectedPincode = String(pickupPincode || cfg.pickupPincode || '').trim();
  const expectedAddress = String(pickupAddress || cfg.pickupAddress || '').trim() || null;
  const expectedCompanyId = (sellerCompanyId !== null && sellerCompanyId !== undefined && String(sellerCompanyId).trim() !== '')
    ? parseInt(sellerCompanyId, 10)
    : cfg.companyId;
  const enforceOtp = (requireOtp !== null && requireOtp !== undefined) ? parseStrictBoolean(requireOtp) : cfg.requireOtp;
  const explicitApiOnly = (apiOnlyPickupAllowed !== null && apiOnlyPickupAllowed !== undefined)
    ? parseStrictBoolean(apiOnlyPickupAllowed)
    : cfg.apiOnlyPickupAllowed;
  const apiOnlyAuthorized = !enforceOtp && explicitApiOnly;

  const fail = (reason, extra = {}) => ({
    verified: false,
    dispatch_eligible: false,
    api_eligible: false,
    otp_verified: false,
    phone_verified: false,
    api_only_authorized: apiOnlyAuthorized,
    active: false,
    status: 'unverified',
    pickupLocation: targetName,
    pickupLocationId: targetId || null,
    sellerCompanyId: null,
    reason,
    ...extra
  });

  const res = await fetchPickupLocations({ storeId: cfg.storeId, forceRefresh });
  if (!res.ok) {
    return fail('PICKUP_LOCATION_LOOKUP_FAILED', {
      status: 'unavailable',
      sellerCompanyId: res.sellerCompanyId || null,
      error: res.error || 'Shiprocket pickup location lookup failed.'
    });
  }
  if (!Array.isArray(res.locations) || res.locations.length === 0) {
    return fail('PICKUP_LOCATIONS_EMPTY', {
      status: 'empty',
      sellerCompanyId: res.sellerCompanyId || null
    });
  }

  const nameMatches = res.locations.filter(
    (loc) => String(loc.pickup_location || '').trim().toLowerCase() === targetName.toLowerCase()
  );
  const idMatches = targetId
    ? res.locations.filter((loc) => loc.id !== undefined && loc.id !== null && Number(loc.id) === Number(targetId))
    : [];

  if (nameMatches.length === 0 && idMatches.length === 0) {
    return fail('PICKUP_LOCATION_NOT_FOUND', {
      status: 'missing',
      sellerCompanyId: res.sellerCompanyId || null,
      availableLocations: res.locations.map((l) => l.pickup_location).filter(Boolean)
    });
  }

  if (targetId && idMatches.length > 1) {
    return fail('PICKUP_LOCATION_AMBIGUOUS', {
      sellerCompanyId: res.sellerCompanyId || null,
      error: `Multiple Shiprocket pickup rows matched ID ${targetId}.`
    });
  }

  if (targetId && idMatches.length === 1 && String(idMatches[0].pickup_location || '').trim().toLowerCase() !== targetName.toLowerCase()) {
    return fail('PICKUP_LOCATION_NICKNAME_MISMATCH', {
      otp_verified: parseOtpVerified(idMatches[0].phone_verified),
      phone_verified: parseOtpVerified(idMatches[0].phone_verified),
      active: isConfirmedPickupActive(idMatches[0].status),
      pickupLocation: idMatches[0].pickup_location,
      pickupLocationId: idMatches[0].id,
      sellerCompanyId: res.sellerCompanyId || null,
      location: idMatches[0]
    });
  }

  const activeByName = nameMatches.filter((loc) => isConfirmedPickupActive(loc.status));
  if (activeByName.length > 1) {
    return fail('PICKUP_LOCATION_AMBIGUOUS', {
      sellerCompanyId: res.sellerCompanyId || null,
      error: `Multiple active pickup rows matched nickname '${targetName}'.`
    });
  }

  const candidatePool = idMatches.length === 1 ? idMatches : nameMatches;
  const activeMatches = candidatePool.filter((loc) => isConfirmedPickupActive(loc.status));

  if (activeMatches.length > 1) {
    return fail('PICKUP_LOCATION_AMBIGUOUS', {
      sellerCompanyId: res.sellerCompanyId || null,
      error: `Multiple active pickup rows matched nickname '${targetName}'.`
    });
  }

  if (activeMatches.length === 0) {
    const sample = candidatePool[0];
    const missingStatus = sample.status === undefined || sample.status === null || String(sample.status).trim() === '';
    const explicitInactive = sample.status === 0 || sample.status === '0' || sample.status === false || String(sample.status || '').trim().toLowerCase() === 'inactive';
    return fail((missingStatus || !explicitInactive) ? 'PICKUP_STATUS_MISSING_OR_AMBIGUOUS' : 'PICKUP_LOCATION_INACTIVE', {
      otp_verified: parseOtpVerified(sample.phone_verified),
      phone_verified: parseOtpVerified(sample.phone_verified),
      active: false,
      pickupLocation: sample.pickup_location,
      pickupLocationId: sample.id || targetId || null,
      pickup_status_code: sample.status ?? null,
      sellerCompanyId: res.sellerCompanyId || null,
      location: sample
    });
  }

  const matched = activeMatches[0];
  const otpVerified = parseOtpVerified(matched.phone_verified);

  // Establish actual authenticated Shiprocket seller identity from documented auth/pickup company_id (NEVER email matching)
  const rawLocCompanyId = matched.company_id !== undefined && matched.company_id !== null ? String(matched.company_id).trim() : '';
  const locCompanyId = /^\d+$/.test(rawLocCompanyId) && parseInt(rawLocCompanyId, 10) > 0 ? parseInt(rawLocCompanyId, 10) : null;
  if (res.sellerCompanyId && locCompanyId && Number(res.sellerCompanyId) !== Number(locCompanyId)) {
    return fail('PICKUP_SELLER_COMPANY_MISMATCH', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: res.sellerCompanyId,
      location: matched
    });
  }
  const actualSellerCompanyId = res.sellerCompanyId || locCompanyId || null;
  if (!actualSellerCompanyId) {
    return fail('SELLER_IDENTITY_UNAVAILABLE', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: null,
      location: matched
    });
  }
  if (expectedCompanyId && Number(actualSellerCompanyId) !== Number(expectedCompanyId)) {
    return fail('PICKUP_SELLER_COMPANY_MISMATCH', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  if (targetId && (matched.id === undefined || matched.id === null || Number(matched.id) !== Number(targetId))) {
    return fail('PICKUP_LOCATION_ID_MISMATCH', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || null,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  const locPin = String(matched.pin_code ?? matched.pincode ?? '').trim();
  const locAddr1 = String(matched.address || '').trim();
  const locAddr2 = String(matched.address_2 || '').trim();
  const locCity = String(matched.city || '').trim();
  const locState = String(matched.state || '').trim();
  const locCountry = String(matched.country || '').trim();
  const locFullComplete = [locAddr1, locAddr2, locCity, locState, locCountry, locPin].filter(Boolean).join(' ').trim();
  const locFullCompleteNorm = normalizePickupAddrText(locFullComplete);
  const locContactName = String(matched.name || '').trim();
  const rawPhoneDigits = String(matched.phone || '').replace(/\D/g, '');
  const cleanPhone10 = rawPhoneDigits.length >= 10 ? rawPhoneDigits.slice(-10) : rawPhoneDigits;

  if (!/^\d{6}$/.test(locPin) || (expectedPincode && locPin !== expectedPincode)) {
    return fail(!/^\d{6}$/.test(locPin) ? 'PICKUP_PINCODE_INVALID' : 'PICKUP_PINCODE_MISMATCH', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }
  if (locAddr1.length < 5 || locCity.length < 2 || locState.length < 2 || locCountry.toLowerCase() !== 'india') {
    return fail('PICKUP_ADDRESS_INCOMPLETE', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }
  if (expectedAddress) {
    const normExp = normalizePickupAddrText(expectedAddress);
    if (!normExp || normExp.length < 10 || normExp !== locFullCompleteNorm) {
      return fail('PICKUP_ADDRESS_MISMATCH', {
        otp_verified: otpVerified,
        phone_verified: otpVerified,
        active: true,
        pickupLocation: matched.pickup_location,
        pickupLocationId: matched.id || targetId || null,
        sellerCompanyId: actualSellerCompanyId,
        location: matched
      });
    }
  }
  if (locContactName.length < 2 || !/^[6-9]\d{9}$/.test(cleanPhone10)) {
    return fail('PICKUP_CONTACT_INCOMPLETE', {
      otp_verified: otpVerified,
      phone_verified: otpVerified,
      active: true,
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  if (otpVerified) {
    return {
      [PICKUP_EVIDENCE_SYM]: true,
      verifiedAtMs: Date.now(),
      verified: true,
      dispatch_eligible: true,
      api_eligible: true,
      otp_verified: true,
      phone_verified: true,
      api_only_authorized: apiOnlyAuthorized,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'otp_and_api_verified',
      status: 'verified',
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id ? Number(matched.id) : (targetId || null),
      pickupAddress: locFullComplete,
      pickupFullAddressNormalized: locFullCompleteNorm,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched,
      reason: null
    };
  }

  // Reject missing or malformed phone_verified status: API-only eligibility accepts ONLY explicit verified or explicit unverified (0/false)
  const phoneVerifiedState = parsePhoneVerifiedState(matched.phone_verified);
  if (phoneVerifiedState === 'unknown') {
    return fail('PICKUP_PHONE_VERIFICATION_UNKNOWN', {
      api_eligible: true,
      otp_verified: false,
      phone_verified: null,
      phone_verified_raw: matched.phone_verified ?? null,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'blocked_phone_verification_unknown',
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      pickupAddress: locFullComplete,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  // Phone OTP is NOT verified (explicit phone_verified=0 / false):
  // Fail closed by default unless this specific store explicitly authorized API-only eligibility
  // AND bound exact pickup_location_id + complete normalized address.
  if (enforceOtp || !apiOnlyAuthorized) {
    return fail('PICKUP_PHONE_UNVERIFIED', {
      api_eligible: true,
      otp_verified: false,
      phone_verified: false,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'blocked_phone_unverified',
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || targetId || null,
      pickupAddress: locFullComplete,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  if (!targetId || !Number.isFinite(targetId) || !matched.id || Number(matched.id) !== Number(targetId)) {
    return fail('PICKUP_ID_REQUIRED_FOR_API_ELIGIBILITY', {
      otp_verified: false,
      phone_verified: false,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'blocked_missing_pickup_id',
      pickupLocation: matched.pickup_location,
      pickupLocationId: matched.id || null,
      pickupAddress: locFullComplete,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  if (!expectedAddress) {
    return fail('PICKUP_ADDRESS_REQUIRED_FOR_API_ELIGIBILITY', {
      otp_verified: false,
      phone_verified: false,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'blocked_missing_pickup_address',
      pickupLocation: matched.pickup_location,
      pickupLocationId: Number(matched.id),
      pickupAddress: locFullComplete,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  if (!expectedCompanyId) {
    return fail('SELLER_COMPANY_ID_REQUIRED', {
      otp_verified: false,
      phone_verified: false,
      active: true,
      pickup_status_code: matched.status,
      auth_mode: 'blocked_missing_seller_company',
      pickupLocation: matched.pickup_location,
      pickupLocationId: Number(matched.id),
      pickupAddress: locFullComplete,
      pickupPincode: locPin,
      sellerCompanyId: actualSellerCompanyId,
      location: matched
    });
  }

  return {
    [PICKUP_EVIDENCE_SYM]: true,
    verifiedAtMs: Date.now(),
    verified: true,
    dispatch_eligible: true,
    api_eligible: true,
    otp_verified: false,
    phone_verified: false,
    api_only_authorized: true,
    active: true,
    pickup_status_code: matched.status,
    auth_mode: 'api_only_authorized',
    status: 'verified',
    pickupLocation: matched.pickup_location,
    pickupLocationId: Number(matched.id),
    pickupAddress: locFullComplete,
    pickupFullAddressNormalized: locFullCompleteNorm,
    pickupPincode: locPin,
    sellerCompanyId: actualSellerCompanyId,
    location: matched,
    reason: null
  };
};

const fetchChannels = async ({ storeId = 2, forceRefresh = false } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cached = channelCacheByStore.get(sId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const res = await shiprocketRequest('/v1/external/channels', {
    method: 'GET',
    timeoutMs: 6000,
    storeId: sId
  });
  const list = Array.isArray(res.data?.data)
    ? res.data.data
    : (Array.isArray(res.data?.channels) ? res.data.channels : []);
  const sessionMeta = tokenCacheByStore.get(sId) || null;
  const result = {
    ok: Boolean(res.ok),
    configured: Boolean(res.configured),
    channels: list,
    sellerCompanyId: sessionMeta?.companyId || null,
    data: res.data || null,
    error: res.error
  };
  if (result.ok) {
    channelCacheByStore.set(sId, { expiresAt: Date.now() + CHANNEL_CACHE_TTL_MS, value: result });
  }
  return result;
};

const verifyChannelOwnership = async ({
  storeId = 2,
  channelId = null,
  sellerCompanyId = null,
  brandName = null,
  storeConfig = null,
  peerConfig = null,
  forceRefresh = true
} = {}) => {
  const cfg = storeConfig || getShiprocketConfig(storeId);
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const targetChannelId = (channelId !== null && channelId !== undefined && String(channelId).trim() !== '')
    ? parseInt(channelId, 10)
    : cfg.channelId;
  const expectedSellerId = (sellerCompanyId !== null && sellerCompanyId !== undefined && String(sellerCompanyId).trim() !== '')
    ? parseInt(sellerCompanyId, 10)
    : cfg.companyId;
  const expectedBrand = normalizePickupAddrText(brandName || cfg.brandName || (sId === 1 ? 'CHIPAKK' : 'THE MARSHANS'));

  const iso = checkSharedSellerChannelIsolation(sId, {
    channelId: targetChannelId,
    companyId: expectedSellerId,
    storeConfig: cfg,
    peerConfig
  });
  if (!iso.isolated) {
    return {
      verified: false,
      channelId: targetChannelId || null,
      sellerCompanyId: expectedSellerId || null,
      reason: iso.code,
      error: iso.reason
    };
  }

  const res = await fetchChannels({ storeId: sId, forceRefresh });
  if (!res.ok) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: res.sellerCompanyId || expectedSellerId || null,
      reason: 'CHANNEL_LOOKUP_FAILED',
      error: res.error || 'Unable to fetch Shiprocket channels to confirm fresh ownership.'
    };
  }

  // Seller ownership MUST be proven by authenticated session/company_id, never skipped or guessed by email
  const authenticatedSellerId = res.sellerCompanyId || tokenCacheByStore.get(sId)?.companyId || null;
  if (!authenticatedSellerId) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: null,
      reason: 'SELLER_IDENTITY_UNAVAILABLE',
      error: `Unable to establish authenticated Shiprocket seller company_id for Store ${sId}.`
    };
  }
  if (Number(authenticatedSellerId) !== Number(expectedSellerId)) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      reason: 'CHANNEL_SELLER_COMPANY_MISMATCH',
      error: `Authenticated Shiprocket seller company ${authenticatedSellerId} does not match expected seller company ${expectedSellerId}.`
    };
  }

  const matches = res.channels.filter((c) => c && Number(c.id) === Number(targetChannelId));
  if (matches.length === 0) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      reason: 'CHANNEL_NOT_FOUND',
      error: `Shiprocket channel_id ${targetChannelId} does not exist on authenticated seller account ${authenticatedSellerId}.`
    };
  }
  if (matches.length > 1) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      reason: 'CHANNEL_AMBIGUOUS',
      error: `Multiple Shiprocket channels matched ID ${targetChannelId}.`
    };
  }

  const ch = matches[0];
  // Strict status check: missing/empty status fails closed (never default to active!)
  if (ch.status === undefined || ch.status === null || String(ch.status).trim() === '') {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      channel: ch,
      reason: 'CHANNEL_STATUS_MISSING',
      error: `Shiprocket channel_id ${targetChannelId} returned missing/empty status.`
    };
  }
  if (!isConfirmedPickupActive(ch.status)) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      channel: ch,
      reason: 'CHANNEL_INACTIVE',
      error: `Shiprocket channel_id ${targetChannelId} status '${ch.status}' is not active.`
    };
  }

  // Strict canonical CUSTOM / Manual channel type check (supports GET /v1/external/channels `base_channel_code` / `base_channel` / `type`)
  const base = ch.base_channel && typeof ch.base_channel === 'object' ? ch.base_channel : null;
  const flat = [ch.base_channel_code, typeof ch.base_channel === 'string' ? ch.base_channel : null, ch.channel_type, ch.type]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(v => String(v).trim().toLowerCase());
  const canonical = new Set(['custom', 'manual']);
  const corroboratedCs = String(ch.base_channel_code || '').toLowerCase() === 'cs' &&
    base && Number(base.id) === 4 && String(base.code || '').toLowerCase() === 'cs' &&
    String(base.name || '').trim().toLowerCase() === 'manual' &&
    String(base.description || '').trim().toLowerCase() === 'manual channel' &&
    String(base.type || '').trim().toLowerCase() === 'carts';
  const chTypeRaw = flat.join('/');
  const isCanonicalCustom = Boolean(
    flat.length && flat.every(v => canonical.has(v) || (v === 'cs' && corroboratedCs)) &&
    (!base || corroboratedCs)
  );
  if (!chTypeRaw || !isCanonicalCustom) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      channel: ch,
      reason: chTypeRaw ? 'CHANNEL_TYPE_NOT_CUSTOM' : 'CHANNEL_TYPE_MISSING',
      error: `Shiprocket channel_id ${targetChannelId} has type '${chTypeRaw || 'missing'}'; store dispatch requires an active CUSTOM/manual channel.`
    };
  }

  // Optional row-level company_id check if returned by API; absence is permitted since /auth/login verified seller company
  const rawChComp = ch.company_id !== undefined && ch.company_id !== null ? String(ch.company_id).trim() : '';
  const chCompId = /^\d+$/.test(rawChComp) && parseInt(rawChComp, 10) > 0 ? parseInt(rawChComp, 10) : null;
  if (chCompId && Number(chCompId) !== Number(expectedSellerId)) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: chCompId,
      channel: ch,
      reason: 'CHANNEL_SELLER_COMPANY_MISMATCH',
      error: `Shiprocket channel_id ${targetChannelId} belongs to company ${chCompId}, not seller company ${expectedSellerId}.`
    };
  }

  // Require explicit brand / channel name match for THIS store AND reject other-brand or generic unbranded channels
  const normBrandField = normalizePickupAddrText(ch.brand_name || '');
  const normNameField = normalizePickupAddrText(ch.name || '');
  const candidates = [normBrandField, normNameField].filter(Boolean);
  const otherBrandToken = sId === 1 ? 'marshan' : 'chipakk';

  if (candidates.some((c) => c.includes(otherBrandToken))) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      channel: ch,
      reason: 'CHANNEL_CROSS_STORE_MISMATCH',
      error: `Shiprocket channel '${ch.name || ch.brand_name || targetChannelId}' belongs to the other brand.`
    };
  }

  const brandMatches = candidates.some((c) => (
    expectedBrand &&
    c !== 'custom' &&
    c !== 'default' &&
    (c === expectedBrand || c.includes(expectedBrand))
  ));
  if (!brandMatches) {
    return {
      verified: false,
      channelId: targetChannelId,
      sellerCompanyId: authenticatedSellerId,
      channel: ch,
      reason: 'CHANNEL_BRAND_MISMATCH',
      error: `Shiprocket channel '${ch.name || ch.brand_name || targetChannelId}' does not explicitly match Store ${sId} brand '${expectedBrand}'.`
    };
  }

  return {
    [CHANNEL_EVIDENCE_SYM]: true,
    verifiedAtMs: Date.now(),
    verified: true,
    channelId: Number(targetChannelId),
    channelName: String(ch.brand_name || ch.name || cfg.brandName || '').trim() || null,
    brandName: String(ch.brand_name || ch.name || cfg.brandName || '').trim() || null,
    channelType: 'CUSTOM',
    sellerCompanyId: authenticatedSellerId,
    channel: ch,
    reason: null
  };
};

const verifyDispatchPrerequisites = async ({
  storeId = 2,
  pickupLocation = null,
  pickupLocationId = null,
  pickupAddress = null,
  pickupPincode = null,
  apiOnlyPickupAllowed = null,
  sellerCompanyId = null,
  channelId = null,
  brandName = null,
  requireOtp = null,
  storeConfig = null,
  peerConfig = null,
  forceRefresh = true
} = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const resolvedAuth = (!storeConfig && !peerConfig)
    ? await resolveAuthoritativeStoreConfig(sId)
    : {
        storeConfig: storeConfig || getShiprocketConfig(sId),
        peerConfig: peerConfig || getShiprocketConfig(sId === 1 ? 2 : 1),
        settingsConflict: storeConfig?.settings_conflict || null
      };
  const cfg = resolvedAuth.storeConfig;
  if (resolvedAuth.settingsConflict || cfg.settings_conflict) {
    const conflict = resolvedAuth.settingsConflict || cfg.settings_conflict;
    return {
      verified: false,
      storeId: cfg.storeId,
      reason: conflict.code || 'SETTINGS_CONFLICT',
      error: conflict.message || 'Conflicting Shiprocket DB and environment settings.',
      pickupCheck: null,
      channelCheck: null
    };
  }

  const pickupCheck = await verifyPickupLocation({
    storeId: cfg.storeId,
    pickupLocation: pickupLocation ?? cfg.pickupLocation,
    pickupLocationId: pickupLocationId ?? cfg.pickupLocationId,
    pickupAddress: pickupAddress ?? cfg.pickupAddress,
    pickupPincode: pickupPincode ?? cfg.pickupPincode,
    apiOnlyPickupAllowed: apiOnlyPickupAllowed !== null && apiOnlyPickupAllowed !== undefined ? apiOnlyPickupAllowed : cfg.apiOnlyPickupAllowed,
    sellerCompanyId: sellerCompanyId ?? cfg.companyId,
    requireOtp,
    forceRefresh
  });
  if (!pickupCheck.verified) {
    return {
      verified: false,
      storeId: cfg.storeId,
      reason: pickupCheck.reason,
      error: pickupCheck.error || `Pickup verification failed (${pickupCheck.reason}).`,
      pickupCheck,
      channelCheck: null
    };
  }

  const channelCheck = await verifyChannelOwnership({
    storeId: cfg.storeId,
    channelId: channelId ?? cfg.channelId,
    sellerCompanyId: pickupCheck.sellerCompanyId || sellerCompanyId || cfg.companyId,
    brandName: brandName || cfg.brandName,
    storeConfig: cfg,
    peerConfig: resolvedAuth.peerConfig,
    forceRefresh
  });
  if (!channelCheck.verified) {
    return {
      verified: false,
      storeId: cfg.storeId,
      reason: channelCheck.reason,
      error: channelCheck.error || `Channel verification failed (${channelCheck.reason}).`,
      pickupCheck,
      channelCheck
    };
  }

  return {
    [DISPATCH_EVIDENCE_SYM]: true,
    verifiedAtMs: Date.now(),
    verified: true,
    storeId: cfg.storeId,
    pickupCheck,
    channelCheck,
    reason: null,
    error: null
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

const isDummyOrInvalidAwb = (rawAwb) => {
  if (rawAwb === undefined || rawAwb === null) return true;
  const clean = String(rawAwb).trim();
  if (!clean || clean.length < 5) return true;
  const lower = clean.toLowerCase();
  if (['null', 'undefined', 'none', 'na', 'n/a', 'dummy', 'dummy_awb', 'test', 'test_awb', 'sample', 'placeholder', 'fake'].includes(lower)) {
    return true;
  }
  if (/dummy|placeholder|sample_awb|test_awb/i.test(clean)) return true;
  if (/^0+$/.test(clean) || /^(\d)\1{4,}$/.test(clean)) return true;
  if (/^123456(7890?)?$/.test(clean)) return true;
  return false;
};

const sanitizeAwbCode = (rawAwb) => (isDummyOrInvalidAwb(rawAwb) ? '' : String(rawAwb).trim());

const verifyWebhookToken = (headerToken, storeId = 2) => {
  const cfg = getShiprocketConfig(storeId);
  const provided = typeof headerToken === 'string' ? headerToken.trim() : '';
  if (!provided) return false;
  const candidates = [cfg.webhookSecret, cfg.sharedWebhookSecret].filter((s) => s && s.length > 0);
  const providedBuf = Buffer.from(provided, 'utf8');
  for (const secret of candidates) {
    const expectedBuf = Buffer.from(secret, 'utf8');
    if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return true;
    }
  }
  return false;
};

const verifyNeutralWebhookToken = (headerToken) => {
  const provided = typeof headerToken === 'string' ? headerToken.trim() : '';
  if (!provided) {
    return { valid: false, matchedStoreIds: [], isSharedSecret: false };
  }
  const providedBuf = Buffer.from(provided, 'utf8');
  const eq = (secret) => {
    if (!secret || typeof secret !== 'string' || !secret.trim()) return false;
    const expectedBuf = Buffer.from(secret.trim(), 'utf8');
    return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
  };

  const matched = new Set();
  let isSharedSecret = false;
  if (eq(process.env.SHIPROCKET_WEBHOOK_SECRET)) {
    matched.add(1);
    matched.add(2);
    isSharedSecret = true;
  }
  if (eq(process.env.CHIPAKK_SHIPROCKET_WEBHOOK_SECRET)) matched.add(1);
  if (eq(process.env.MARSHANS_SHIPROCKET_WEBHOOK_SECRET)) matched.add(2);

  return {
    valid: matched.size > 0,
    matchedStoreIds: Array.from(matched).sort((a, b) => a - b),
    isSharedSecret: isSharedSecret || (matched.has(1) && matched.has(2))
  };
};

module.exports = {
  parseStrictBoolean,
  parseStrictPositiveInt,
  parsePhoneVerifiedState,
  HISTORICAL_DEFAULT_CHANNEL_ID,
  getShiprocketConfig,
  resolveAuthoritativeStoreConfig,
  checkSharedSellerChannelIsolation,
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
  fetchChannels,
  verifyChannelOwnership,
  verifyDispatchPrerequisites,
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
  isDummyOrInvalidAwb,
  sanitizeAwbCode,
  verifyWebhookToken,
  verifyNeutralWebhookToken
};
