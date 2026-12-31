const crypto = require('crypto');
const { pool } = require('../config/database');
const razorpayService = require('./razorpayService');
const shiprocketService = require('./shiprocketService');
const shippingService = require('./shippingService');
const couponService = require('./couponService');
const addressService = require('./addressService');
const customForgeService = require('./customForgeService');
const taxProfileService = require('./taxProfileService');
const taxCore = require('../utils/taxCore');
const { resolveOrCreateCustomer } = require('./customerService');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');
const whatsappConsentService = require('./whatsappConsentService');

/**
 * THE MARSHANS (Store ID 2) — Unified Shiprocket, COD, Guest & Razorpay Magic Checkout Service
 *
 * Guarantees:
 *   - Strictly scoped to Store ID 2 (THE MARSHANS). Never touches CHIPAKK (Store 1).
 *   - Single fee authority: subtotal - discount + shipping_fee + cod_fee (NEVER double-charges).
 *   - Safe identity resolution: verified Firebase UID -> email match without hijacking -> guest_ UID;
 *     NEVER merges established accounts on unverified phone numbers.
 *   - DB-backed saved addresses with normalized fingerprint deduplication.
 *   - Only confirmed Paid (Prepaid) or confirmed COD orders sync to Shiprocket; abandoned online
 *     checkouts never enter production or shipping fulfillment.
 */

const STORE_2_ID = 2;
const DEFAULT_COD_MAX_AMOUNT_PAISE = 1000000; // ₹10,000 COD safety limit unless overridden in env
const APPROVED_CUSTOMER_SHIPPING_CAP_PAISE = 8000; // ₹80 approved prepaid & base COD shipping
const APPROVED_CUSTOMER_COD_CAP_PAISE = 4000;      // ₹40 approved COD fee
const inFlightDispatchLocks = new Set();
const MAX_SHIPROCKET_WH_CACHE = 2000;
const processedShiprocketWebhooks = new Map();

const getStore2CustomerTariff = () => {
  const rawShip = parseInt(process.env.MARSHANS_CUSTOMER_SHIPPING_FEE_PAISE || String(APPROVED_CUSTOMER_SHIPPING_CAP_PAISE), 10);
  const rawCod = parseInt(process.env.MARSHANS_CUSTOMER_COD_FEE_PAISE || String(APPROVED_CUSTOMER_COD_CAP_PAISE), 10);
  // Customer-facing charges can NEVER exceed approved ₹80 shipping + ₹40 COD fee
  const shippingFeePaise = Math.max(0, Math.min(isNaN(rawShip) ? APPROVED_CUSTOMER_SHIPPING_CAP_PAISE : rawShip, APPROVED_CUSTOMER_SHIPPING_CAP_PAISE));
  const codFeePaise = Math.max(0, Math.min(isNaN(rawCod) ? APPROVED_CUSTOMER_COD_CAP_PAISE : rawCod, APPROVED_CUSTOMER_COD_CAP_PAISE));
  return { shippingFeePaise, codFeePaise };
};

const computeShippingSubsidy = ({
  actualShippingCostPaise = 0,
  actualCodCostPaise = 0,
  customerShippingChargePaise = 0,
  customerCodFeePaise = 0,
  isCod = false
} = {}) => {
  const actualFreight = Math.max(0, parseInt(actualShippingCostPaise, 10) || 0);
  const actualCod = isCod ? Math.max(0, parseInt(actualCodCostPaise, 10) || 0) : 0;
  const custFreight = Math.max(0, parseInt(customerShippingChargePaise, 10) || 0);
  const custCod = isCod ? Math.max(0, parseInt(customerCodFeePaise, 10) || 0) : 0;
  return Math.max(0, (actualFreight + actualCod) - (custFreight + custCod));
};

const getStore2CodPolicy = () => {
  const enabled = String(process.env.MARSHANS_COD_ENABLED || 'true').trim().toLowerCase() !== 'false';
  const customForgeAllowed = String(process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED || 'false').trim().toLowerCase() === 'true';
  const rawMax = parseInt(process.env.MARSHANS_COD_MAX_AMOUNT_PAISE || String(DEFAULT_COD_MAX_AMOUNT_PAISE), 10);
  const maxAmountPaise = (!isNaN(rawMax) && rawMax > 0) ? rawMax : DEFAULT_COD_MAX_AMOUNT_PAISE;
  const fallbackCodFeePaise = Math.max(0, parseInt(process.env.MARSHANS_FALLBACK_COD_FEE_PAISE || '0', 10) || 0);

  return {
    enabled,
    customForgeAllowed,
    maxAmountPaise,
    fallbackCodFeePaise
  };
};

const getGuestSigningSecret = () => {
  const envSec = String(
    process.env.MARSHANS_GUEST_ORDER_SECRET ||
    process.env.MARSHANS_RAZORPAY_KEY_SECRET ||
    process.env.RAZORPAY_KEY_SECRET ||
    ''
  ).trim();
  if (envSec) return envSec;
  if (process.env.NODE_ENV === 'production') {
    return null;
  }
  return 'marshans-dev-guest-signing-secret';
};

const signGuestOrderToken = ({ orderId, orderNumber, isCustomForge = false, expiresAtMs = null }) => {
  const secret = getGuestSigningSecret();
  if (!secret) return null;
  const exp = expiresAtMs || (Date.now() + 2 * 60 * 60 * 1000); // 2 hour confirmation window
  const payloadStr = Buffer.from(JSON.stringify({
    oid: Number(orderId),
    onum: String(orderNumber),
    cf: Boolean(isCustomForge),
    exp
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadStr).digest('base64url');
  return `${payloadStr}.${sig}`;
};

const verifyGuestOrderToken = (token) => {
  const secret = getGuestSigningSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadStr, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadStr).digest('base64url');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  const actBuf = Buffer.from(sig, 'utf8');
  if (expBuf.length !== actBuf.length || !crypto.timingSafeEqual(expBuf, actBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadStr, 'base64url').toString('utf8'));
    if (!parsed || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
};

// Cache table & column capability probes to preserve backward compatibility before & after migration 023
const schemaCache = {};
const clearSchemaCache = () => {
  for (const k of Object.keys(schemaCache)) delete schemaCache[k];
  inFlightDispatchLocks.clear();
  processedShiprocketWebhooks.clear();
  whatsappConsentService.clearConsentSchemaCache();
};
const tableHasColumns = async (tableName, columnNames, connection = pool) => {
  const key = `${tableName}:${columnNames.join(',')}`;
  if (schemaCache[key]) return schemaCache[key];
  try {
    const placeholders = columnNames.map(() => '?').join(', ');
    const [rows] = await connection.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (${placeholders})`,
      [tableName, ...columnNames]
    );
    const present = new Set((rows || []).map((r) => r.COLUMN_NAME));
    const map = {};
    for (const col of columnNames) map[col] = present.has(col);
    schemaCache[key] = map;
    return map;
  } catch (err) {
    const rootCode = err?.causeCode || err?.code || err?.errors?.[0]?.code || '';
    const dbMissingInUnitTest = process.env.NODE_ENV !== 'production' &&
      ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(rootCode);
    if (!dbMissingInUnitTest) {
      throw err;
    }
    const map = {};
    for (const col of columnNames) map[col] = false;
    return map;
  }
};

const safeJsonParse = (val, fallback = null) => {
  if (!val) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch (_) {
    return fallback;
  }
};

/**
 * Safely resolve or create customer account in `users` table without leaking registered data
 * to unauthenticated guests and without ever merging established accounts via unverified phone.
 */
const resolveCheckoutCustomer = async ({ firebaseUser, guestSessionId, buyerName, buyerEmail, buyerPhone }, connection = pool) => {
  if (firebaseUser && firebaseUser.uid) {
    const customer = await resolveOrCreateCustomer(
      firebaseUser,
      { email: buyerEmail, full_name: buyerName, name: buyerName, phone: buyerPhone },
      connection
    );
    return {
      customer_id: customer.id,
      firebase_uid: customer.firebase_uid || firebaseUser.uid,
      email: customer.email || buyerEmail,
      is_guest: false
    };
  }

  const cleanEmail = String(buyerEmail || '').trim().toLowerCase();
  const cleanName = String(buyerName || 'Guest Customer').trim().slice(0, 255) || 'Guest Customer';
  const phoneCheck = normalizeIndianPhoneNumber(buyerPhone || '');
  const cleanPhone = phoneCheck.valid ? phoneCheck.phone : String(buyerPhone || '').trim().slice(0, 50);

  if (cleanEmail) {
    const [existingByEmail] = await connection.execute(
      'SELECT id, firebase_uid, email FROM users WHERE email IS NOT NULL AND LOWER(email) = LOWER(?) LIMIT 1',
      [cleanEmail]
    );
    if (existingByEmail && existingByEmail.length > 0) {
      // Associate order with existing customer ID so verified owner sees it in My Orders after login,
      // WITHOUT modifying existing firebase_uid or exposing existing profile data to the guest session.
      return {
        customer_id: existingByEmail[0].id,
        firebase_uid: null,
        email: existingByEmail[0].email || cleanEmail,
        is_guest: true
      };
    }
  }

  // Deterministic guest placeholder UID scoped cleanly to session/email
  const sessionKey = String(guestSessionId || cleanEmail || crypto.randomUUID()).trim();
  const guestHash = crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
  const guestUid = `guest_${guestHash}`;

  const [existingGuest] = await connection.execute(
    'SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1',
    [guestUid]
  );
  if (existingGuest && existingGuest.length > 0) {
    return {
      customer_id: existingGuest[0].id,
      firebase_uid: guestUid,
      email: cleanEmail || existingGuest[0].email || '',
      is_guest: true
    };
  }

  try {
    const [ins] = await connection.execute(
      'INSERT INTO users (firebase_uid, email, full_name, phone) VALUES (?, ?, ?, ?)',
      [guestUid, cleanEmail || `${guestHash}@guest.themarshans.local`, cleanName, cleanPhone || null]
    );
    return {
      customer_id: ins.insertId,
      firebase_uid: guestUid,
      email: cleanEmail || `${guestHash}@guest.themarshans.local`,
      is_guest: true
    };
  } catch (err) {
    if (err.message && err.message.includes("Unknown column 'full_name'")) {
      const [ins] = await connection.execute(
        'INSERT INTO users (firebase_uid, email, name, phone) VALUES (?, ?, ?, ?)',
        [guestUid, cleanEmail || `${guestHash}@guest.themarshans.local`, cleanName, cleanPhone || null]
      );
      return {
        customer_id: ins.insertId,
        firebase_uid: guestUid,
        email: cleanEmail || `${guestHash}@guest.themarshans.local`,
        is_guest: true
      };
    }
    throw err;
  }
};

/**
 * Authoritative Store 2 item/weight/customization resolver from MySQL (blocks Store 1 SKUs).
 */
const resolveStore2ItemsSnapshot = async ({ items = [], customForgeItems = [], cartId = null, firebaseUser = null, guestSessionId = null }, connection = pool) => {
  const cfCols = await tableHasColumns('custom_forge_product_variants', ['weight_grams', 'dimensions_mm'], connection);
  const prodCols = await tableHasColumns('marshans_products', ['weight_grams', 'dimensions_mm', 'hsn_code', 'gst_rate'], connection);

  const defaultWeight = Math.max(100, parseInt(process.env.MARSHANS_DEFAULT_PARCEL_WEIGHT_GRAMS || '500', 10) || 500);
  const codPolicy = getStore2CodPolicy();

  // Optional Custom Forge path
  const rawCfList = Array.isArray(customForgeItems) && customForgeItems.length > 0 ? customForgeItems : [];
  if (rawCfList.length > 0) {
    const resolvedItems = [];
    let subtotalPaise = 0;
    let totalWeightGrams = 0;
    let maxDims = { length: 22, breadth: 20, height: 22 };
    let hasCustomMode = false;

    for (const rawIt of rawCfList) {
      const rawVar = rawIt.variant_id !== undefined ? rawIt.variant_id : (rawIt.variant_numeric_id || rawIt.variant_key);
      const parsedVarId = parseInt(rawVar, 10);
      const rawSku = String(rawIt.variant_sku || rawIt.sku || rawVar || '').trim();
      const qty = Math.max(1, Math.min(100, parseInt(rawIt.quantity || 1, 10) || 1));

      const weightSql = cfCols.weight_grams ? ', v.weight_grams' : '';
      const dimsSql = cfCols.dimensions_mm ? ', v.dimensions_mm' : '';
      const [varRows] = await connection.execute(
        `SELECT v.id, v.product_id, v.variant_sku, v.size_label, v.height_mm, v.price, v.custom_mode_allowed,
                p.name AS product_name, p.store_id${weightSql}${dimsSql}
         FROM custom_forge_product_variants v
         INNER JOIN custom_forge_products p ON p.id = v.product_id
         WHERE (v.id = ? OR LOWER(v.variant_sku) = LOWER(?)) AND v.active = 1 AND p.store_id = 2
         LIMIT 1`,
        [isNaN(parsedVarId) ? 0 : parsedVarId, rawSku]
      );

      if (!varRows || varRows.length === 0) {
        const err = new Error('Selected Custom Forge edition is unavailable.');
        err.statusCode = 400;
        throw err;
      }

      const variant = varRows[0];
      const basePrice = parseInt(variant.price, 10) || 0;
      const validatedCustom = customForgeService.validateCustomization(variant, rawIt.custom_mode, rawIt.customization);
      if (validatedCustom.custom_mode_enabled) hasCustomMode = true;

      const unitPricePaise = basePrice + validatedCustom.customizationChargePaise;
      const lineTotalPaise = unitPricePaise * qty;
      subtotalPaise += lineTotalPaise;

      // Authoritative variant weight fallback if column not yet migrated
      const fallbackVariantWeight = variant.variant_sku === 'MRSH-CF-LJ-6IN' ? 400
        : variant.variant_sku === 'MRSH-CF-LJ-1FT' ? 1000
          : variant.variant_sku === 'MRSH-CF-LJ-1.5FT' ? 1500
            : variant.variant_sku === 'MRSH-CF-LJ-2FT' ? 2000 : defaultWeight;
      const unitWeightGrams = parseInt(variant.weight_grams, 10) || fallbackVariantWeight;
      totalWeightGrams += unitWeightGrams * qty;

      const dims = safeJsonParse(variant.dimensions_mm, null);
      if (dims && dims.length && dims.breadth && dims.height) {
        maxDims = {
          length: Math.max(maxDims.length, Math.ceil(Number(dims.length) / 10)),
          breadth: Math.max(maxDims.breadth, Math.ceil(Number(dims.breadth) / 10)),
          height: Math.max(maxDims.height, Math.ceil(Number(dims.height) / 10))
        };
      } else if (variant.height_mm) {
        maxDims.height = Math.max(maxDims.height, Math.ceil((Number(variant.height_mm) + 40) / 10));
      }

      resolvedItems.push({
        order_kind: 'custom_forge',
        product_id: variant.product_id,
        variant_id: variant.id,
        variant_sku: variant.variant_sku,
        size_label: variant.size_label,
        height_mm: variant.height_mm,
        product_name: variant.product_name,
        display_name: `${variant.product_name} — ${variant.size_label}`,
        unit_price_paise: unitPricePaise,
        base_unit_price_paise: basePrice,
        customization_charge_paise: validatedCustom.customizationChargePaise,
        quantity: qty,
        total_price_paise: lineTotalPaise,
        weight_grams: unitWeightGrams,
        customization: validatedCustom,
        custom_mode: Boolean(validatedCustom.custom_mode_enabled)
      });
    }

    const extraCfLineItems = resolvedItems.map((it) => ({
      sku: it.variant_sku,
      variant_id: String(it.variant_id),
      price: it.unit_price_paise,
      offer_price: it.unit_price_paise,
      quantity: it.quantity,
      name: it.display_name.slice(0, 120)
    }));

    const hasAdditionalRetail = Array.isArray(items) && items.length > 0;
    if (!hasAdditionalRetail) {
      const codAllowedByPolicy = codPolicy.enabled &&
        codPolicy.customForgeAllowed &&
        subtotalPaise <= codPolicy.maxAmountPaise;
      const codUnavailableReason = !codPolicy.enabled
        ? 'cod_disabled'
        : (!codPolicy.customForgeAllowed
            ? 'custom_forge_prepaid_only'
            : (subtotalPaise > codPolicy.maxAmountPaise ? 'cod_limit_exceeded' : null));

      return {
        order_kind: 'custom_forge',
        items: resolvedItems,
        subtotal_paise: subtotalPaise,
        total_weight_grams: Math.max(100, totalWeightGrams),
        package_dimensions_cm: maxDims,
        cod_eligible: codAllowedByPolicy,
        cod_unavailable_reason: codUnavailableReason,
        line_items: extraCfLineItems
      };
    }

    // Mixed cart (Custom Forge + retail items): store Custom Forge totals/weights and accumulate retail items below
    var mixedCfState = {
      items: resolvedItems,
      subtotalPaise,
      totalWeightGrams,
      maxDims,
      lineItems: extraCfLineItems
    };
  }

  // Standard Store 2 retail items (marshans_products), optionally loaded from carts/cart_items
  let retailInputs = Array.isArray(items) && items.length > 0 ? items : [];
  if (retailInputs.length === 0 && (cartId || firebaseUser?.uid || guestSessionId)) {
    const ownerField = firebaseUser?.uid ? 'c.customer_uid = ?' : 'c.session_id = ?';
    const ownerVal = firebaseUser?.uid || guestSessionId;
    if (ownerVal) {
      const [cItems] = await connection.execute(
        `SELECT ci.marshans_product_id, ci.quantity
         FROM cart_items ci
         INNER JOIN carts c ON c.id = ci.cart_id
         WHERE ${ownerField} AND c.store_id = 2 AND c.status = 'active' AND ci.marshans_product_id IS NOT NULL`,
        [ownerVal]
      );
      retailInputs = (cItems || []).map((r) => ({ product_id: r.marshans_product_id, quantity: r.quantity }));
    }
  }

  if (!retailInputs || retailInputs.length === 0) {
    const err = new Error('Cart or items are empty.');
    err.statusCode = 400;
    throw err;
  }

  const resolvedItems = [];
  let subtotalPaise = 0;
  let totalWeightGrams = 0;
  let maxDims = { length: 18, breadth: 15, height: 15 };

  for (const rawIt of retailInputs) {
    const prodId = parseInt(rawIt.marshans_product_id || rawIt.product_id || rawIt.id, 10);
    const qty = Math.max(1, Math.min(100, parseInt(rawIt.quantity || rawIt.qty || 1, 10) || 1));
    if (isNaN(prodId) || prodId <= 0) {
      const err = new Error('Invalid product ID for THE MARSHANS.');
      err.statusCode = 400;
      throw err;
    }

    const extraCols = [
      prodCols.weight_grams ? 'p.weight_grams' : 'NULL AS weight_grams',
      prodCols.dimensions_mm ? 'p.dimensions_mm' : 'NULL AS dimensions_mm',
      prodCols.hsn_code ? 'p.hsn_code' : 'NULL AS hsn_code',
      prodCols.gst_rate ? 'p.gst_rate' : 'NULL AS gst_rate'
    ].join(', ');

    const [rows] = await connection.execute(
      `SELECT p.id, p.name, p.sku, p.price, p.active, p.admin_product_id, ${extraCols}
       FROM marshans_products p
       WHERE p.id = ? AND p.store_id = 2
       LIMIT 1`,
      [prodId]
    );
    if (!rows || rows.length === 0 || !rows[0].active) {
      const err = new Error(`Product #${prodId} is unavailable in THE MARSHANS catalog.`);
      err.statusCode = 400;
      throw err;
    }

    const prod = rows[0];
    const unitPricePaise = parseInt(prod.price, 10) || 0;
    const lineTotalPaise = unitPricePaise * qty;
    subtotalPaise += lineTotalPaise;

    const unitWeight = Math.max(100, Math.round(Number(prod.weight_grams) || defaultWeight));
    totalWeightGrams += unitWeight * qty;

    const dims = safeJsonParse(prod.dimensions_mm, null);
    if (dims && (dims.x || dims.length) && (dims.y || dims.breadth) && (dims.z || dims.height)) {
      maxDims = {
        length: Math.max(maxDims.length, Math.ceil(Number(dims.x || dims.length) / 10)),
        breadth: Math.max(maxDims.breadth, Math.ceil(Number(dims.y || dims.breadth) / 10)),
        height: Math.max(maxDims.height, Math.ceil(Number(dims.z || dims.height) / 10))
      };
    }

    resolvedItems.push({
      order_kind: 'retail',
      marshans_product_id: prod.id,
      product_id: null,
      admin_product_id: prod.admin_product_id || null,
      product_name: prod.name,
      sku: prod.sku,
      unit_price_paise: unitPricePaise,
      quantity: qty,
      total_price_paise: lineTotalPaise,
      weight_grams: unitWeight,
      hsn_code: prod.hsn_code || null,
      gst_rate: prod.gst_rate !== null && prod.gst_rate !== undefined ? Number(prod.gst_rate) : null
    });
  }

  if (typeof mixedCfState !== 'undefined' && mixedCfState) {
    const mergedSubtotal = mixedCfState.subtotalPaise + subtotalPaise;
    const mergedWeight = mixedCfState.totalWeightGrams + totalWeightGrams;
    const mergedDims = {
      length: Math.max(mixedCfState.maxDims.length, maxDims.length),
      breadth: Math.max(mixedCfState.maxDims.breadth, maxDims.breadth),
      height: Math.max(mixedCfState.maxDims.height, maxDims.height)
    };
    const codAllowedByPolicy = codPolicy.enabled &&
      codPolicy.customForgeAllowed &&
      mergedSubtotal <= codPolicy.maxAmountPaise;
    const codUnavailableReason = !codPolicy.enabled
      ? 'cod_disabled'
      : (!codPolicy.customForgeAllowed
          ? 'custom_forge_prepaid_only'
          : (mergedSubtotal > codPolicy.maxAmountPaise ? 'cod_limit_exceeded' : null));
    return {
      order_kind: 'custom_forge',
      items: [...mixedCfState.items, ...resolvedItems],
      subtotal_paise: mergedSubtotal,
      total_weight_grams: Math.max(100, mergedWeight),
      package_dimensions_cm: mergedDims,
      cod_eligible: codAllowedByPolicy,
      cod_unavailable_reason: codUnavailableReason,
      line_items: [
        ...mixedCfState.lineItems,
        ...resolvedItems.map((it) => ({
          sku: it.sku,
          variant_id: String(it.marshans_product_id),
          price: it.unit_price_paise,
          offer_price: it.unit_price_paise,
          quantity: it.quantity,
          name: it.product_name.slice(0, 120)
        }))
      ]
    };
  }

  return {
    order_kind: 'retail',
    items: resolvedItems,
    subtotal_paise: subtotalPaise,
    total_weight_grams: Math.max(100, totalWeightGrams),
    package_dimensions_cm: maxDims,
    cod_eligible: codPolicy.enabled && subtotalPaise <= codPolicy.maxAmountPaise,
    cod_unavailable_reason: !codPolicy.enabled
      ? 'cod_disabled'
      : (subtotalPaise > codPolicy.maxAmountPaise ? 'cod_limit_exceeded' : null),
    line_items: resolvedItems.map((it) => ({
      sku: it.sku,
      variant_id: String(it.marshans_product_id),
      price: it.unit_price_paise,
      offer_price: it.unit_price_paise,
      quantity: it.quantity,
      name: it.product_name.slice(0, 120)
    }))
  };
};

/**
 * Payload-derived metadata helper used ONLY by the shipping quote endpoint if MySQL catalog
 * lookup is unavailable (e.g., transient DB blip or isolated local dev), still enforcing
 * ₹10,000 COD cap & Custom Forge prepaid-only rules without bypassing live Shiprocket checks.
 */
const resolveQuoteMetadataFromPayload = ({
  items = [],
  customForgeItems = [],
  subtotalPaise = 0,
  weightGrams = 0,
  allowCod = true
} = {}) => {
  const defaultWeight = Math.max(100, parseInt(process.env.MARSHANS_DEFAULT_PARCEL_WEIGHT_GRAMS || '500', 10) || 500);
  const codPolicy = getStore2CodPolicy();
  const cfList = Array.isArray(customForgeItems) ? customForgeItems : [];
  const retList = Array.isArray(items) ? items : [];

  let computedWeight = 0;
  let computedSubtotal = 0;

  for (const cf of cfList) {
    const qty = Math.max(1, Math.min(100, parseInt(cf.quantity || 1, 10) || 1));
    const sku = String(cf.variant_sku || cf.sku || '').toUpperCase();
    const vid = parseInt(cf.variant_id || cf.variant_numeric_id || 0, 10);
    const unitW = parseInt(cf.weight_grams, 10) || (
      (sku.includes('6IN') || vid === 1) ? 400
        : (sku.includes('1.5FT') || vid === 4) ? 1500
          : (sku.includes('2FT') || vid === 3) ? 2000 : 1000
    );
    computedWeight += unitW * qty;
  }

  for (const it of retList) {
    const qty = Math.max(1, Math.min(100, parseInt(it.quantity || it.qty || 1, 10) || 1));
    const unitW = Math.max(100, parseInt(it.weight_grams, 10) || defaultWeight);
    computedWeight += unitW * qty;
    if (it.price && Number(it.price) > 0) {
      computedSubtotal += Math.round(Number(it.price) * 100) * qty;
    }
  }

  const finalSubtotalPaise = Math.max(0, parseInt(subtotalPaise, 10) || computedSubtotal || 0);
  const finalWeightGrams = Math.max(100, parseInt(weightGrams, 10) || computedWeight || defaultWeight);
  const hasCustomForge = cfList.length > 0;
  const codAllowedByCf = !hasCustomForge || codPolicy.customForgeAllowed;
  const limitOk = finalSubtotalPaise <= codPolicy.maxAmountPaise;
  const codEligible = Boolean(allowCod && codPolicy.enabled && codAllowedByCf && limitOk);
  const codUnavailableReason = !codPolicy.enabled
    ? 'cod_disabled'
    : (!codAllowedByCf
        ? 'custom_forge_prepaid_only'
        : (!limitOk ? 'cod_limit_exceeded' : null));

  return {
    subtotal_paise: finalSubtotalPaise,
    total_weight_grams: finalWeightGrams,
    package_dimensions_cm: hasCustomForge ? { length: 22, breadth: 20, height: 22 } : { length: 18, breadth: 15, height: 15 },
    cod_eligible: codEligible,
    cod_unavailable_reason: codUnavailableReason
  };
};

/**
 * Single authoritative Store 2 shipping & COD quote resolver.
 * Uses Shiprocket live API when configured & reachable; falls back to Store 2 shipping rules
 * only when Shiprocket credentials are missing or API fails (never adds fees twice).
 */
const resolveStore2DeliveryQuote = async ({
  deliveryPincode,
  region = '',
  subtotalPaise = 0,
  weightGrams = 500,
  dimensionsCm = null,
  allowCod = true,
  codUnavailableReason = null
} = {}) => {
  const cleanPin = String(deliveryPincode || '').trim();
  if (!/^\d{6}$/.test(cleanPin)) {
    return {
      available: false,
      configured: true,
      serviceable: false,
      shipping_fee_paise: 0,
      cod_available: false,
      cod_fee_paise: 0,
      cod_unavailable_reason: 'invalid_pin',
      rate_source: 'validation',
      message: 'Valid 6-digit Indian PIN code is required.'
    };
  }

  const codPolicy = getStore2CodPolicy();
  const limitOk = Number(subtotalPaise) <= codPolicy.maxAmountPaise;
  const canCheckCod = Boolean(allowCod && codPolicy.enabled && limitOk);
  const policyDenyReason = !codPolicy.enabled
    ? 'cod_disabled'
    : (!allowCod
        ? (codUnavailableReason || 'custom_forge_prepaid_only')
        : (!limitOk ? 'cod_limit_exceeded' : null));

  const shiprocketQuote = await shiprocketService.getCombinedDeliveryQuote({
    deliveryPincode: cleanPin,
    weightGrams,
    dimensionsCm,
    declaredValueRupees: Math.round(Number(subtotalPaise) / 100),
    allowCod: canCheckCod
  });

  if (shiprocketQuote.available) {
    if (!shiprocketQuote.serviceable) {
      return {
        available: true,
        configured: true,
        serviceable: false,
        shipping_fee_paise: 0,
        cod_available: false,
        cod_fee_paise: 0,
        actual_shipping_cost_paise: 0,
        actual_cod_cost_paise: 0,
        prepaid_subsidy_paise: 0,
        cod_subsidy_paise: 0,
        courier_id: null,
        courier_name: null,
        etd: null,
        rate_source: 'shiprocket'
      };
    }

    const tariff = getStore2CustomerTariff();
    const customerShippingPaise = tariff.shippingFeePaise;
    const codAvailable = Boolean(shiprocketQuote.cod_available);
    const customerCodFeePaise = codAvailable ? tariff.codFeePaise : 0;
    const actualShippingCostPaise = Math.max(0, parseInt(shiprocketQuote.shipping_fee_paise, 10) || 0);
    const actualCodShippingCostPaise = codAvailable
      ? Math.max(0, parseInt(shiprocketQuote.cod_shipping_fee_paise ?? shiprocketQuote.shipping_fee_paise, 10) || 0)
      : 0;
    const actualCodCostPaise = codAvailable ? Math.max(0, parseInt(shiprocketQuote.cod_fee_paise, 10) || 0) : 0;

    return {
      available: true,
      configured: true,
      serviceable: true,
      shipping_fee_paise: customerShippingPaise,
      cod_available: codAvailable,
      cod_fee_paise: customerCodFeePaise,
      cod_unavailable_reason: codAvailable ? null : (policyDenyReason || 'pincode_not_cod'),
      cod_max_amount_rupees: Math.round(codPolicy.maxAmountPaise / 100),
      actual_shipping_cost_paise: actualShippingCostPaise,
      actual_cod_shipping_cost_paise: actualCodShippingCostPaise,
      actual_cod_cost_paise: actualCodCostPaise,
      prepaid_subsidy_paise: computeShippingSubsidy({
        actualShippingCostPaise,
        actualCodCostPaise: 0,
        customerShippingChargePaise: customerShippingPaise,
        customerCodFeePaise: 0,
        isCod: false
      }),
      cod_subsidy_paise: codAvailable
        ? computeShippingSubsidy({
            actualShippingCostPaise: actualCodShippingCostPaise,
            actualCodCostPaise,
            customerShippingChargePaise: customerShippingPaise,
            customerCodFeePaise: customerCodFeePaise,
            isCod: true
          })
        : 0,
      courier_id: shiprocketQuote.courier_id || null,
      courier_name: shiprocketQuote.courier_name || null,
      etd: shiprocketQuote.etd || null,
      cod_courier_id: codAvailable ? (shiprocketQuote.cod_courier_id || null) : null,
      cod_courier_name: codAvailable ? (shiprocketQuote.cod_courier_name || null) : null,
      cod_etd: codAvailable ? (shiprocketQuote.cod_etd || null) : null,
      rate_source: 'shiprocket'
    };
  }

  // Sole Shiprocket policy for Store 2: NEVER fall back to Velocity or pretend static ₹80/₹40
  // dashboard charges are live courier rates when Shiprocket is missing or failing.
  const reason = shiprocketQuote.reason || (shiprocketQuote.configured ? 'shiprocket_unavailable' : 'shiprocket_unconfigured');
  const customerMessage = reason === 'shiprocket_auth_failed'
    ? 'Delivery serviceability could not be authorized right now. Please try again later.'
    : reason === 'shiprocket_timeout'
      ? 'Delivery serviceability check timed out. Please try again later.'
      : 'Shipping serviceability is temporarily unavailable. Please try again later.';

  return {
    available: false,
    configured: Boolean(shiprocketQuote.configured),
    serviceable: false,
    shipping_fee_paise: 0,
    cod_available: false,
    cod_fee_paise: 0,
    actual_shipping_cost_paise: 0,
    actual_cod_cost_paise: 0,
    prepaid_subsidy_paise: 0,
    cod_subsidy_paise: 0,
    courier_id: null,
    courier_name: null,
    etd: null,
    rate_source: reason,
    error_reason: reason,
    message: customerMessage
  };
};

/**
 * Create a Razorpay Magic Checkout Session + Order (items subtotal only — NO shipping/COD pre-added).
 */
const createMagicCheckoutSession = async ({ payload = {}, firebaseUser = null, guestSessionId = null } = {}) => {
  const snapshot = await resolveStore2ItemsSnapshot({
    items: payload.items,
    customForgeItems: payload.custom_forge_items,
    cartId: payload.cart_id,
    firebaseUser,
    guestSessionId
  });

  const sessionToken = `MRSHCHK_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`.slice(0, 40);
  const customerId = firebaseUser?.uid
    ? (await resolveCheckoutCustomer({
      firebaseUser,
      guestSessionId,
      buyerName: firebaseUser.name || firebaseUser.displayName,
      buyerEmail: firebaseUser.email,
      buyerPhone: firebaseUser.phoneNumber || firebaseUser.phone
    })).customer_id
    : null;

  const gatewayOrder = await razorpayService.createRazorpayOrder({
    storeId: STORE_2_ID,
    amountPaise: snapshot.subtotal_paise,
    receipt: sessionToken,
    lineItems: snapshot.line_items,
    lineItemsTotal: snapshot.subtotal_paise,
    notes: {
      store_id: '2',
      checkout_session_id: sessionToken,
      order_kind: snapshot.order_kind,
      total_weight_grams: String(snapshot.total_weight_grams)
    }
  });

  const magicConsent = whatsappConsentService.parseCheckoutConsent({
    payload,
    expectedSource: 'store2_magic_checkout',
    buyerPhone: firebaseUser?.phoneNumber || firebaseUser?.phone || payload.customer_phone || payload.phone,
    recipientPhone: payload.shipping_address?.phone
  });

  const mcsConsentCols = await tableHasColumns('magic_checkout_sessions', [
    'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
    'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
  ]);

  const mcsCols = [
    'session_token', 'store_id', 'firebase_uid', 'customer_id', 'guest_session_id',
    'order_kind', 'razorpay_order_id', 'currency', 'items_subtotal_paise',
    'total_weight_grams', 'package_dimensions_cm', 'cod_eligible',
    'items_snapshot', 'custom_forge_payload', 'expires_at'
  ];
  const mcsVals = ['?', '2', '?', '?', '?', '?', '?', "'INR'", '?', '?', '?', '?', '?', '?', 'DATE_ADD(NOW(), INTERVAL 2 HOUR)'];
  const mcsParams = [
    sessionToken,
    firebaseUser?.uid || null,
    customerId,
    guestSessionId ? String(guestSessionId).slice(0, 128) : null,
    snapshot.order_kind,
    gatewayOrder.gateway_order_id,
    snapshot.subtotal_paise,
    snapshot.total_weight_grams,
    JSON.stringify(snapshot.package_dimensions_cm),
    snapshot.cod_eligible ? 1 : 0,
    JSON.stringify(snapshot.items),
    snapshot.order_kind === 'custom_forge' ? JSON.stringify(payload.custom_forge_items || []) : null
  ];

  if (mcsConsentCols.whatsapp_opt_in && magicConsent.present) {
    mcsCols.push(
      'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
      'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
    );
    mcsVals.push('?', '?', '?', '?', '?', '?');
    mcsParams.push(
      magicConsent.order_updates_granted ? 1 : 0,
      magicConsent.feedback_granted ? 1 : 0,
      magicConsent.bound_phone || null,
      magicConsent.consent_at || null,
      magicConsent.consent_source || null,
      magicConsent.wording_version || null
    );
  }

  await pool.execute(
    `INSERT INTO magic_checkout_sessions (${mcsCols.join(', ')}) VALUES (${mcsVals.join(', ')})`,
    mcsParams
  );

  const checkoutConfigId = razorpayService.getCheckoutConfigId(STORE_2_ID);

  return {
    session_token: sessionToken,
    razorpay_order_id: gatewayOrder.gateway_order_id,
    amount_paise: snapshot.subtotal_paise,
    currency: 'INR',
    key_id: razorpayService.getKeyId(STORE_2_ID),
    checkout_config_id: checkoutConfigId || null,
    magic_checkout_enabled: Boolean(checkoutConfigId),
    line_items_total: snapshot.subtotal_paise,
    line_items: snapshot.line_items,
    order_kind: snapshot.order_kind,
    cod_eligible: snapshot.cod_eligible,
    total_weight_grams: snapshot.total_weight_grams
  };
};

const findMagicSessionByOrderId = async (orderId, connection = pool) => {
  const cleanId = String(orderId || '').trim();
  if (!cleanId) return null;
  const [rows] = await connection.execute(
    'SELECT * FROM magic_checkout_sessions WHERE (razorpay_order_id = ? OR session_token = ?) AND store_id = 2 LIMIT 1',
    [cleanId, cleanId]
  );
  return rows && rows.length > 0 ? rows[0] : null;
};

/**
 * Razorpay Magic Checkout S2S: Get Promotions
 * POST /api/razorpay/magic/promotions/list
 */
const getMagicPromotions = async ({ order_id } = {}) => {
  const session = await findMagicSessionByOrderId(order_id);
  if (!session || session.status !== 'initiated') {
    return { promotions: [] };
  }

  const subtotalPaise = parseInt(session.items_subtotal_paise, 10) || 0;
  const [coupons] = await pool.execute(
    `SELECT code, discount_type, discount_value, min_order_value, max_discount_amount, usage_limit, usage_count
     FROM coupons
     WHERE store_id = 2
       AND active = 1
       AND (starts_at IS NULL OR starts_at <= NOW())
       AND (expires_at IS NULL OR expires_at >= NOW())
       AND (min_order_value IS NULL OR min_order_value <= ?)
       AND (usage_limit IS NULL OR usage_limit = 0 OR usage_count < usage_limit)
     ORDER BY discount_value DESC
     LIMIT 15`,
    [subtotalPaise]
  );

  const promotions = (coupons || []).map((c) => {
    const val = parseInt(c.discount_value, 10) || 0;
    const minRupees = Math.round((parseInt(c.min_order_value, 10) || 0) / 100);
    const maxRupees = Math.round((parseInt(c.max_discount_amount, 10) || 0) / 100);

    let summary = c.discount_type === 'percent'
      ? `${val}% off on your order`
      : `₹${Math.round(val / 100)} off on your order`;

    const terms = [];
    if (c.discount_type === 'percent' && maxRupees > 0) terms.push(`up to ₹${maxRupees}`);
    if (minRupees > 0) terms.push(`minimum order ₹${minRupees}`);
    const description = terms.length > 0 ? `${summary} (${terms.join(', ')})` : summary;

    return {
      code: String(c.code).toUpperCase(),
      summary,
      description
    };
  });

  return { promotions };
};

/**
 * Razorpay Magic Checkout S2S: Apply Promotions
 * POST /api/razorpay/magic/promotions/apply
 */
const applyMagicPromotion = async ({ order_id, code } = {}) => {
  const session = await findMagicSessionByOrderId(order_id);
  if (!session || session.status !== 'initiated') {
    return { valid: false, failure_reason: 'Invalid or expired order session.' };
  }

  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) {
    return { valid: false, failure_reason: 'Please enter a valid coupon code.' };
  }

  const subtotalPaise = parseInt(session.items_subtotal_paise, 10) || 0;
  const result = await couponService.validateCoupon(cleanCode, subtotalPaise, STORE_2_ID, session.customer_id || null);

  if (!result.valid) {
    return {
      valid: false,
      failure_reason: result.message || 'Promotion code is not applicable to this order.'
    };
  }

  const rawDiscountPaise = result.discount_paise !== undefined
    ? parseInt(result.discount_paise, 10)
    : ((parseInt(result.discount_amount, 10) || 0) * 100);
  const cappedDiscountPaise = Math.max(0, Math.min(rawDiscountPaise, subtotalPaise));

  await pool.execute(
    'UPDATE magic_checkout_sessions SET applied_coupon_code = ?, discount_paise = ? WHERE id = ?',
    [cleanCode, cappedDiscountPaise, session.id]
  );

  return {
    valid: true,
    promotion: {
      code: cleanCode,
      value: cappedDiscountPaise
    }
  };
};

/**
 * Razorpay Magic Checkout S2S: Fetch Shipping Info
 * POST /api/razorpay/magic/shipping-info
 */
const getMagicShippingInfo = async ({ order_id, razorpay_order_id, addresses = [] } = {}) => {
  const lookupId = razorpay_order_id || order_id;
  const session = await findMagicSessionByOrderId(lookupId);

  if (!session || !Array.isArray(addresses)) {
    return {
      addresses: (Array.isArray(addresses) ? addresses : []).map((addr) => ({
        id: String(addr?.id ?? '0'),
        zipcode: String(addr?.zipcode || ''),
        state_code: String(addr?.state_code || ''),
        country: String(addr?.country || 'IN'),
        shipping_methods: [{
          id: 'unavailable',
          name: 'Delivery Unavailable',
          description: 'Session expired or invalid order reference',
          serviceable: false,
          shipping_fee: 0,
          cod: false,
          cod_fee: 0
        }]
      }))
    };
  }

  const subtotalPaise = parseInt(session.items_subtotal_paise, 10) || 0;
  const weightGrams = parseInt(session.total_weight_grams, 10) || 500;
  const dimsCm = safeJsonParse(session.package_dimensions_cm, null);
  const codAllowedOnSession = Boolean(session.cod_eligible);

  const enriched = await Promise.all(addresses.map(async (addr) => {
    const rawZip = String(addr?.zipcode || '').trim();
    const rawCountry = String(addr?.country || 'IN').trim().toUpperCase();
    const isIndia = !rawCountry || rawCountry === 'IN' || rawCountry === 'INDIA';

    if (!isIndia || !/^\d{6}$/.test(rawZip)) {
      return {
        id: String(addr?.id ?? '0'),
        zipcode: rawZip,
        state_code: String(addr?.state_code || ''),
        country: String(addr?.country || 'IN'),
        shipping_methods: [{
          id: 'shiprocket_standard',
          name: 'Standard Tracked Delivery',
          description: 'Delivery is currently available only within India (valid 6-digit PIN required).',
          serviceable: false,
          shipping_fee: 0,
          cod: false,
          cod_fee: 0
        }]
      };
    }

    const quote = await resolveStore2DeliveryQuote({
      deliveryPincode: rawZip,
      region: addr?.state_code || '',
      subtotalPaise,
      weightGrams,
      dimensionsCm: dimsCm,
      allowCod: codAllowedOnSession
    });

    const codFlag = Boolean(quote.serviceable && quote.cod_available);
    const codFeePaise = codFlag ? Math.max(0, parseInt(quote.cod_fee_paise, 10) || 0) : 0;
    const shipFeePaise = quote.serviceable ? Math.max(0, parseInt(quote.shipping_fee_paise, 10) || 0) : 0;

    if (quote.serviceable) {
      try {
        const sessCols = await tableHasColumns('magic_checkout_sessions', ['actual_shipping_cost_paise', 'actual_cod_cost_paise', 'shipping_subsidy_paise']);
        if (sessCols.actual_shipping_cost_paise) {
          await pool.execute(
            `UPDATE magic_checkout_sessions
             SET shipping_fee_paise = ?, cod_fee_paise = ?, actual_shipping_cost_paise = ?, actual_cod_cost_paise = ?, shipping_subsidy_paise = ?
             WHERE id = ?`,
            [
              shipFeePaise,
              codFeePaise,
              codFlag ? (quote.actual_cod_shipping_cost_paise || quote.actual_shipping_cost_paise || 0) : (quote.actual_shipping_cost_paise || 0),
              quote.actual_cod_cost_paise || 0,
              codFlag ? (quote.cod_subsidy_paise || 0) : (quote.prepaid_subsidy_paise || 0),
              session.id
            ]
          );
        }
      } catch (_) {}
    }

    return {
      id: String(addr?.id ?? '0'),
      zipcode: rawZip,
      state_code: String(addr?.state_code || ''),
      country: String(addr?.country || 'IN'),
      shipping_methods: [{
        id: 'shiprocket_standard',
        name: quote.serviceable ? 'Standard Tracked Delivery' : 'PIN Code Not Serviceable',
        description: quote.serviceable
          ? (quote.etd ? `Estimated delivery: ${quote.etd}` : 'Insured tracked courier delivery across India')
          : 'Courier delivery is not serviceable for this PIN code.',
        serviceable: Boolean(quote.serviceable),
        shipping_fee: shipFeePaise,
        cod: codFlag,
        cod_fee: codFeePaise
      }]
    };
  }));

  return { addresses: enriched };
};

/**
 * Sync confirmed Prepaid (`paid`) or COD (`COD`) Store 2 order to Shiprocket idempotently.
 * Custom Forge made-to-order sculptures are synced only when `forceDispatch` is true OR when
 * explicit `MARSHANS_SHIPROCKET_AUTO_CREATE_CF=true` (avoiding premature courier pickup before 3D printing).
 */
/**
 * Validates Store 2 Retail or Custom Forge order eligibility AND persistent Ready-to-Ship approval
 * before any Shiprocket shipment creation.
 * Blocks cancelled, refunded, failed, unpaid non-COD, pre-Ready-to-Ship, unverified measurements, and malformed addresses.
 */
const validateOrderForShiprocketDispatch = (ord, isCustomForge = false) => {
  const fulfillmentService = require('./fulfillmentService');
  return fulfillmentService.validateOrderReadinessStrict(ord, {
    storeId: STORE_2_ID,
    isCustomForge,
    requireReadyToShipApproval: true
  });
};

/**
 * Queries Shiprocket by order_id / channel_order_id (order_number) to reconcile uncertain shipments
 * without creating duplicates, enforcing exact seller/channel ownership, unique matches, bound ID checks,
 * dummy AWB rejection, and fenced persistence without silent SQL fallbacks.
 */
const reconcileRemoteShiprocketOrder = async ({ ord, table, isCustomForge = false } = {}) => {
  if (!ord?.order_number) return { found: false, ambiguous: false };
  const fulfillmentService = require('./fulfillmentService');

  let effectiveSettings = null;
  let peerSettings = null;
  try {
    [effectiveSettings, peerSettings] = await Promise.all([
      fulfillmentService.getEffectiveStoreLogisticsSettings(STORE_2_ID, { strict: true }),
      fulfillmentService.getEffectiveStoreLogisticsSettings(1, { strict: true })
    ]);
  } catch (cfgErr) {
    const rootCode = cfgErr?.causeCode || cfgErr?.code || cfgErr?.errors?.[0]?.code || '';
    const dbMissingInUnitTest = process.env.NODE_ENV !== 'production' &&
      ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(rootCode);
    if (!dbMissingInUnitTest) {
      throw cfgErr;
    }
    const base2 = shiprocketService.getShiprocketConfig(STORE_2_ID);
    const base1 = shiprocketService.getShiprocketConfig(1);
    effectiveSettings = {
      shiprocket_company_id: base2.companyId,
      shiprocket_channel_id: base2.channelId,
      settings_conflict: null
    };
    peerSettings = {
      shiprocket_company_id: base1.companyId,
      shiprocket_channel_id: base1.channelId,
      settings_conflict: null
    };
  }

  if (effectiveSettings?.settings_conflict) {
    return {
      found: false,
      ambiguous: false,
      code: effectiveSettings.settings_conflict.code || 'SETTINGS_CONFLICT',
      error: effectiveSettings.settings_conflict.message || 'Conflicting Store 2 logistics settings.'
    };
  }

  let validated = null;
  if (ord.shiprocket_order_id) {
    const byId = await shiprocketService.getShiprocketOrderById(ord.shiprocket_order_id, STORE_2_ID);
    if (!byId.ok || byId.ambiguous) {
      return { found: false, ambiguous: Boolean(byId.ambiguous), error: byId.error || 'Shiprocket order lookup failed.' };
    }
    validated = fulfillmentService.validateAndExtractRemoteOrderMatch({
      storeId: STORE_2_ID,
      remoteOrder: byId.order,
      expectedChannelOrderId: ord.order_number,
      expectedSellerId: effectiveSettings.shiprocket_company_id,
      expectedChannelId: effectiveSettings.shiprocket_channel_id,
      peerChannelId: peerSettings?.shiprocket_channel_id || null,
      boundSrOrderId: ord.shiprocket_order_id || null,
      boundSrShipmentId: ord.shiprocket_shipment_id || null,
      boundAwb: ord.awb_code || null,
      persistedChannelId: ord.shiprocket_channel_id || null,
      persistedCompanyId: ord.shiprocket_company_id || null,
      authenticatedSellerId: byId.sellerCompanyId
    });
  } else {
    const lookup = await shiprocketService.lookupOrdersBySearch(ord.order_number, STORE_2_ID);
    if (!lookup.ok || lookup.ambiguous) {
      return { found: false, ambiguous: Boolean(lookup.ambiguous), error: lookup.error || 'Shiprocket search lookup failed.' };
    }
    validated = fulfillmentService.validateAndExtractRemoteOrderMatch({
      storeId: STORE_2_ID,
      remoteOrders: lookup.orders || [],
      expectedChannelOrderId: ord.order_number,
      expectedSellerId: effectiveSettings.shiprocket_company_id,
      expectedChannelId: effectiveSettings.shiprocket_channel_id,
      peerChannelId: peerSettings?.shiprocket_channel_id || null,
      boundSrOrderId: ord.shiprocket_order_id || null,
      boundSrShipmentId: ord.shiprocket_shipment_id || null,
      boundAwb: ord.awb_code || null,
      persistedChannelId: ord.shiprocket_channel_id || null,
      persistedCompanyId: ord.shiprocket_company_id || null,
      authenticatedSellerId: lookup.sellerCompanyId
    });
  }

  if (!validated.ok) {
    return { found: false, ambiguous: Boolean(validated.ambiguous), code: validated.code, error: validated.reason };
  }
  if (!validated.found) {
    return { found: false, ambiguous: false };
  }

  const remoteSrOrderId = validated.srOrderId;
  const remoteShipmentId = validated.srShipmentId;
  const remoteAwb = validated.awbCode;
  const remoteCourier = validated.courierName;
  const statusCol = isCustomForge ? 'production_status' : 'fulfillment_status';

  const opsCols = await tableHasColumns(table, [
    'shiprocket_order_id',
    'shiprocket_shipment_id',
    'awb_code',
    'courier_name',
    'shiprocket_status',
    'shiprocket_channel_id',
    'shiprocket_company_id'
  ]);
  if (!opsCols.shiprocket_order_id) {
    throw Object.assign(new Error(`Required column shiprocket_order_id missing on ${table} during reconciliation.`), {
      statusCode: 503,
      code: 'RECONCILE_SCHEMA_INCOMPLETE'
    });
  }

  const snapSrOrderId = ord.shiprocket_order_id ? String(ord.shiprocket_order_id) : null;
  const snapSrShipId = ord.shiprocket_shipment_id ? String(ord.shiprocket_shipment_id) : null;
  const snapAwb = ord.awb_code ? String(ord.awb_code).trim() : null;
  const snapStatusUpper = String(ord.shiprocket_status || '').toUpperCase();
  const allowedReconcileStates = new Set(['SYNC_UNCERTAIN', 'DISPATCHING', 'AWB_UNCERTAIN', '', 'NEW']);

  const runLegacyReconcileUpdate = async (dbConn, inRealTx) => {
    let lockedOrd = ord;
    if (inRealTx) {
      const selectExtras = [
        'shiprocket_order_id',
        opsCols.shiprocket_shipment_id ? 'shiprocket_shipment_id' : 'NULL AS shiprocket_shipment_id',
        opsCols.awb_code ? 'awb_code' : 'NULL AS awb_code',
        opsCols.courier_name ? 'courier_name' : 'NULL AS courier_name',
        opsCols.shiprocket_status ? 'shiprocket_status' : 'NULL AS shiprocket_status',
        opsCols.shiprocket_channel_id ? 'shiprocket_channel_id' : 'NULL AS shiprocket_channel_id',
        opsCols.shiprocket_company_id ? 'shiprocket_company_id' : 'NULL AS shiprocket_company_id'
      ].join(', ');
      const [lockedRows] = await dbConn.execute(
        `SELECT id, order_number, ${statusCol} AS current_stage, ${selectExtras}
         FROM ${table} WHERE id = ? AND store_id = 2 LIMIT 1 FOR UPDATE`,
        [ord.id]
      );
      if (!lockedRows || !lockedRows[0]) {
        throw Object.assign(new Error(`Order ${ord.order_number} vanished under reconciliation lock.`), {
          statusCode: 409,
          code: 'TARGET_ORDER_VANISHED_UNDER_LOCK'
        });
      }
      lockedOrd = lockedRows[0];
    }

    const curSrOrderId = lockedOrd.shiprocket_order_id ? String(lockedOrd.shiprocket_order_id) : null;
    const curSrShipId = lockedOrd.shiprocket_shipment_id ? String(lockedOrd.shiprocket_shipment_id) : null;
    const curAwb = lockedOrd.awb_code ? String(lockedOrd.awb_code).trim() : null;
    const curStatusUpper = String(lockedOrd.shiprocket_status || '').toUpperCase();

    if (
      curSrOrderId !== snapSrOrderId ||
      curSrShipId !== snapSrShipId ||
      curAwb !== snapAwb ||
      curStatusUpper !== snapStatusUpper ||
      !allowedReconcileStates.has(curStatusUpper)
    ) {
      throw Object.assign(
        new Error(`Reconciliation fence lost or concurrent state drift detected on order ${ord.order_number}.`),
        { statusCode: 409, code: 'RECONCILE_PERSISTENCE_FAILED' }
      );
    }

    if (
      (curSrOrderId && String(curSrOrderId) !== String(remoteSrOrderId)) ||
      (curSrShipId && remoteShipmentId && String(curSrShipId) !== String(remoteShipmentId)) ||
      (curAwb && remoteAwb && String(curAwb) !== String(remoteAwb)) ||
      (lockedOrd.shiprocket_channel_id && validated.channelId && Number(lockedOrd.shiprocket_channel_id) !== Number(validated.channelId)) ||
      (lockedOrd.shiprocket_company_id && validated.companyId && Number(lockedOrd.shiprocket_company_id) !== Number(validated.companyId))
    ) {
      throw Object.assign(
        new Error(`Locked order identity conflicts with Shiprocket reconciliation payload for ${ord.order_number}.`),
        { statusCode: 409, code: 'RECONCILE_PERSISTENCE_FAILED' }
      );
    }

    const effectiveAwb = remoteAwb || curAwb || null;
    const effectiveCourier = remoteCourier || lockedOrd.courier_name || null;
    const effectiveShipmentId = remoteShipmentId || curSrShipId || null;
    const nextStatus = effectiveAwb ? 'AWB_ASSIGNED' : 'NEW';

    const sets = [
      'shiprocket_order_id = ?',
      'shiprocket_shipment_id = COALESCE(?, shiprocket_shipment_id)',
      'awb_code = COALESCE(?, awb_code)',
      'courier_name = COALESCE(?, courier_name)'
    ];
    const params = [remoteSrOrderId, effectiveShipmentId, effectiveAwb, effectiveCourier];
    if (opsCols.shiprocket_status) {
      sets.push("shiprocket_status = CASE WHEN UPPER(COALESCE(shiprocket_status, '')) IN ('SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RTO_INITIATED', 'RTO_DELIVERED', 'CANCELLED') THEN shiprocket_status ELSE ? END");
      params.push(nextStatus);
    }
    if (opsCols.shiprocket_channel_id) {
      sets.push('shiprocket_channel_id = COALESCE(shiprocket_channel_id, ?)');
      params.push(validated.channelId || null);
    }
    if (opsCols.shiprocket_company_id) {
      sets.push('shiprocket_company_id = COALESCE(shiprocket_company_id, ?)');
      params.push(validated.companyId || null);
    }
    params.push(ord.id, remoteSrOrderId);
    if (effectiveAwb) {
      params.push(effectiveAwb);
    }

    const [updRes] = await dbConn.execute(
      `UPDATE ${table}
       SET ${sets.join(', ')}
       WHERE id = ? AND store_id = 2
         AND (shiprocket_order_id IS NULL OR shiprocket_order_id = ?)
         ${effectiveAwb ? 'AND (awb_code IS NULL OR awb_code = ?)' : ''}
         AND UPPER(COALESCE(shiprocket_status, '')) IN ('SYNC_UNCERTAIN', 'DISPATCHING', 'AWB_UNCERTAIN', '', 'NEW')`,
      params
    );

    if (Number(updRes?.affectedRows || 0) !== 1) {
      throw Object.assign(
        new Error(`Fenced reconciliation persistence failed or lost state fence for order ${ord.order_number}.`),
        { statusCode: 409, code: 'RECONCILE_PERSISTENCE_FAILED' }
      );
    }

    return {
      found: true,
      reconciled: true,
      synced: true,
      shiprocket_order_id: remoteSrOrderId,
      shiprocket_shipment_id: effectiveShipmentId,
      awb_code: effectiveAwb,
      courier_name: effectiveCourier,
      channel_id: validated.channelId,
      company_id: validated.companyId,
      shiprocket_status: nextStatus
    };
  };

  let connection = null;
  let usePoolFallback = false;
  try {
    connection = await pool.getConnection();
  } catch (connErr) {
    const connRootCode = connErr?.code || connErr?.errors?.[0]?.code || '';
    if (process.env.NODE_ENV === 'production' || !['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(connRootCode)) {
      throw connErr;
    }
    usePoolFallback = true;
  }

  if (usePoolFallback) {
    return runLegacyReconcileUpdate(pool, false);
  }

  try {
    await connection.beginTransaction();
    const out = await runLegacyReconcileUpdate(connection, true);
    await connection.commit();
    return out;
  } catch (txErr) {
    await connection.rollback().catch(() => {});
    throw txErr;
  } finally {
    if (connection) connection.release();
  }
};

/**
 * Sync eligible Store 2 order to Shiprocket idempotently with durable claim locking and external reconciliation.
 * Never triggers prematurely on order placement or payment verification unless `forceDispatch` is true
 * (or explicit legacy opt-in flags are set).
 */
const syncOrderToShiprocket = async ({
  orderId,
  isCustomForge = false,
  forceDispatch = false,
  pickupLocation = null,
  reconcileRemote = false
} = {}) => {
  const cfg = shiprocketService.getShiprocketConfig(STORE_2_ID);
  if (!cfg.configured) {
    return { synced: false, configured: false, reason: 'Shiprocket credentials not configured' };
  }

  // Premature auto-dispatch at order placement / payment verification is permanently disabled.
  // An order may only dispatch after persistent Ready to Ship approval is recorded by authorized staff.
  if (!forceDispatch) {
    return {
      synced: false,
      deferred: true,
      code: 'AWAITING_READY_TO_SHIP_APPROVAL',
      reason: 'Order awaiting authorized Ready to Ship approval before Shiprocket shipment creation.'
    };
  }

  const lockKey = `${STORE_2_ID}:${isCustomForge ? 1 : 0}:${String(orderId)}`;
  if (inFlightDispatchLocks.has(lockKey)) {
    return { synced: false, in_flight: true, reason: 'SHIPMENT_DISPATCH_IN_PROGRESS' };
  }
  inFlightDispatchLocks.add(lockKey);

  const table = isCustomForge ? 'custom_forge_orders' : 'orders';
  let claimedDbDispatch = false;
  let srCols = {};
  let opsCols = {};

  try {
    srCols = await tableHasColumns(table, ['shiprocket_order_id', 'shiprocket_shipment_id', 'awb_code', 'courier_name', 'cod_fee', 'refund_id', 'refund_status']);
    opsCols = await tableHasColumns(table, ['shiprocket_status']);

    const [rows] = await pool.execute(`SELECT * FROM ${table} WHERE id = ? AND store_id = 2 LIMIT 1`, [orderId]);
    if (!rows || rows.length === 0) {
      return { synced: false, reason: 'Order not found' };
    }
    const ord = rows[0];

    if (srCols.shiprocket_order_id && ord.shiprocket_order_id) {
      return {
        synced: true,
        already_synced: true,
        shiprocket_order_id: ord.shiprocket_order_id,
        shiprocket_shipment_id: ord.shiprocket_shipment_id || null,
        awb_code: ord.awb_code || null,
        courier_name: ord.courier_name || ord.courier || null
      };
    }

    const eligibility = validateOrderForShiprocketDispatch(ord, isCustomForge);
    if (!eligibility.eligible) {
      return {
        synced: false,
        deferred: Boolean(eligibility.deferred),
        code: eligibility.code,
        reason: eligibility.reason
      };
    }

    const priorSrStatus = String(ord.shiprocket_status || '').trim().toUpperCase();
    if (priorSrStatus === 'DISPATCHING' && !reconcileRemote) {
      return { synced: false, in_flight: true, reason: 'SHIPMENT_DISPATCH_IN_PROGRESS' };
    }

    // Ambiguous previous createAdhocOrder outcome -> ALWAYS reconcile externally before retrying
    if (priorSrStatus === 'SYNC_UNCERTAIN' || reconcileRemote) {
      const reconciled = await reconcileRemoteShiprocketOrder({ ord, table, isCustomForge });
      if (reconciled.found) {
        return reconciled;
      }
      if (reconciled.ambiguous || reconciled.error) {
        return {
          synced: false,
          uncertain: true,
          code: 'SYNC_UNCERTAIN_RECONCILE_FAILED',
          reason: reconciled.error || 'Shiprocket reconciliation failed while checking remote order; blind retry blocked.'
        };
      }
      if (priorSrStatus === 'SYNC_UNCERTAIN' && !reconcileRemote) {
        return {
          synced: false,
          uncertain: true,
          code: 'SYNC_UNCERTAIN_EXISTS',
          reason: 'Previous Shiprocket dispatch had an uncertain response and was confirmed absent remotely; pass reconcileRemote=true to retry safely.'
        };
      }
    }

    // Verify pickup location + fresh seller/channel ownership before claiming/creating remote order
    const fulfillmentService = require('./fulfillmentService');
    const [effectiveSettings, peerSettings] = await Promise.all([
      fulfillmentService.getEffectiveStoreLogisticsSettings(STORE_2_ID, { strict: true }),
      fulfillmentService.getEffectiveStoreLogisticsSettings(1, { strict: false })
    ]);
    if (effectiveSettings.settings_conflict) {
      return {
        synced: false,
        code: effectiveSettings.settings_conflict.code || 'SETTINGS_CONFLICT',
        reason: effectiveSettings.settings_conflict.message || 'Conflicting Store 2 logistics settings between DB and env.'
      };
    }

    const targetPickupLoc = pickupLocation || effectiveSettings.pickup_location_name || cfg.pickupLocation;
    const prereq = await shiprocketService.verifyDispatchPrerequisites({
      storeId: STORE_2_ID,
      pickupLocation: targetPickupLoc,
      pickupLocationId: effectiveSettings.pickup_location_id ?? cfg.pickupLocationId ?? null,
      pickupAddress: effectiveSettings.pickup_address ?? cfg.pickupAddress ?? null,
      pickupPincode: effectiveSettings.pickup_pincode ?? cfg.pickupPincode ?? null,
      apiOnlyPickupAllowed: Boolean(effectiveSettings.api_only_pickup_allowed),
      sellerCompanyId: effectiveSettings.shiprocket_company_id ?? cfg.companyId ?? null,
      channelId: effectiveSettings.shiprocket_channel_id ?? cfg.channelId ?? null,
      brandName: effectiveSettings.brand_name || cfg.brandName || 'THE MARSHANS',
      storeConfig: {
        ...cfg,
        pickupLocation: targetPickupLoc,
        pickupLocationId: effectiveSettings.pickup_location_id ?? cfg.pickupLocationId,
        pickupAddress: effectiveSettings.pickup_address ?? cfg.pickupAddress,
        pickupPincode: effectiveSettings.pickup_pincode ?? cfg.pickupPincode,
        companyId: effectiveSettings.shiprocket_company_id ?? cfg.companyId,
        channelId: effectiveSettings.shiprocket_channel_id ?? cfg.channelId,
        brandName: effectiveSettings.brand_name || cfg.brandName,
        apiOnlyPickupAllowed: Boolean(effectiveSettings.api_only_pickup_allowed),
        settings_conflict: effectiveSettings.settings_conflict || null
      },
      peerConfig: {
        ...shiprocketService.getShiprocketConfig(1),
        pickupLocation: peerSettings.pickup_location_name,
        pickupLocationId: peerSettings.pickup_location_id,
        pickupAddress: peerSettings.pickup_address,
        pickupPincode: peerSettings.pickup_pincode,
        companyId: peerSettings.shiprocket_company_id,
        channelId: peerSettings.shiprocket_channel_id,
        brandName: peerSettings.brand_name,
        apiOnlyPickupAllowed: Boolean(peerSettings.api_only_pickup_allowed),
        settings_conflict: peerSettings.settings_conflict || null
      },
      forceRefresh: true
    });
    const pickupCheck = prereq.pickupCheck || { status: 'unverified', verified: false, reason: prereq.reason };
    if (!prereq.verified) {
      return {
        synced: false,
        code: prereq.reason || 'PICKUP_LOCATION_INVALID',
        pickup_status: pickupCheck.status || 'unverified',
        phone_verified: Boolean(pickupCheck.phone_verified),
        api_eligible: Boolean(pickupCheck.api_eligible),
        reason: prereq.error || (pickupCheck.status === 'unverified'
          ? `Pickup location '${pickupCheck.pickupLocation}' is unverified/inactive in Shiprocket.`
          : (pickupCheck.status === 'missing'
              ? `Pickup location '${pickupCheck.pickupLocation}' was not found in Shiprocket pickup addresses.`
              : 'Shiprocket pickup or channel verification failed.'))
      };
    }

    // Acquire atomic multi-worker DB claim before external write
    if (opsCols.shiprocket_status) {
      const [claimRes] = await pool.execute(
        `UPDATE ${table}
         SET shiprocket_status = 'DISPATCHING'
         WHERE id = ? AND store_id = 2
           ${srCols.shiprocket_order_id ? 'AND shiprocket_order_id IS NULL' : ''}
           AND (
             COALESCE(shiprocket_status, '') NOT IN ('DISPATCHING', 'SYNC_UNCERTAIN', 'CANCELLED', 'RTO_DELIVERED')
             ${reconcileRemote ? "OR shiprocket_status = 'SYNC_UNCERTAIN'" : ''}
           )`,
        [orderId]
      );
      if (Number(claimRes?.affectedRows || 0) === 0) {
        const [reRows] = await pool.execute(`SELECT shiprocket_order_id, shiprocket_shipment_id, awb_code, shiprocket_status FROM ${table} WHERE id = ? LIMIT 1`, [orderId]);
        const latest = reRows?.[0] || {};
        if (latest.shiprocket_order_id) {
          return {
            synced: true,
            already_synced: true,
            shiprocket_order_id: latest.shiprocket_order_id,
            shiprocket_shipment_id: latest.shiprocket_shipment_id || null,
            awb_code: latest.awb_code || null
          };
        }
        return {
          synced: false,
          in_flight: String(latest.shiprocket_status || '').toUpperCase() === 'DISPATCHING',
          uncertain: String(latest.shiprocket_status || '').toUpperCase() === 'SYNC_UNCERTAIN',
          reason: `Concurrent dispatch claim already active or uncertain (status: ${latest.shiprocket_status || 'unknown'}).`
        };
      }
      claimedDbDispatch = true;
    }

    const { isCod, addr } = eligibility;
    let orderItems = [];
    let totalWeightGrams = 500;
    let packageDims = isCustomForge
      ? { length: 22, breadth: 20, height: 22 }
      : { length: 18, breadth: 15, height: 15 };

    if (isCustomForge) {
      const [cfItems] = await pool.execute(
        `SELECT ci.variant_id, ci.variant_sku_snapshot, ci.product_name_snapshot, ci.size_label_snapshot, ci.quantity, ci.unit_price,
                v.weight_grams AS db_weight_grams, v.dimensions_mm AS db_dimensions_mm
         FROM custom_forge_order_items ci
         LEFT JOIN custom_forge_product_variants v ON v.id = ci.variant_id
         WHERE ci.order_id = ?`,
        [orderId]
      ).catch(async () => pool.execute(
        'SELECT variant_sku_snapshot, product_name_snapshot, size_label_snapshot, quantity, unit_price FROM custom_forge_order_items WHERE order_id = ?',
        [orderId]
      ));
      let computedCfWeight = 0;
      orderItems = (cfItems || []).map((it) => {
        const skuUpper = String(it.variant_sku_snapshot || 'CF-ITEM').toUpperCase();
        const qty = parseInt(it.quantity, 10) || 1;
        const dbW = parseInt(it.db_weight_grams, 10);
        const unitW = (!isNaN(dbW) && dbW > 0)
          ? dbW
          : (skuUpper.includes('6IN') ? 400 : (skuUpper.includes('1.5FT') ? 1500 : (skuUpper.includes('2FT') ? 2000 : 1000)));
        computedCfWeight += unitW * qty;
        const dbDims = safeJsonParse(it.db_dimensions_mm, null);
        if (dbDims && Number(dbDims.length || dbDims.x) > 0 && Number(dbDims.breadth || dbDims.y) > 0 && Number(dbDims.height || dbDims.z) > 0) {
          packageDims = {
            length: Math.max(packageDims.length, Math.ceil(Number(dbDims.length || dbDims.x) / 10)),
            breadth: Math.max(packageDims.breadth, Math.ceil(Number(dbDims.breadth || dbDims.y) / 10)),
            height: Math.max(packageDims.height, Math.ceil(Number(dbDims.height || dbDims.z) / 10))
          };
        }
        return {
          name: `${it.product_name_snapshot} (${it.size_label_snapshot})`.slice(0, 120),
          sku: String(it.variant_sku_snapshot || 'CF-ITEM').slice(0, 50),
          units: qty,
          selling_price: Math.round((parseInt(it.unit_price, 10) || 0) / 100)
        };
      });
      if (computedCfWeight > 0) totalWeightGrams = computedCfWeight;
    } else {
      const [retItems] = await pool.execute(
        `SELECT oi.product_name, oi.sku, oi.quantity, oi.unit_price,
                COALESCE(mp.weight_grams, p.weight_grams) AS db_weight_grams,
                COALESCE(mp.dimensions_mm, p.dimensions_mm) AS db_dimensions_mm
         FROM order_items oi
         LEFT JOIN marshans_products mp ON mp.id = oi.marshans_product_id
         LEFT JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ?`,
        [orderId]
      ).catch(async () => pool.execute(
        'SELECT product_name, sku, quantity, unit_price FROM order_items WHERE order_id = ?',
        [orderId]
      ));
      let computedRetWeight = 0;
      orderItems = (retItems || []).map((it) => {
        const qty = parseInt(it.quantity, 10) || 1;
        const dbW = Math.round(Number(it.db_weight_grams) || 0);
        const unitW = dbW > 0 ? dbW : 500;
        computedRetWeight += unitW * qty;
        const dbDims = safeJsonParse(it.db_dimensions_mm, null);
        if (dbDims && Number(dbDims.length || dbDims.x) > 0 && Number(dbDims.breadth || dbDims.y) > 0 && Number(dbDims.height || dbDims.z) > 0) {
          packageDims = {
            length: Math.max(packageDims.length, Math.ceil(Number(dbDims.length || dbDims.x) / 10)),
            breadth: Math.max(packageDims.breadth, Math.ceil(Number(dbDims.breadth || dbDims.y) / 10)),
            height: Math.max(packageDims.height, Math.ceil(Number(dbDims.height || dbDims.z) / 10))
          };
        }
        return {
          name: String(it.product_name || '3D Print Item').slice(0, 120),
          sku: String(it.sku || 'MRSH-ITEM').slice(0, 50),
          units: qty,
          selling_price: Math.round((parseInt(it.unit_price, 10) || 0) / 100)
        };
      });
      if (computedRetWeight > 0) totalWeightGrams = computedRetWeight;
    }

    if (ord.checkout_session_id) {
      const [sess] = await pool.execute(
        'SELECT total_weight_grams, package_dimensions_cm FROM magic_checkout_sessions WHERE session_token = ? LIMIT 1',
        [ord.checkout_session_id]
      ).catch(() => [[]]);
      if (sess && sess[0]) {
        if (sess[0].total_weight_grams) totalWeightGrams = sess[0].total_weight_grams;
        const sessDims = safeJsonParse(sess[0].package_dimensions_cm, null);
        if (sessDims && sessDims.length && sessDims.breadth && sessDims.height) {
          packageDims = sessDims;
        }
      }
    }

    const buyerParts = String(ord.customer_name || addr.name || 'Customer').trim().split(/\s+/);
    const shipParts = String(addr.name || ord.customer_name || 'Customer').trim().split(/\s+/);
    const resolvedAddr1 = addr.address_line1 || addr.addressLine1 || addr.address || '';
    const resolvedAddr2 = addr.address_line2 || addr.addressLine2 || '';

    const srResult = await shiprocketService.createAdhocOrder({
      order_number: ord.order_number,
      buyer_company_name: ord.company_name || addr.company_name || null,
      billing_customer_name: buyerParts[0] || 'Customer',
      billing_last_name: buyerParts.slice(1).join(' '),
      billing_address: resolvedAddr1,
      billing_address_2: resolvedAddr2,
      billing_city: addr.city || '',
      billing_pincode: addr.pincode || '',
      billing_state: addr.state || '',
      billing_country: addr.country || 'India',
      billing_email: ord.customer_email || addr.email || '',
      billing_phone: ord.customer_phone || addr.phone || '',
      shipping_is_billing: false,
      shipping_customer_name: shipParts[0] || 'Customer',
      shipping_last_name: shipParts.slice(1).join(' '),
      shipping_address: resolvedAddr1,
      shipping_address_2: resolvedAddr2,
      shipping_city: addr.city || '',
      shipping_pincode: addr.pincode || '',
      shipping_state: addr.state || '',
      shipping_country: addr.country || 'India',
      shipping_phone: addr.phone || ord.customer_phone || '',
      order_items: orderItems,
      payment_method: isCod ? 'COD' : 'Prepaid',
      sub_total_rupees: Math.round((parseInt(ord.subtotal, 10) || 0) / 100),
      shipping_charges_rupees: Math.round((parseInt(ord.shipping_charge, 10) || 0) / 100),
      cod_fee_rupees: isCod ? Math.round((parseInt(ord.cod_fee, 10) || 0) / 100) : 0,
      total_discount_rupees: Math.round((parseInt(ord.discount_total, 10) || 0) / 100),
      length_cm: Math.max(10, Number(packageDims.length) || 20),
      breadth_cm: Math.max(10, Number(packageDims.breadth) || 20),
      height_cm: Math.max(5, Number(packageDims.height) || 20),
      weight_kg: Math.max(0.5, Number((totalWeightGrams / 1000).toFixed(2)))
    }, { storeId: STORE_2_ID, verificationEvidence: prereq, authoritativeSettings: effectiveSettings });

    if (srResult.created) {
      const createdAwbClean = shiprocketService.sanitizeAwbCode(srResult.awb_code || '') || null;
      if (srCols.shiprocket_order_id) {
        await pool.execute(
          `UPDATE ${table}
           SET shiprocket_order_id = ?,
               shiprocket_shipment_id = ?,
               awb_code = COALESCE(?, awb_code),
               courier_name = COALESCE(?, courier_name)
               ${opsCols.shiprocket_status ? ", shiprocket_status = COALESCE(?, 'NEW')" : ''}
           WHERE id = ?`,
          [
            srResult.shiprocket_order_id,
            srResult.shiprocket_shipment_id,
            createdAwbClean,
            srResult.courier_name || null,
            ...(opsCols.shiprocket_status ? [createdAwbClean ? 'AWB_ASSIGNED' : 'NEW'] : []),
            orderId
          ]
        ).catch(() => {});
      }

      const shipMetaCols = await tableHasColumns('fulfillment_shipments', ['shiprocket_order_id', 'courier_name', 'shipment_status', 'shiprocket_company_id', 'shiprocket_channel_id', 'brand_name']);
      if (shipMetaCols.shiprocket_order_id) {
        const metaSets = [
          'shiprocket_order_id = COALESCE(?, shiprocket_order_id)',
          'shiprocket_shipment_id = COALESCE(?, shiprocket_shipment_id)',
          'awb_code = COALESCE(?, awb_code)'
        ];
        const metaParams = [
          srResult.shiprocket_order_id || null,
          srResult.shiprocket_shipment_id || null,
          createdAwbClean
        ];
        if (shipMetaCols.courier_name && srResult.courier_name) {
          metaSets.push('courier_name = COALESCE(?, courier_name)');
          metaParams.push(srResult.courier_name);
        }
        if (shipMetaCols.shipment_status && createdAwbClean) {
          metaSets.push("shipment_status = CASE WHEN UPPER(COALESCE(shipment_status, 'NEW')) IN ('NEW', '') THEN 'AWB_ASSIGNED' ELSE shipment_status END");
        }
        if (shipMetaCols.shiprocket_company_id) {
          metaSets.push('shiprocket_company_id = COALESCE(?, shiprocket_company_id)');
          metaParams.push(srResult.seller_company_id || pickupCheck.sellerCompanyId || effectiveSettings.shiprocket_company_id || cfg.companyId || null);
        }
        if (shipMetaCols.shiprocket_channel_id) {
          metaSets.push('shiprocket_channel_id = COALESCE(?, shiprocket_channel_id)');
          metaParams.push(srResult.channel_id || prereq.channelCheck?.channelId || effectiveSettings.shiprocket_channel_id || cfg.channelId || null);
        }
        if (shipMetaCols.brand_name) {
          metaSets.push('brand_name = COALESCE(?, brand_name)');
          metaParams.push(srResult.brand_name || effectiveSettings.brand_name || cfg.brandName || 'THE MARSHANS');
        }
        await pool.execute(
          `UPDATE fulfillment_shipments SET ${metaSets.join(', ')} WHERE store_id = 2 AND is_custom_forge = ? AND order_id = ?`,
          [...metaParams, isCustomForge ? 1 : 0, orderId]
        ).catch(() => {});
      }

      if (isCustomForge) {
        await pool.execute(
          'INSERT INTO custom_forge_order_status_history (order_id, new_status, note, changed_by, created_at) VALUES (?, ?, ?, ?, NOW())',
          [orderId, ord.production_status || 'ready_to_ship', `Shiprocket shipment created (SR #${srResult.shiprocket_order_id})${createdAwbClean ? ` — AWB ${createdAwbClean}` : ' — awaiting AWB & pickup booking'}`, 'Shiprocket']
        );
      } else {
        await pool.execute(
          'INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, ?, ?, ?, NOW())',
          [orderId, ord.fulfillment_status || 'PROCESSING', 'Shiprocket', `Shiprocket shipment created (SR #${srResult.shiprocket_order_id})${createdAwbClean ? ` — AWB ${createdAwbClean}` : ' — awaiting AWB & pickup booking'}`]
        );
      }

      if (createdAwbClean) {
        dispatchStore2TrackingLifecycleAfterAwb({
          orderId,
          isCustomForge,
          courierName: srResult.courier_name || ord.courier_name || ord.courier || null,
          awbCode: createdAwbClean
        }).catch(() => {});
      }
      return srResult;
    }

    // Ambiguous timeout/5xx/malformed response: lock state as SYNC_UNCERTAIN to prevent blind duplicate create!
    if (claimedDbDispatch && opsCols.shiprocket_status) {
      const nextErrStatus = srResult.ambiguous ? 'SYNC_UNCERTAIN' : 'DISPATCH_FAILED';
      await pool.execute(
        `UPDATE ${table} SET shiprocket_status = ? WHERE id = ? AND store_id = 2 AND shiprocket_order_id IS NULL`,
        [nextErrStatus, orderId]
      ).catch(() => {});
    }

    return srResult;
  } catch (err) {
    if (claimedDbDispatch && opsCols.shiprocket_status) {
      await pool.execute(
        `UPDATE ${table} SET shiprocket_status = 'SYNC_UNCERTAIN' WHERE id = ? AND store_id = 2 AND shiprocket_order_id IS NULL`,
        [orderId]
      ).catch(() => {});
    }
    throw err;
  } finally {
    inFlightDispatchLocks.delete(lockKey);
  }
};

/**
 * Triggers Store 2 WhatsApp shipping/out-for-delivery notification after valid AWB assignment
 * when an order is already at a shipped/out-for-delivery stage (retrying skipped TRACKING_NOT_AVAILABLE rows).
 */
const dispatchStore2TrackingLifecycleAfterAwb = async ({ orderId, isCustomForge = false, courierName = null, awbCode = null } = {}) => {
  const cleanAwb = String(awbCode || '').trim();
  if (!cleanAwb) return;
  try {
    let hydratedOrder = null;
    if (isCustomForge) {
      hydratedOrder = await customForgeService.getCustomForgeOrderByIdInternal(orderId).catch(() => null);
    } else {
      const orderService = require('./orderService');
      hydratedOrder = await orderService.getOrderById(orderId, STORE_2_ID).catch(() => null);
    }
    if (!hydratedOrder || parseInt(hydratedOrder.store_id, 10) !== STORE_2_ID) return;

    const stage = String(
      isCustomForge ? (hydratedOrder.production_status || '') : (hydratedOrder.fulfillment_status || '')
    ).trim().toUpperCase();
    const srStatus = String(hydratedOrder.shiprocket_status || '').trim().toUpperCase();
    const whatsappNotificationService = require('./whatsappNotificationService');
    const trackingInfo = {
      courier: courierName || hydratedOrder.courier_name || hydratedOrder.courier || 'Shiprocket Partner Courier',
      tracking_no: cleanAwb,
      tracking_url: `https://shiprocket.co/tracking/${encodeURIComponent(cleanAwb)}`
    };

    if (stage === 'OUT_FOR_DELIVERY' || srStatus === 'OUT_FOR_DELIVERY') {
      await whatsappNotificationService.notifyOutForDelivery({
        order: hydratedOrder,
        orderId,
        storeId: STORE_2_ID,
        isCustomForge,
        trackingInfo
      });
    } else if (stage === 'SHIPPED' || srStatus === 'IN_TRANSIT') {
      await whatsappNotificationService.notifyShippingUpdate({
        order: hydratedOrder,
        orderId,
        storeId: STORE_2_ID,
        isCustomForge,
        trackingInfo
      });
    }
  } catch (err) {
    console.warn('[WhatsApp Post-AWB Dispatch Non-blocking Error]', err.message);
  }
};

/**
 * Resolve Store 1 or Store 2 Retail / Custom Forge order record for Admin Shiprocket operations.
 */
const loadStore2OrderForShiprocketOp = async (orderId, isCustomForge = false, storeId = 2) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cleanId = String(orderId || '').trim();
  const numId = parseInt(cleanId, 10);
  const preferCf = sId === 2 && (Boolean(isCustomForge) || cleanId.startsWith('CF-'));

  if (preferCf) {
    const [cfRows] = await pool.execute(
      'SELECT * FROM custom_forge_orders WHERE (id = ? OR order_number = ?) AND store_id = 2 LIMIT 1',
      [!isNaN(numId) ? numId : 0, cleanId]
    );
    if (cfRows && cfRows[0]) return { ord: cfRows[0], table: 'custom_forge_orders', isCustomForge: true, storeId: 2 };
  }

  const [rows] = await pool.execute(
    'SELECT * FROM orders WHERE (id = ? OR order_number = ?) AND store_id = ? LIMIT 1',
    [!isNaN(numId) ? numId : 0, cleanId, sId]
  );
  if (rows && rows[0]) return { ord: rows[0], table: 'orders', isCustomForge: false, storeId: sId };

  if (sId === 2 && !preferCf) {
    const [cfRows] = await pool.execute(
      'SELECT * FROM custom_forge_orders WHERE (id = ? OR order_number = ?) AND store_id = 2 LIMIT 1',
      [!isNaN(numId) ? numId : 0, cleanId]
    );
    if (cfRows && cfRows[0]) return { ord: cfRows[0], table: 'custom_forge_orders', isCustomForge: true, storeId: 2 };
  }
  return null;
};

/**
 * Admin: Assign Shiprocket AWB idempotently for Store 1 or Store 2 order and persist AWB + courier.
 */
const assignShiprocketAwbForOrder = async ({ orderId, isCustomForge = false, courierId = null, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
  if (!loaded) throw Object.assign(new Error(`Store ${sId} order not found.`), { statusCode: 404 });
  const { ord, table, isCustomForge: isCf } = loaded;

  const readiness = validateOrderForShiprocketDispatch(ord, isCf);
  if (!readiness.eligible) {
    throw Object.assign(new Error(readiness.reason), { statusCode: 400, code: readiness.code });
  }

  if (ord.awb_code) {
    return {
      assigned: true,
      already_assigned: true,
      awb_code: ord.awb_code,
      courier_name: ord.courier_name || ord.courier || null,
      shiprocket_shipment_id: ord.shiprocket_shipment_id || null
    };
  }
  if (!ord.shiprocket_shipment_id) {
    throw Object.assign(new Error('Shiprocket shipment ID is missing. Dispatch order to Shiprocket first.'), { statusCode: 400 });
  }

  // Guard against blind retry when previous AWB assignment timed out / was ambiguous
  if (String(ord.shiprocket_status || '').toUpperCase() === 'AWB_UNCERTAIN') {
    const rec = await reconcileRemoteShiprocketOrder({ ord, table, isCustomForge: isCf });
    if (rec.found && rec.awb_code) {
      return {
        assigned: true,
        reconciled: true,
        awb_code: rec.awb_code,
        courier_name: rec.courier_name || null,
        shiprocket_shipment_id: rec.shiprocket_shipment_id || ord.shiprocket_shipment_id
      };
    }
    if (!rec.found || rec.ambiguous || !rec.reconciled) {
      throw Object.assign(
        new Error('Previous AWB assignment had an ambiguous response; reconcile remotely before retrying.'),
        { statusCode: 409, code: 'AWB_UNCERTAIN_REQUIRES_RECONCILE' }
      );
    }
    ord.shiprocket_shipment_id = rec.shiprocket_shipment_id || ord.shiprocket_shipment_id;
  }

  const res = await shiprocketService.assignAwb({ shipmentId: ord.shiprocket_shipment_id, courierId, storeId: sId });
  if (!res.assigned) {
    if (res.ambiguous) {
      const opsCols = await tableHasColumns(table, ['shiprocket_status']);
      if (opsCols.shiprocket_status) {
        await pool.execute(
          `UPDATE ${table} SET shiprocket_status = 'AWB_UNCERTAIN' WHERE id = ? AND store_id = ?`,
          [ord.id, sId]
        ).catch(() => {});
      }
      return { assigned: false, uncertain: true, code: 'AWB_UNCERTAIN', error: res.error || 'Ambiguous assignAwb response; reconcile before retrying.' };
    }
    return { assigned: false, error: res.error || res.data?.message || 'Failed to assign Shiprocket AWB.', data: res.data || null };
  }

  const respData = res.data?.response?.data || {};
  const awbCode = respData.awb_code || res.data?.awb_code || null;
  const courierName = respData.courier_name || res.data?.courier_name || null;

  const opsCols = await tableHasColumns(table, [
    'awb_code',
    'tracking_no',
    'tracking_number',
    'courier_name',
    'courier',
    'shiprocket_status'
  ]);
  const awbUpdates = [];
  const awbParams = [];
  if (opsCols.awb_code) {
    awbUpdates.push('awb_code = COALESCE(?, awb_code)');
    awbParams.push(awbCode);
  }
  if (opsCols.tracking_no) {
    awbUpdates.push('tracking_no = COALESCE(?, tracking_no)');
    awbParams.push(awbCode);
  }
  if (opsCols.tracking_number) {
    awbUpdates.push('tracking_number = COALESCE(?, tracking_number)');
    awbParams.push(awbCode);
  }
  if (opsCols.courier_name) {
    awbUpdates.push('courier_name = COALESCE(?, courier_name)');
    awbParams.push(courierName);
  }
  if (opsCols.courier) {
    awbUpdates.push('courier = COALESCE(?, courier)');
    awbParams.push(courierName);
  }
  if (opsCols.shiprocket_status) {
    awbUpdates.push("shiprocket_status = 'AWB_ASSIGNED'");
  }
  if (awbUpdates.length > 0) {
    await pool.execute(
      `UPDATE ${table} SET ${awbUpdates.join(', ')} WHERE id = ? AND store_id = ?`,
      [...awbParams, ord.id, sId]
    ).catch(() => {});
  }

  if (awbCode && sId === STORE_2_ID) {
    dispatchStore2TrackingLifecycleAfterAwb({
      orderId: ord.id,
      isCustomForge: isCf,
      courierName,
      awbCode
    }).catch(() => {});
  }

  return {
    assigned: true,
    order_id: ord.id,
    order_number: ord.order_number,
    is_custom_forge: isCf,
    shiprocket_shipment_id: ord.shiprocket_shipment_id,
    awb_code: awbCode,
    courier_name: courierName,
    data: res.data
  };
};

/**
 * Admin: Schedule Shiprocket courier pickup explicitly (never assumes shipment creation booked pickup).
 */
const scheduleShiprocketPickupForOrder = async ({ orderId, isCustomForge = false, pickupDate = null, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
  if (!loaded) throw Object.assign(new Error(`Store ${sId} order not found.`), { statusCode: 404 });
  const { ord, table, isCustomForge: isCf } = loaded;

  const readiness = validateOrderForShiprocketDispatch(ord, isCf);
  if (!readiness.eligible) {
    throw Object.assign(new Error(readiness.reason), { statusCode: 400, code: readiness.code });
  }

  if (!ord.shiprocket_shipment_id) {
    throw Object.assign(new Error('Shiprocket shipment ID is required before scheduling pickup.'), { statusCode: 400 });
  }
  if (!ord.awb_code) {
    throw Object.assign(new Error('Assign an AWB before scheduling courier pickup.'), { statusCode: 400 });
  }
  if (String(ord.pickup_status || '').toLowerCase() === 'scheduled' && ord.pickup_token_number) {
    return {
      scheduled: true,
      already_scheduled: true,
      pickup_status: ord.pickup_status,
      pickup_scheduled_date: ord.pickup_scheduled_date || null,
      pickup_token_number: ord.pickup_token_number,
      order_id: ord.id,
      order_number: ord.order_number,
      is_custom_forge: isCf,
      shiprocket_shipment_id: ord.shiprocket_shipment_id
    };
  }
  if (String(ord.pickup_status || '').toLowerCase() === 'uncertain') {
    throw Object.assign(
      new Error('Previous pickup request had an ambiguous response; reconcile remotely before retrying.'),
      { statusCode: 409, code: 'PICKUP_UNCERTAIN_REQUIRES_RECONCILE' }
    );
  }

  const res = await shiprocketService.requestPickup({ shipmentId: ord.shiprocket_shipment_id, pickupDate, storeId: sId });
  const opsCols = await tableHasColumns(table, ['pickup_status', 'pickup_scheduled_date', 'pickup_token_number', 'shiprocket_status']);
  const nextPickupStatus = res.ambiguous ? 'uncertain' : res.pickup_status;
  if (opsCols.pickup_status) {
    await pool.execute(
      `UPDATE ${table}
       SET pickup_status = ?,
           pickup_scheduled_date = COALESCE(?, pickup_scheduled_date),
           pickup_token_number = COALESCE(?, pickup_token_number)
           ${res.scheduled && opsCols.shiprocket_status ? ", shiprocket_status = 'PICKUP_SCHEDULED'" : ''}
       WHERE id = ? AND store_id = ?`,
      [nextPickupStatus, res.pickup_scheduled_date, res.pickup_token_number, ord.id, sId]
    ).catch(() => {});
  }

  return {
    ...res,
    order_id: ord.id,
    order_number: ord.order_number,
    is_custom_forge: isCf,
    shiprocket_shipment_id: ord.shiprocket_shipment_id
  };
};

/**
 * Admin: Generate Shiprocket shipping label URL for Store 1 or Store 2 order.
 */
const generateShiprocketLabelForOrder = async ({ orderId, isCustomForge = false, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
  if (!loaded) throw Object.assign(new Error(`Store ${sId} order not found.`), { statusCode: 404 });
  const { ord, table, isCustomForge: isCf } = loaded;

  if (!ord.shiprocket_shipment_id) {
    throw Object.assign(new Error('Shiprocket shipment ID is required before generating a label.'), { statusCode: 400 });
  }

  const res = await shiprocketService.generateLabel({ shipmentIds: [ord.shiprocket_shipment_id], storeId: sId });
  if (res.generated && res.label_url) {
    const opsCols = await tableHasColumns(table, ['label_url']);
    if (opsCols.label_url) {
      await pool.execute(`UPDATE ${table} SET label_url = ? WHERE id = ? AND store_id = ?`, [res.label_url, ord.id, sId]).catch(() => {});
    }
  }
  return { ...res, order_id: ord.id, order_number: ord.order_number, is_custom_forge: isCf };
};

/**
 * Admin: Generate Shiprocket dispatch manifest URL for Store 1 or Store 2 order.
 */
const generateShiprocketManifestForOrder = async ({ orderId, isCustomForge = false, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
  if (!loaded) throw Object.assign(new Error(`Store ${sId} order not found.`), { statusCode: 404 });
  const { ord, table, isCustomForge: isCf } = loaded;

  if (!ord.shiprocket_shipment_id) {
    throw Object.assign(new Error('Shiprocket shipment ID is required before generating a manifest.'), { statusCode: 400 });
  }

  const res = await shiprocketService.generateManifest({ shipmentIds: [ord.shiprocket_shipment_id], storeId: sId });
  if (res.generated && res.manifest_url) {
    const opsCols = await tableHasColumns(table, ['manifest_url']);
    if (opsCols.manifest_url) {
      await pool.execute(`UPDATE ${table} SET manifest_url = ? WHERE id = ? AND store_id = ?`, [res.manifest_url, ord.id, sId]).catch(() => {});
    }
  }
  return { ...res, order_id: ord.id, order_number: ord.order_number, is_custom_forge: isCf };
};

/**
 * Admin: Cancel Store 1 or Store 2 Shiprocket order/shipment and persist status cleanly.
 */
const cancelShiprocketForOrder = async ({ orderId, isCustomForge = false, shiprocketOrderId = null, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  let targetSrId = parseInt(shiprocketOrderId, 10) || 0;
  let loaded = null;
  if (orderId) {
    loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
    if (loaded && !targetSrId) {
      targetSrId = parseInt(loaded.ord.shiprocket_order_id, 10) || 0;
    }
  }
  if (!targetSrId) {
    throw Object.assign(new Error('No Shiprocket order ID found to cancel.'), { statusCode: 400 });
  }

  const res = await shiprocketService.cancelShiprocketOrder([targetSrId], sId);
  if (res.cancelled && loaded) {
    const opsCols = await tableHasColumns(loaded.table, ['shiprocket_status', 'pickup_status']);
    if (opsCols.shiprocket_status) {
      await pool.execute(
        `UPDATE ${loaded.table} SET shiprocket_status = 'CANCELLED'${opsCols.pickup_status ? ", pickup_status = 'cancelled'" : ''} WHERE id = ? AND store_id = ?`,
        [loaded.ord.id, sId]
      ).catch(() => {});
    }
  }
  return {
    ...res,
    shiprocket_order_id: targetSrId,
    order_number: loaded?.ord?.order_number || null
  };
};

/**
 * Reconcile live Shiprocket AWB tracking API state onto Store 1 or Store 2 DB order + timeline.
 */
const reconcileShiprocketTrackingForOrder = async ({ orderId, isCustomForge = false, storeId = 2 } = {}) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const loaded = await loadStore2OrderForShiprocketOp(orderId, isCustomForge, sId);
  if (!loaded) throw Object.assign(new Error(`Store ${sId} order not found.`), { statusCode: 404 });
  const { ord, table, isCustomForge: isCf } = loaded;

  const awb = ord.awb_code || ord.tracking_no || null;
  if (!awb) {
    return {
      reconciled: false,
      tracked: false,
      reason: 'No AWB assigned yet',
      order_id: ord.id,
      order_number: ord.order_number,
      shiprocket_status: ord.shiprocket_status || null
    };
  }

  const srRes = await shiprocketService.trackByAwb(awb, sId);
  if (!srRes.tracked || !srRes.data) {
    return {
      reconciled: false,
      tracked: false,
      awb_code: awb,
      error: srRes.error || 'Shiprocket tracking unavailable',
      shiprocket_status: ord.shiprocket_status || null
    };
  }

  const td = srRes.data?.tracking_data || srRes.data || {};
  const track = Array.isArray(td.shipment_track) ? td.shipment_track[0] : (td.shipment_track || {});
  const acts = Array.isArray(td.shipment_track_activities) ? td.shipment_track_activities : [];
  const rawStatus = track?.current_status || ord.shiprocket_status || '';
  const norm = shiprocketService.normalizeShiprocketTrackingStatus(rawStatus);

  const opsCols = await tableHasColumns(table, ['shiprocket_status', 'courier_name', 'pickup_scheduled_date']);
  const nextStatus = isCf ? norm.cfStatus : norm.fulfillmentStatus;
  const statusCol = isCf ? 'production_status' : 'fulfillment_status';

  await pool.execute(
    `UPDATE ${table}
     SET ${opsCols.shiprocket_status ? 'shiprocket_status = COALESCE(?, shiprocket_status),' : ''}
         courier_name = COALESCE(?, courier_name),
         courier = COALESCE(?, courier)
         ${nextStatus ? `, ${statusCol} = ?` : ''}
     WHERE id = ? AND store_id = ?`,
    [
      ...(opsCols.shiprocket_status ? [norm.shippingState ? norm.shippingState.toUpperCase() : rawStatus || null] : []),
      track?.courier_name || null,
      track?.courier_name || null,
      ...(nextStatus ? [nextStatus] : []),
      ord.id,
      sId
    ]
  ).catch(() => {});

  return {
    reconciled: true,
    tracked: true,
    order_id: ord.id,
    order_number: ord.order_number,
    is_custom_forge: isCf,
    awb_code: awb,
    courier_name: track?.courier_name || ord.courier_name || ord.courier || null,
    current_status: rawStatus || (isCf ? ord.production_status : ord.fulfillment_status),
    shipping_state: norm.shippingState,
    fulfillment_status: nextStatus || (isCf ? ord.production_status : ord.fulfillment_status),
    pickup_date: track?.pickup_date || ord.pickup_scheduled_date || ord.ship_date || null,
    delivered_date: track?.delivered_date || null,
    track_url: td.track_url || `https://shiprocket.co/tracking/${encodeURIComponent(String(awb).trim())}`,
    activities: acts
  };
};

/**
 * Shared atomic persistence for Store 2 retail or Custom Forge orders (Direct Guest/Auth + Magic Checkout).
 */
const persistStore2Order = async ({
  connection,
  snapshot,
  customer,
  buyerName,
  buyerEmail,
  buyerPhone,
  shippingAddress,
  couponCode = null,
  discountPaise = 0,
  shippingChargePaise = 0,
  codFeePaise = 0,
  actualShippingCostPaise = 0,
  actualCodCostPaise = 0,
  shippingSubsidyPaise = null,
  paymentMethod = 'ONLINE',
  paymentStatus = 'pending',
  gatewayOrderId = null,
  gatewayPaymentId = null,
  gatewaySignature = null,
  checkoutSessionToken = null,
  customerNotes = null,
  rawEventReference = null,
  consent = null
}) => {
  const isCod = String(paymentMethod).toUpperCase() === 'COD';
  const isPaid = String(paymentStatus).toLowerCase() === 'paid';
  const cleanCodFee = isCod ? Math.max(0, parseInt(codFeePaise, 10) || 0) : 0;
  const cleanActualShipping = Math.max(0, parseInt(actualShippingCostPaise, 10) || 0);
  const cleanActualCod = isCod ? Math.max(0, parseInt(actualCodCostPaise, 10) || 0) : 0;
  const cleanSubsidy = shippingSubsidyPaise !== null && shippingSubsidyPaise !== undefined
    ? Math.max(0, parseInt(shippingSubsidyPaise, 10) || 0)
    : computeShippingSubsidy({
        actualShippingCostPaise: cleanActualShipping,
        actualCodCostPaise: cleanActualCod,
        customerShippingChargePaise: shippingChargePaise,
        customerCodFeePaise: cleanCodFee,
        isCod
      });
  const netMerchandisePaise = Math.max(0, snapshot.subtotal_paise - discountPaise);
  const totalPricePaise = netMerchandisePaise + shippingChargePaise + cleanCodFee;

  // Tax profile (inclusive composite calculation preserving existing Store 2 taxCore rules)
  let taxProfile = {
    gst_enabled: false,
    default_gst_rate: 0,
    seller_state_code: null,
    legal_supplier_name: null,
    trade_name: 'THE MARSHANS',
    gstin: null,
    seller_address: null,
    seller_state: null
  };
  let orderTax = {
    totals: { tax: 0, cgst: 0, sgst: 0, igst: 0, taxable_value: totalPricePaise, total_value: totalPricePaise },
    lines: snapshot.items.map((it) => ({ taxable: it.total_price_paise, tax: 0, cgst: 0, sgst: 0, igst: 0, rate: 0, hsn: null })),
    shipping: { taxable: shippingChargePaise, rate: 0, tax: 0, cgst: 0, sgst: 0, igst: 0 },
    place_of_supply_code: null,
    supply_type: null,
    pricing_mode: 'inclusive'
  };

  try {
    taxProfile = await taxProfileService.getTaxProfile(STORE_2_ID, { db: connection });
    if (taxProfile && taxProfile.gst_enabled && taxProfile.default_gst_rate > 0) {
      orderTax = taxCore.computeOrderTax({
        lines: snapshot.items.map((it, idx) => ({
          key: idx,
          gross: it.total_price_paise,
          rate: it.gst_rate !== null && it.gst_rate !== undefined ? it.gst_rate : taxProfile.default_gst_rate,
          hsn: it.hsn_code || null
        })),
        discount: discountPaise,
        shipping: shippingChargePaise + cleanCodFee,
        gstEnabled: taxProfile.gst_enabled,
        defaultRate: taxProfile.default_gst_rate,
        sellerState: taxProfile.seller_state_code,
        customerState: String(shippingAddress.state || '').trim()
      });
    }
  } catch (taxErr) {
    console.warn('[Store2 Order] Tax calculation fallback:', taxErr.message);
  }

  const shippingSnapshot = {
    name: String(shippingAddress.name || buyerName).trim(),
    phone: String(shippingAddress.phone || buyerPhone).trim(),
    email: String(shippingAddress.email || buyerEmail || '').trim().toLowerCase(),
    address: String(shippingAddress.address_line1 || shippingAddress.address || '').trim(),
    address_line1: String(shippingAddress.address_line1 || shippingAddress.address || '').trim(),
    address_line2: String(shippingAddress.address_line2 || '').trim(),
    city: String(shippingAddress.city || '').trim(),
    state: String(shippingAddress.state || '').trim(),
    pincode: String(shippingAddress.pincode || '').trim(),
    country: String(shippingAddress.country || 'India').trim()
  };

  // Validate coupon row id if provided so coupon_usage stays accurate
  let couponId = null;
  if (couponCode) {
    const [cRows] = await connection.execute('SELECT id FROM coupons WHERE UPPER(code) = UPPER(?) AND store_id = 2 LIMIT 1', [couponCode]);
    if (cRows && cRows.length > 0) couponId = cRows[0].id;
  }

  if (snapshot.order_kind === 'custom_forge') {
    const orderNumber = await customForgeService.generateUniqueOrderNumber(connection);
    const cfCols = await tableHasColumns('custom_forge_orders', [
      'cod_fee', 'actual_shipping_cost', 'actual_cod_cost', 'shipping_subsidy',
      'checkout_session_id', 'coupon_code', 'discount_total',
      'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
      'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
    ], connection);

    const cols = [
      'store_id', 'order_number', 'customer_id', 'customer_email', 'customer_name', 'customer_phone',
      'shipping_address', 'shipping_charge', 'subtotal', 'tax_amount', 'cgst_amount', 'sgst_amount', 'igst_amount',
      'total_price', 'payment_method', 'payment_status', 'production_status', 'gateway_order_id', 'customer_notes'
    ];
    const placeholders = ['2', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', "'order_placed'", '?', '?'];
    const params = [
      orderNumber,
      customer.customer_id,
      buyerEmail || customer.email || 'guest@themarshans.local',
      buyerName,
      buyerPhone,
      JSON.stringify(shippingSnapshot),
      shippingChargePaise,
      snapshot.subtotal_paise,
      orderTax.totals.tax || 0,
      orderTax.totals.cgst || 0,
      orderTax.totals.sgst || 0,
      orderTax.totals.igst || 0,
      totalPricePaise,
      isCod ? 'COD' : 'ONLINE',
      isPaid ? 'paid' : 'pending',
      gatewayOrderId,
      customerNotes ? String(customerNotes).trim() : null
    ];

    if (cfCols.cod_fee) {
      cols.push('cod_fee');
      placeholders.push('?');
      params.push(cleanCodFee);
    }
    if (cfCols.actual_shipping_cost) {
      cols.push('actual_shipping_cost');
      placeholders.push('?');
      params.push(cleanActualShipping);
    }
    if (cfCols.actual_cod_cost) {
      cols.push('actual_cod_cost');
      placeholders.push('?');
      params.push(cleanActualCod);
    }
    if (cfCols.shipping_subsidy) {
      cols.push('shipping_subsidy');
      placeholders.push('?');
      params.push(cleanSubsidy);
    }
    if (cfCols.checkout_session_id && checkoutSessionToken) {
      cols.push('checkout_session_id');
      placeholders.push('?');
      params.push(checkoutSessionToken);
    }
    if (cfCols.coupon_code) {
      cols.push('coupon_code');
      placeholders.push('?');
      params.push(couponCode || null);
    }
    if (cfCols.discount_total) {
      cols.push('discount_total');
      placeholders.push('?');
      params.push(discountPaise);
    }
    if (cfCols.whatsapp_opt_in && consent && consent.present) {
      cols.push(
        'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
        'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
      );
      placeholders.push('?', '?', '?', '?', '?', '?');
      params.push(
        consent.order_updates_granted ? 1 : 0,
        consent.feedback_granted ? 1 : 0,
        consent.bound_phone || null,
        consent.consent_at || null,
        consent.consent_source || null,
        consent.wording_version || null
      );
    }

    const [insRes] = await connection.execute(
      `INSERT INTO custom_forge_orders (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
      params
    );
    const orderId = insRes.insertId;

    if (consent && consent.present) {
      await whatsappConsentService.persistOrderConsentEvents({
        connection,
        storeId: STORE_2_ID,
        customerId: customer.customer_id,
        orderId,
        isCustomForge: true,
        magicSessionToken: checkoutSessionToken || null,
        consent
      });
    }

    for (const item of snapshot.items) {
      const [itemRes] = await connection.execute(
        `INSERT INTO custom_forge_order_items (
          order_id, product_id, variant_id, product_name_snapshot, variant_sku_snapshot,
          size_label_snapshot, height_mm_snapshot, unit_price, quantity, total_price
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          item.product_id,
          item.variant_id,
          item.product_name,
          item.variant_sku,
          item.size_label,
          item.height_mm || 0,
          item.unit_price_paise,
          item.quantity,
          item.total_price_paise
        ]
      );
      const orderItemId = itemRes.insertId;
      const customCols = await tableHasColumns('custom_forge_order_customizations', ['second_customer_name'], connection);
      if (customCols.second_customer_name) {
        await connection.execute(
          `INSERT INTO custom_forge_order_customizations (
            order_item_id, custom_mode_enabled, customer_name, customer_designation,
            second_customer_name, second_customer_designation, nameplate_material, verification_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            orderItemId,
            item.customization.custom_mode_enabled ? 1 : 0,
            item.customization.customer_name || null,
            item.customization.customer_designation || null,
            item.customization.second_customer_name || null,
            item.customization.second_customer_designation || null,
            item.customization.nameplate_material || 'Vinyl'
          ]
        );
      } else {
        await connection.execute(
          `INSERT INTO custom_forge_order_customizations (
            order_item_id, custom_mode_enabled, customer_name, customer_designation, nameplate_material, verification_status
          ) VALUES (?, ?, ?, ?, ?, 'pending')`,
          [
            orderItemId,
            item.customization.custom_mode_enabled ? 1 : 0,
            item.customization.customer_name || null,
            item.customization.customer_designation || null,
            item.customization.nameplate_material || 'Vinyl'
          ]
        );
      }
    }

    if (isPaid && gatewayPaymentId) {
      await connection.execute(
        `INSERT INTO custom_forge_payments (
          order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
          amount, currency, status, method, created_at
        ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'captured', 'magic_checkout', NOW())`,
        [orderId, gatewayOrderId, gatewayPaymentId, gatewaySignature || '', totalPricePaise]
      ).catch(() => {});
    }

    await connection.execute(
      `INSERT INTO custom_forge_order_status_history (
        order_id, previous_status, new_status, changed_by, note
      ) VALUES (?, NULL, 'order_placed', 'Customer', ?)`,
      [orderId, isCod ? 'Custom Forge COD order placed via checkout' : 'Custom Forge order placed via checkout']
    );

    if (couponId) {
      const cuStatus = (isPaid || isCod) ? 'consumed' : 'reserved';
      await connection.execute(
        'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount, status, reserved_at) VALUES (?, ?, ?, ?, ?, NOW())',
        [couponId, orderId, customer.customer_id, discountPaise, cuStatus]
      ).catch(() => {});
      if (cuStatus === 'consumed') {
        await connection.execute('UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?', [couponId]).catch(() => {});
      }
    }

    return {
      id: orderId,
      order_id: orderId,
      order_number: orderNumber,
      is_custom_forge: true,
      subtotal_paise: snapshot.subtotal_paise,
      discount_paise: discountPaise,
      shipping_charge_paise: shippingChargePaise,
      cod_fee_paise: cleanCodFee,
      actual_shipping_cost_paise: cleanActualShipping,
      actual_cod_cost_paise: cleanActualCod,
      shipping_subsidy_paise: cleanSubsidy,
      total_price_paise: totalPricePaise,
      payment_method: isCod ? 'COD' : 'ONLINE',
      payment_status: isPaid ? 'paid' : 'pending'
    };
  }

  // Retail Store 2 order
  const orderNumber = `MRSH-${Date.now().toString().slice(-6)}${Math.floor(1000 + Math.random() * 9000)}`;
  const ordCols = await tableHasColumns('orders', [
    'store_id', 'customer_phone', 'shipping_method', 'tax_amount', 'cod_fee',
    'actual_shipping_cost', 'actual_cod_cost', 'shipping_subsidy', 'checkout_session_id', 'supplier_legal_name',
    'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
    'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
  ], connection);

  const cols = ['order_number', 'customer_id', 'customer_email', 'customer_name'];
  const placeholders = ['?', '?', '?', '?'];
  const params = [orderNumber, customer.customer_id, buyerEmail || customer.email || 'guest@themarshans.local', buyerName];

  if (ordCols.store_id) { cols.push('store_id'); placeholders.push('2'); }
  if (ordCols.customer_phone) { cols.push('customer_phone'); placeholders.push('?'); params.push(buyerPhone); }

  cols.push('shipping_address'); placeholders.push('?'); params.push(JSON.stringify(shippingSnapshot));
  if (ordCols.shipping_method) { cols.push('shipping_method'); placeholders.push("'standard'"); }

  let initialFulfillment = isPaid || isCod ? 'PROCESSING' : 'NEW';
  try {
    const [fsCol] = await connection.execute(
      "SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'fulfillment_status' LIMIT 1"
    );
    const colType = String(fsCol?.[0]?.COLUMN_TYPE || '');
    if (colType && !colType.includes("'NEW'")) {
      initialFulfillment = isPaid || isCod ? 'processing' : 'pending_payment';
    }
  } catch (_) {}
  cols.push('payment_method', 'payment_status', 'fulfillment_status', 'subtotal', 'discount_total', 'shipping_charge');
  placeholders.push('?', '?', '?', '?', '?', '?');
  params.push(
    isCod ? 'COD' : (isPaid ? 'RAZORPAY' : 'ONLINE'),
    isPaid ? 'paid' : 'pending',
    initialFulfillment,
    snapshot.subtotal_paise,
    discountPaise,
    shippingChargePaise
  );

  if (ordCols.cod_fee) {
    cols.push('cod_fee');
    placeholders.push('?');
    params.push(cleanCodFee);
  }
  if (ordCols.actual_shipping_cost) {
    cols.push('actual_shipping_cost');
    placeholders.push('?');
    params.push(cleanActualShipping);
  }
  if (ordCols.actual_cod_cost) {
    cols.push('actual_cod_cost');
    placeholders.push('?');
    params.push(cleanActualCod);
  }
  if (ordCols.shipping_subsidy) {
    cols.push('shipping_subsidy');
    placeholders.push('?');
    params.push(cleanSubsidy);
  }
  if (ordCols.tax_amount) {
    cols.push('tax_amount', 'cgst_amount', 'sgst_amount', 'igst_amount');
    placeholders.push('?', '?', '?', '?');
    params.push(orderTax.totals.tax || 0, orderTax.totals.cgst || 0, orderTax.totals.sgst || 0, orderTax.totals.igst || 0);
  }
  if (ordCols.supplier_legal_name) {
    const posName = taxCore.stateNameFromCode(orderTax.place_of_supply_code) || shippingSnapshot.state;
    cols.push(
      'supplier_legal_name', 'supplier_trade_name', 'supplier_gstin', 'supplier_address', 'supplier_state', 'supplier_state_code',
      'place_of_supply', 'place_of_supply_code', 'tax_supply_type', 'tax_pricing_mode', 'recipient_gstin',
      'shipping_taxable_value', 'shipping_tax_rate', 'shipping_tax_amount', 'shipping_cgst_amount', 'shipping_sgst_amount', 'shipping_igst_amount'
    );
    placeholders.push('?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?');
    params.push(
      taxProfile.legal_supplier_name, taxProfile.trade_name, taxProfile.gstin, taxProfile.seller_address,
      taxProfile.seller_state, taxProfile.seller_state_code,
      posName, orderTax.place_of_supply_code || null, orderTax.supply_type, orderTax.pricing_mode, null,
      orderTax.shipping.taxable, orderTax.shipping.rate, orderTax.shipping.tax, orderTax.shipping.cgst, orderTax.shipping.sgst, orderTax.shipping.igst
    );
  }

  cols.push('total_price', 'coupon_code', 'gateway_order_id');
  placeholders.push('?', '?', '?');
  params.push(totalPricePaise, couponCode || null, gatewayOrderId);

  if (ordCols.checkout_session_id && checkoutSessionToken) {
    cols.push('checkout_session_id');
    placeholders.push('?');
    params.push(checkoutSessionToken);
  }
  if (ordCols.whatsapp_opt_in && consent && consent.present) {
    cols.push(
      'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
      'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
    );
    placeholders.push('?', '?', '?', '?', '?', '?');
    params.push(
      consent.order_updates_granted ? 1 : 0,
      consent.feedback_granted ? 1 : 0,
      consent.bound_phone || null,
      consent.consent_at || null,
      consent.consent_source || null,
      consent.wording_version || null
    );
  }

  const [orderRes] = await connection.execute(
    `INSERT INTO orders (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
    params
  );
  const orderId = orderRes.insertId;

  if (consent && consent.present) {
    await whatsappConsentService.persistOrderConsentEvents({
      connection,
      storeId: STORE_2_ID,
      customerId: customer.customer_id,
      orderId,
      isCustomForge: false,
      magicSessionToken: checkoutSessionToken || null,
      consent
    });
  }

  const oiCols = await tableHasColumns('order_items', ['marshans_product_id', 'tax_amount'], connection);
  for (let i = 0; i < snapshot.items.length; i++) {
    const it = snapshot.items[i];
    const lt = orderTax.lines[i] || { taxable: it.total_price_paise, tax: 0, cgst: 0, sgst: 0, igst: 0, rate: 0, hsn: null };

    const itemCols = ['order_id', 'product_id'];
    const itemVals = ['?', 'NULL'];
    const itemParams = [orderId];

    if (oiCols.marshans_product_id) {
      itemCols.push('marshans_product_id');
      itemVals.push('?');
      itemParams.push(it.marshans_product_id);
    }
    itemCols.push('product_name', 'sku', 'unit_price', 'quantity', 'total_price');
    itemVals.push('?', '?', '?', '?', '?');
    itemParams.push(it.product_name, it.sku, it.unit_price_paise, it.quantity, it.total_price_paise);

    if (oiCols.tax_amount) {
      itemCols.push('hsn_code', 'tax_rate', 'taxable_value', 'tax_amount', 'cgst_amount', 'sgst_amount', 'igst_amount');
      itemVals.push('?', '?', '?', '?', '?', '?', '?');
      itemParams.push(lt.hsn || it.hsn_code || null, lt.rate || 0, lt.taxable || it.total_price_paise, lt.tax || 0, lt.cgst || 0, lt.sgst || 0, lt.igst || 0);
    }

    await connection.execute(`INSERT INTO order_items (${itemCols.join(', ')}) VALUES (${itemVals.join(', ')})`, itemParams);
  }

  if (isPaid && gatewayPaymentId) {
    await connection.execute(
      `INSERT INTO payments (
        order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
        amount, currency, status, method, raw_event_reference, created_at
      ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'captured', 'magic_checkout', ?, NOW())
      ON DUPLICATE KEY UPDATE status = 'captured', updated_at = NOW()`,
      [orderId, gatewayOrderId, gatewayPaymentId, gatewaySignature || '', totalPricePaise, rawEventReference]
    ).catch(() => {});
  }

  if (couponId) {
    const cuStatus = (isPaid || isCod) ? 'consumed' : 'reserved';
    await connection.execute(
      'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount, status, reserved_at) VALUES (?, ?, ?, ?, ?, NOW())',
      [couponId, orderId, customer.customer_id, discountPaise, cuStatus]
    ).catch(() => {});
    if (cuStatus === 'consumed') {
      await connection.execute('UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?', [couponId]).catch(() => {});
    }
  }

  return {
    id: orderId,
    order_id: orderId,
    order_number: orderNumber,
    is_custom_forge: false,
    subtotal_paise: snapshot.subtotal_paise,
    discount_paise: discountPaise,
    shipping_charge_paise: shippingChargePaise,
    cod_fee_paise: cleanCodFee,
    actual_shipping_cost_paise: cleanActualShipping,
    actual_cod_cost_paise: cleanActualCod,
    shipping_subsidy_paise: cleanSubsidy,
    total_price_paise: totalPricePaise,
    payment_method: isCod ? 'COD' : 'ONLINE',
    payment_status: isPaid ? 'paid' : 'pending'
  };
};

/**
 * Loads full normalized Store 2 order (with items, customer_phone, parsed shipping_address)
 * and dispatches WhatsApp confirmation non-blocking while surfacing failures in logs.
 */
const dispatchStore2WhatsAppConfirmation = async ({ orderId, isCustomForge, fallbackOrder = null, paymentUpdated = false }) => {
  try {
    const whatsappNotificationService = require('./whatsappNotificationService');
    let fullOrder = null;
    if (isCustomForge) {
      fullOrder = await customForgeService.getCustomForgeOrderByIdInternal(orderId).catch(() => null);
    } else {
      const orderService = require('./orderService');
      fullOrder = await orderService.getOrderById(orderId, STORE_2_ID).catch(() => null);
    }
    const targetOrder = fullOrder || fallbackOrder;
    const res = await whatsappNotificationService.notifyOrderConfirmation({
      order: targetOrder,
      orderId,
      storeId: STORE_2_ID,
      isCustomForge: Boolean(isCustomForge),
      paymentUpdated
    });
    if (res && !res.success && res.status !== 'skipped') {
      console.error(`[WhatsApp Checkout Trigger Failed] Order ${targetOrder?.order_number || orderId}:`, res.error || res.status);
    }
    return res;
  } catch (err) {
    console.warn(`[WhatsApp Checkout Trigger Error] Order ${orderId}:`, err.message);
    return null;
  }
};

/**
 * Direct Store 2 Checkout Order Creation (Guest OR Logged-In, Prepaid OR COD, Retail OR Custom Forge).
 * Uses authoritative Shiprocket / Store 2 shipping + COD fees without double-charging.
 */
const createStore2DirectOrder = async ({ payload = {}, firebaseUser = null, guestSessionId = null } = {}) => {
  const {
    items,
    custom_forge_items,
    cart_id,
    shipping_address = {},
    address_id = null,
    coupon_code = null,
    payment_method = 'ONLINE',
    customer_notes = null,
    save_address = true
  } = payload;

  const cleanPaymentMethod = String(payment_method || 'ONLINE').trim().toUpperCase();
  const isCod = cleanPaymentMethod === 'COD';
  if (!['ONLINE', 'RAZORPAY', 'COD'].includes(cleanPaymentMethod)) {
    const err = new Error(`Unsupported payment method '${payment_method}'. Choose Razorpay Online or Cash on Delivery.`);
    err.statusCode = 400;
    throw err;
  }

  // Resolve saved DB address if authenticated customer passed an address_id
  let effectiveAddress = { ...(shipping_address || {}) };
  if (address_id && firebaseUser?.uid) {
    const saved = await addressService.getCustomerAddressById(address_id, firebaseUser.uid);
    if (!saved) {
      const err = new Error('Selected saved address was not found in your account.');
      err.statusCode = 404;
      throw err;
    }
    const overrideLine1 = effectiveAddress.address_line1 ?? effectiveAddress.addressLine1 ?? effectiveAddress.address;
    const overrideLine2 = effectiveAddress.address_line2 ?? effectiveAddress.addressLine2;
    effectiveAddress = {
      name: effectiveAddress.name || saved.full_name,
      phone: effectiveAddress.phone || saved.phone,
      email: effectiveAddress.email || firebaseUser.email,
      address: (overrideLine1 !== undefined && String(overrideLine1).trim()) ? String(overrideLine1).trim() : saved.address_line,
      address_line1: (overrideLine1 !== undefined && String(overrideLine1).trim()) ? String(overrideLine1).trim() : saved.address_line,
      address_line2: overrideLine2 !== undefined ? String(overrideLine2).trim() : (saved.address_line2 || ''),
      city: effectiveAddress.city || saved.city,
      state: effectiveAddress.state || saved.state,
      pincode: effectiveAddress.pincode || saved.pincode,
      country: effectiveAddress.country || saved.country || 'India'
    };
  }

  const recipientName = String(effectiveAddress.name || effectiveAddress.full_name || '').trim();
  const cleanPhoneCheck = normalizeIndianPhoneNumber(effectiveAddress.phone || '');
  const street1 = String(effectiveAddress.address_line1 || effectiveAddress.addressLine1 || effectiveAddress.address || '').trim();
  const street2 = String(effectiveAddress.address_line2 || effectiveAddress.addressLine2 || '').trim();
  const city = String(effectiveAddress.city || '').trim();
  const state = String(effectiveAddress.state || '').trim();
  const cleanPin = String(effectiveAddress.pincode || effectiveAddress.postalCode || '').trim();

  if (recipientName.length < 2) throw Object.assign(new Error('Recipient name is required.'), { statusCode: 400 });
  if (!cleanPhoneCheck.valid) throw Object.assign(new Error('Valid 10-digit mobile phone number is required.'), { statusCode: 400 });
  if (street1.length < 5) throw Object.assign(new Error('Complete street address is required.'), { statusCode: 400 });
  if (city.length < 2 || state.length < 2) throw Object.assign(new Error('City and state are required.'), { statusCode: 400 });
  if (!/^\d{6}$/.test(cleanPin)) throw Object.assign(new Error('Valid 6-digit Indian PIN code is required.'), { statusCode: 400 });

  const buyerEmail = String(firebaseUser?.email || payload.customer_email || effectiveAddress.email || '').trim().toLowerCase();
  if (!firebaseUser?.uid && (!buyerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail))) {
    throw Object.assign(new Error('Valid customer email is required for guest checkout confirmation.'), { statusCode: 400 });
  }

  const buyerName = String(payload.customer_name || firebaseUser?.name || firebaseUser?.displayName || recipientName).trim();
  const buyerPhoneCheck = normalizeIndianPhoneNumber(payload.customer_phone || firebaseUser?.phoneNumber || cleanPhoneCheck.phone);
  const buyerPhone = buyerPhoneCheck.valid ? buyerPhoneCheck.phone : cleanPhoneCheck.phone;

  const snapshot = await resolveStore2ItemsSnapshot({
    items,
    customForgeItems: custom_forge_items,
    cartId: cart_id,
    firebaseUser,
    guestSessionId
  });

  if (isCod && !snapshot.cod_eligible) {
    throw Object.assign(new Error('Cash on Delivery is not available for this order configuration or value.'), { statusCode: 400 });
  }

  // Server-authoritative Shiprocket quote BEFORE opening DB transaction
  const quote = await resolveStore2DeliveryQuote({
    deliveryPincode: cleanPin,
    region: state,
    subtotalPaise: snapshot.subtotal_paise,
    weightGrams: snapshot.total_weight_grams,
    dimensionsCm: snapshot.package_dimensions_cm,
    allowCod: isCod
  });

  if (!quote.available) {
    throw Object.assign(new Error(quote.message || 'Live Shiprocket shipping serviceability is currently unavailable.'), { statusCode: 503 });
  }
  if (!quote.serviceable) {
    throw Object.assign(new Error(`Delivery is not serviceable for PIN code ${cleanPin}.`), { statusCode: 400 });
  }
  if (isCod && !quote.cod_available) {
    throw Object.assign(new Error('Cash on Delivery is unavailable for this PIN code or order amount. Please pay online with Razorpay.'), { statusCode: 400 });
  }
  if (isCod && !quote.cod_available) {
    throw Object.assign(new Error(`Cash on Delivery is not available for PIN code ${cleanPin}. Please pay online with Razorpay.`), { statusCode: 400 });
  }

  const connection = await pool.getConnection();
  let created;
  try {
    await connection.beginTransaction();

    const customer = await resolveCheckoutCustomer(
      { firebaseUser, guestSessionId, buyerName, buyerEmail, buyerPhone },
      connection
    );

    let discountPaise = 0;
    let appliedCode = null;
    if (coupon_code && String(coupon_code).trim()) {
      const cleanCode = String(coupon_code).trim().toUpperCase();
      const couponCheck = await couponService.validateCoupon(cleanCode, snapshot.subtotal_paise, STORE_2_ID, customer.customer_id);
      if (!couponCheck.valid) {
        throw Object.assign(new Error(couponCheck.message || 'Invalid coupon code.'), { statusCode: 400 });
      }
      discountPaise = Math.min(
        snapshot.subtotal_paise,
        couponCheck.discount_paise !== undefined ? couponCheck.discount_paise : ((couponCheck.discount_amount || 0) * 100)
      );
      appliedCode = cleanCode;
    }

    const directConsent = whatsappConsentService.parseCheckoutConsent({
      payload,
      expectedSource: isCod ? 'store2_direct_cod' : 'store2_direct_prepaid',
      buyerPhone,
      recipientPhone: cleanPhoneCheck.phone
    });

    created = await persistStore2Order({
      connection,
      snapshot,
      customer,
      buyerName,
      buyerEmail,
      buyerPhone,
      shippingAddress: {
        name: recipientName,
        phone: cleanPhoneCheck.phone,
        email: buyerEmail,
        address_line1: street1,
        address_line2: street2,
        city,
        state,
        pincode: cleanPin,
        country: effectiveAddress.country || 'India'
      },
      couponCode: appliedCode,
      discountPaise,
      shippingChargePaise: quote.shipping_fee_paise,
      codFeePaise: isCod ? quote.cod_fee_paise : 0,
      actualShippingCostPaise: isCod
        ? (quote.actual_cod_shipping_cost_paise || quote.actual_shipping_cost_paise || 0)
        : (quote.actual_shipping_cost_paise || 0),
      actualCodCostPaise: isCod ? (quote.actual_cod_cost_paise || 0) : 0,
      shippingSubsidyPaise: isCod ? (quote.cod_subsidy_paise || 0) : (quote.prepaid_subsidy_paise || 0),
      paymentMethod: isCod ? 'COD' : 'ONLINE',
      paymentStatus: 'pending',
      customerNotes: customer_notes,
      consent: directConsent
    });

    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }

  // Persist/reuse address cleanly in DB for authenticated customers (zero duplicates)
  if (firebaseUser?.uid && save_address !== false) {
    await addressService.upsertAddressFromOrder(firebaseUser.uid, {
      full_name: recipientName,
      phone: cleanPhoneCheck.phone,
      address_line: street1,
      address_line2: street2,
      city,
      state,
      pincode: cleanPin,
      country: effectiveAddress.country || 'India'
    }).catch(() => {});
  }

  // If confirmed COD: sync Shiprocket + notify WhatsApp + clear active cart immediately
  let shiprocketSync = null;
  if (isCod) {
    shiprocketSync = await syncOrderToShiprocket({
      orderId: created.id,
      isCustomForge: created.is_custom_forge
    }).catch(() => null);

    dispatchStore2WhatsAppConfirmation({
      orderId: created.id,
      isCustomForge: created.is_custom_forge,
      fallbackOrder: {
        ...created,
        store_id: STORE_2_ID,
        customer_name: buyerName,
        customer_phone: buyerPhone,
        shipping_address: {
          name: recipientName,
          phone: cleanPhoneCheck.phone,
          email: buyerEmail,
          city,
          state,
          pincode: cleanPin
        },
        items: snapshot.items
      }
    }).catch((waErr) => {
      console.warn(`[WhatsApp Direct COD Error] Order ${created.order_number}:`, waErr.message);
    });

    try {
      const adminPushService = require('./adminPushService');
      adminPushService.notifyNewMarshansOrder({
        order: created,
        orderId: created.id,
        orderNumber: created.order_number,
        storeId: STORE_2_ID,
        isCustomForge: created.is_custom_forge,
        paymentMethod: 'COD',
        paymentStatus: created.payment_status || 'pending'
      }).catch((pErr) => console.warn(`[AdminPush Direct COD Error] Order ${created.order_number}:`, pErr.message));
    } catch (_) {}

    if (firebaseUser?.uid || guestSessionId) {
      const field = firebaseUser?.uid ? 'customer_uid = ?' : 'session_id = ?';
      const val = firebaseUser?.uid || guestSessionId;
      await pool.execute(
        `UPDATE carts SET status = 'converted', updated_at = NOW() WHERE ${field} AND store_id = 2 AND status = 'active'`,
        [val]
      ).catch(() => {});
    }
  }

  const guestOrderToken = !firebaseUser?.uid
    ? signGuestOrderToken({ orderId: created.id, orderNumber: created.order_number, isCustomForge: created.is_custom_forge })
    : null;

  return {
    ...created,
    guest_order_token: guestOrderToken,
    rate_source: quote.rate_source,
    courier_name: quote.courier_name || null,
    etd: quote.etd || null,
    shiprocket_synced: Boolean(shiprocketSync?.synced)
  };
};

/**
 * Create Razorpay Payment Order for an existing Store 2 direct order (supports both Firebase Auth & guest_order_token).
 */
const initiateStore2DirectPayment = async ({ orderId, firebaseUser = null, guestOrderToken = null }) => {
  const cleanId = String(orderId || '').trim();
  const numId = parseInt(cleanId, 10);

  let order = null;
  let isCustomForge = false;

  if (cleanId.startsWith('CF-')) {
    const [rows] = await pool.execute('SELECT * FROM custom_forge_orders WHERE order_number = ? AND store_id = 2 LIMIT 1', [cleanId]);
    if (rows && rows[0]) { order = rows[0]; isCustomForge = true; }
  } else if (!isNaN(numId) && numId > 0) {
    const [rows] = await pool.execute('SELECT * FROM orders WHERE id = ? AND store_id = 2 LIMIT 1', [numId]);
    if (rows && rows[0]) { order = rows[0]; isCustomForge = false; }
    else {
      const [cfRows] = await pool.execute('SELECT * FROM custom_forge_orders WHERE id = ? AND store_id = 2 LIMIT 1', [numId]);
      if (cfRows && cfRows[0]) { order = cfRows[0]; isCustomForge = true; }
    }
  }

  if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });

  // Authorization: Firebase owner OR valid HMAC guestOrderToken
  if (firebaseUser?.uid) {
    const [uRows] = await pool.execute('SELECT id FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUser.uid]);
    const userId = uRows?.[0]?.id;
    if (!userId || Number(order.customer_id) !== Number(userId)) {
      throw Object.assign(new Error('Access denied for this order.'), { statusCode: 403 });
    }
  } else {
    const verifiedToken = verifyGuestOrderToken(guestOrderToken);
    if (!verifiedToken || Number(verifiedToken.oid) !== Number(order.id) || Boolean(verifiedToken.cf) !== isCustomForge) {
      throw Object.assign(new Error('Valid authentication or checkout token is required.'), { statusCode: 401 });
    }
  }

  if (order.payment_status === 'paid') {
    throw Object.assign(new Error('This order has already been paid.'), { statusCode: 400 });
  }
  if (String(order.payment_method || '').toUpperCase() === 'COD') {
    throw Object.assign(new Error('Cash on Delivery orders do not require online payment.'), { statusCode: 400 });
  }

  const totalPaise = parseInt(order.total_price, 10) || 0;
  const gatewayOrder = await razorpayService.createRazorpayOrder({
    storeId: STORE_2_ID,
    amountPaise: totalPaise,
    receipt: order.order_number,
    notes: {
      store_id: '2',
      order_id: String(order.id),
      order_number: String(order.order_number),
      order_kind: isCustomForge ? 'custom_forge' : 'retail'
    }
  });

  const table = isCustomForge ? 'custom_forge_orders' : 'orders';
  await pool.execute(`UPDATE ${table} SET gateway_order_id = ? WHERE id = ?`, [gatewayOrder.gateway_order_id, order.id]);

  return {
    order_id: order.id,
    order_number: order.order_number,
    is_custom_forge: isCustomForge,
    gateway_order_id: gatewayOrder.gateway_order_id,
    amount: gatewayOrder.amount,
    currency: 'INR',
    key_id: razorpayService.getKeyId(STORE_2_ID),
    checkout_config_id: razorpayService.getCheckoutConfigId(STORE_2_ID) || null
  };
};

/**
 * Verify Razorpay Payment for a Store 2 Direct Checkout Order (Auth or Guest) + sync Shiprocket.
 */
const verifyStore2DirectPayment = async ({
  orderId,
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  firebaseUser = null,
  guestOrderToken = null
}) => {
  const numId = parseInt(orderId, 10);
  const cleanId = String(orderId || '').trim();
  let order = null;
  let isCustomForge = false;

  if (cleanId.startsWith('CF-')) {
    const [rows] = await pool.execute('SELECT * FROM custom_forge_orders WHERE order_number = ? AND store_id = 2 LIMIT 1', [cleanId]);
    if (rows && rows[0]) { order = rows[0]; isCustomForge = true; }
  } else if (!isNaN(numId) && numId > 0) {
    const [rows] = await pool.execute('SELECT * FROM orders WHERE id = ? AND store_id = 2 LIMIT 1', [numId]);
    if (rows && rows[0]) { order = rows[0]; isCustomForge = false; }
    else {
      const [cfRows] = await pool.execute('SELECT * FROM custom_forge_orders WHERE id = ? AND store_id = 2 LIMIT 1', [numId]);
      if (cfRows && cfRows[0]) { order = cfRows[0]; isCustomForge = true; }
    }
  }

  if (!order) throw Object.assign(new Error('Order not found.'), { statusCode: 404 });

  if (!firebaseUser?.uid) {
    const verifiedToken = verifyGuestOrderToken(guestOrderToken);
    if (!verifiedToken || Number(verifiedToken.oid) !== Number(order.id) || Boolean(verifiedToken.cf) !== isCustomForge) {
      throw Object.assign(new Error('Valid checkout token or login is required.'), { statusCode: 401 });
    }
  }

  if (order.payment_status === 'paid') {
    return { success: true, already_paid: true, order_id: order.id, order_number: order.order_number, payment_status: 'paid' };
  }

  const isValid = razorpayService.verifyPaymentSignature({
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    storeId: STORE_2_ID
  });
  if (!isValid) {
    throw Object.assign(new Error('Payment signature verification failed.'), { statusCode: 400 });
  }

  if (isCustomForge) {
    await customForgeService.recordCustomForgePaymentSuccess({
      orderId: order.id,
      gatewayOrderId: razorpay_order_id,
      gatewayPaymentId: razorpay_payment_id,
      gatewaySignature: razorpay_signature,
      amountPaise: parseInt(order.total_price, 10) || 0,
      method: 'razorpay',
      actor: firebaseUser?.uid ? 'Customer Checkout' : 'Guest Checkout'
    });
  } else {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        `UPDATE orders
         SET payment_status = 'paid',
             payment_method = 'RAZORPAY',
             fulfillment_status = CASE WHEN LOWER(COALESCE(fulfillment_status, '')) IN ('pending', 'pending_payment', 'new', '') THEN 'PROCESSING' ELSE fulfillment_status END,
             updated_at = NOW()
         WHERE id = ?`,
        [order.id]
      );
      await connection.execute(
        `INSERT INTO payments (
          order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
          amount, currency, status, method, created_at
        ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'captured', 'razorpay', NOW())
        ON DUPLICATE KEY UPDATE status = 'captured', updated_at = NOW()`,
        [order.id, razorpay_order_id, razorpay_payment_id, razorpay_signature, parseInt(order.total_price, 10) || 0]
      ).catch(() => {});
      await connection.execute(
        `UPDATE coupon_usage SET status = 'consumed' WHERE order_id = ? AND status = 'reserved'`,
        [order.id]
      ).catch(() => {});
      await connection.commit();
    } catch (e) {
      await connection.rollback();
      throw e;
    } finally {
      connection.release();
    }
  }

  await syncOrderToShiprocket({ orderId: order.id, isCustomForge }).catch(() => {});

  try {
    const adminPushService = require('./adminPushService');
    adminPushService.notifyNewMarshansOrder({
      order,
      orderId: order.id,
      orderNumber: order.order_number,
      storeId: STORE_2_ID,
      isCustomForge,
      paymentMethod: 'RAZORPAY',
      paymentStatus: 'paid'
    }).catch((pErr) => console.warn(`[AdminPush Direct Prepaid Error] Order ${order.order_number}:`, pErr.message));
  } catch (_) {}

  if (!isCustomForge) {
    dispatchStore2WhatsAppConfirmation({
      orderId: order.id,
      isCustomForge: false,
      fallbackOrder: {
        ...order,
        store_id: STORE_2_ID,
        payment_status: 'paid',
        payment_method: 'RAZORPAY'
      },
      paymentUpdated: true
    }).catch((waErr) => {
      console.warn(`[WhatsApp Direct Prepaid Error] Order ${order.order_number}:`, waErr.message);
    });
  }

  return {
    success: true,
    order_id: order.id,
    order_number: order.order_number,
    is_custom_forge: isCustomForge,
    payment_status: 'paid'
  };
};

/**
 * Authoritative Magic Checkout Finalization (Frontend Prepaid Verify OR Webhook `order.paid`/`order.placed`).
 * Fetches `GET /v1/orders/{razorpayOrderId}` from Razorpay to obtain selected customer_details,
 * coupon promotions, shipping_fee, and cod_fee without trusting browser state.
 */
const finalizeMagicCheckoutOrder = async ({
  razorpayOrderId,
  razorpayPaymentId = null,
  razorpaySignature = null,
  paymentMode = 'ONLINE',
  source = 'webhook',
  eventId = null
} = {}) => {
  const cleanRzpOrderId = String(razorpayOrderId || '').trim();
  if (!cleanRzpOrderId) {
    throw Object.assign(new Error('razorpay_order_id is required.'), { statusCode: 400 });
  }

  if (paymentMode === 'ONLINE' && razorpayPaymentId && razorpaySignature) {
    const okSig = razorpayService.verifyPaymentSignature({
      razorpay_order_id: cleanRzpOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: razorpaySignature,
      storeId: STORE_2_ID
    });
    if (!okSig) {
      throw Object.assign(new Error('Invalid Razorpay Magic Checkout payment signature.'), { statusCode: 400 });
    }
  }

  // Pull authoritative order breakdown from Razorpay
  const rzpOrder = await razorpayService.fetchRazorpayOrder(cleanRzpOrderId, STORE_2_ID);

  // Determine pincode ahead of opening DB transaction so we never hold row locks across Shiprocket HTTP calls
  const preRzpAddr = rzpOrder.customer_details?.shipping_address || rzpOrder.customer_details?.billing_address || {};
  const preZip = String(preRzpAddr.zipcode || '').trim();
  const [preSessRows] = await pool.execute(
    'SELECT * FROM magic_checkout_sessions WHERE razorpay_order_id = ? AND store_id = 2 LIMIT 1',
    [cleanRzpOrderId]
  );
  const preSession = preSessRows?.[0] || null;

  let actualCostSnapshot = {
    actual_shipping_cost_paise: parseInt(preSession?.actual_shipping_cost_paise || 0, 10) || 0,
    actual_cod_cost_paise: parseInt(preSession?.actual_cod_cost_paise || 0, 10) || 0
  };
  if (actualCostSnapshot.actual_shipping_cost_paise === 0 && /^\d{6}$/.test(preZip) && preSession) {
    try {
      const liveSrQuote = await resolveStore2DeliveryQuote({
        deliveryPincode: preZip,
        region: preRzpAddr.state || '',
        subtotalPaise: parseInt(preSession.items_subtotal_paise, 10) || 0,
        weightGrams: parseInt(preSession.total_weight_grams, 10) || 500,
        dimensionsCm: safeJsonParse(preSession.package_dimensions_cm, null),
        allowCod: Boolean(preSession.cod_eligible)
      });
      if (liveSrQuote.available && liveSrQuote.serviceable) {
        const isPreCod = Boolean(preSession.cod_eligible && liveSrQuote.cod_available);
        actualCostSnapshot = {
          actual_shipping_cost_paise: isPreCod
            ? (liveSrQuote.actual_cod_shipping_cost_paise || liveSrQuote.actual_shipping_cost_paise || 0)
            : (liveSrQuote.actual_shipping_cost_paise || 0),
          actual_cod_cost_paise: isPreCod ? (liveSrQuote.actual_cod_cost_paise || 0) : 0
        };
      }
    } catch (_) {}
  }

  const tariff = getStore2CustomerTariff();
  const connection = await pool.getConnection();
  let finalized = null;
  let sessionRow = null;

  try {
    await connection.beginTransaction();

    const [sessRows] = await connection.execute(
      'SELECT * FROM magic_checkout_sessions WHERE razorpay_order_id = ? AND store_id = 2 LIMIT 1 FOR UPDATE',
      [cleanRzpOrderId]
    );
    if (!sessRows || sessRows.length === 0) {
      await connection.rollback();
      connection.release();
      return { found: false };
    }
    sessionRow = sessRows[0];

    if (sessionRow.status === 'completed' && sessionRow.finalized_order_id) {
      await connection.commit();
      connection.release();
      return {
        found: true,
        already_finalized: true,
        order_id: sessionRow.finalized_order_id,
        order_number: sessionRow.finalized_order_number,
        is_custom_forge: Boolean(sessionRow.finalized_is_custom_forge),
        payment_status: sessionRow.payment_mode === 'COD' ? 'pending' : 'paid'
      };
    }

    const rzpDetails = rzpOrder.customer_details || {};
    const rzpShipping = rzpDetails.shipping_address || rzpDetails.billing_address || {};
    const rzpPromotions = Array.isArray(rzpOrder.promotions) ? rzpOrder.promotions : [];
    const promo = rzpPromotions[0] || null;

    const rawRzpShipping = Math.max(0, parseInt(rzpOrder.shipping_fee ?? sessionRow.shipping_fee_paise ?? 0, 10) || 0);
    const isCod = paymentMode === 'COD' || Boolean(rzpOrder.cod_fee > 0 && !razorpayPaymentId && source === 'order.placed');
    const rawRzpCod = isCod ? Math.max(0, parseInt(rzpOrder.cod_fee ?? sessionRow.cod_fee_paise ?? 0, 10) || 0) : 0;

    // Detect if Razorpay static shipping/COD rules stacked onto API charges and strictly cap customer fees
    if (rawRzpShipping > tariff.shippingFeePaise || rawRzpCod > tariff.codFeePaise) {
      console.error(`[Magic Checkout Fee Stacking Alert] Razorpay returned shipping_fee=${rawRzpShipping}, cod_fee=${rawRzpCod} exceeding approved caps (${tariff.shippingFeePaise}, ${tariff.codFeePaise}) for order ${cleanRzpOrderId}. Disable static dashboard fees!`);
    }
    const rzpShippingFee = Math.min(rawRzpShipping, tariff.shippingFeePaise);
    const rzpCodFee = isCod ? Math.min(rawRzpCod, tariff.codFeePaise) : 0;

    let appliedCode = promo?.code ? String(promo.code).toUpperCase() : sessionRow.applied_coupon_code;
    let discountPaise = promo?.value !== undefined
      ? Math.max(0, parseInt(promo.value, 10) || 0)
      : Math.max(0, parseInt(sessionRow.discount_paise, 10) || 0);
    discountPaise = Math.min(discountPaise, parseInt(sessionRow.items_subtotal_paise, 10) || 0);

    // Ensure Prepaid order genuinely received sufficient capture amount
    const expectedTotalPaise = Math.max(0, (parseInt(sessionRow.items_subtotal_paise, 10) || 0) - discountPaise) + rzpShippingFee + rzpCodFee;
    if (!isCod) {
      const paidAmount = parseInt(rzpOrder.amount_paid || 0, 10);
      if (rzpOrder.status !== 'paid' && paidAmount < expectedTotalPaise) {
        throw Object.assign(new Error('Razorpay order is not yet paid in full.'), { statusCode: 400 });
      }
    } else if (!sessionRow.cod_eligible) {
      throw Object.assign(new Error('COD is not permitted for this session.'), { statusCode: 400 });
    }

    const finalActualShippingPaise = Math.max(0, parseInt(sessionRow.actual_shipping_cost_paise || actualCostSnapshot.actual_shipping_cost_paise || 0, 10) || 0);
    const finalActualCodPaise = isCod ? Math.max(0, parseInt(sessionRow.actual_cod_cost_paise || actualCostSnapshot.actual_cod_cost_paise || 0, 10) || 0) : 0;
    const finalSubsidyPaise = computeShippingSubsidy({
      actualShippingCostPaise: finalActualShippingPaise,
      actualCodCostPaise: finalActualCodPaise,
      customerShippingChargePaise: rzpShippingFee,
      customerCodFeePaise: rzpCodFee,
      isCod
    });

    const buyerEmail = String(rzpDetails.email || '').trim().toLowerCase();
    const buyerName = String(rzpDetails.name || rzpShipping.name || 'Customer').trim();
    const phoneRes = normalizeIndianPhoneNumber(rzpDetails.contact || rzpShipping.contact || '');
    const buyerPhone = phoneRes.valid ? phoneRes.phone : String(rzpDetails.contact || rzpShipping.contact || '').trim();

    const firebaseUserMock = sessionRow.firebase_uid
      ? { uid: sessionRow.firebase_uid, email: buyerEmail, name: buyerName, phone: buyerPhone }
      : null;

    const customer = await resolveCheckoutCustomer(
      {
        firebaseUser: firebaseUserMock,
        guestSessionId: sessionRow.guest_session_id,
        buyerName,
        buyerEmail,
        buyerPhone
      },
      connection
    );

    const itemsSnapshot = safeJsonParse(sessionRow.items_snapshot, []);
    const snapshot = {
      order_kind: sessionRow.order_kind,
      items: itemsSnapshot,
      subtotal_paise: parseInt(sessionRow.items_subtotal_paise, 10) || 0
    };

    const shipPhoneRes = normalizeIndianPhoneNumber(rzpShipping.contact || '');
    const shipPhone = shipPhoneRes.valid ? shipPhoneRes.phone : (buyerPhone || String(rzpShipping.contact || '').trim());
    const shipAddr = {
      name: String(rzpShipping.name || buyerName).trim(),
      phone: shipPhone,
      email: buyerEmail,
      address_line1: String(rzpShipping.line1 || rzpShipping.address_line1 || rzpShipping.address || '').trim(),
      address_line2: String(rzpShipping.line2 || rzpShipping.address_line2 || '').trim(),
      city: String(rzpShipping.city || '').trim(),
      state: String(rzpShipping.state || '').trim(),
      pincode: String(rzpShipping.zipcode || rzpShipping.pincode || '').trim(),
      country: String(rzpShipping.country || 'India').trim()
    };

    const magicConsent = whatsappConsentService.bindMagicCheckoutSessionConsent({
      sessionRow,
      finalBuyerPhone: buyerPhone,
      finalShippingPhone: shipPhone
    });

    finalized = await persistStore2Order({
      connection,
      snapshot,
      customer,
      buyerName,
      buyerEmail,
      buyerPhone,
      shippingAddress: shipAddr,
      couponCode: appliedCode,
      discountPaise,
      shippingChargePaise: rzpShippingFee,
      codFeePaise: rzpCodFee,
      actualShippingCostPaise: finalActualShippingPaise,
      actualCodCostPaise: finalActualCodPaise,
      shippingSubsidyPaise: finalSubsidyPaise,
      paymentMethod: isCod ? 'COD' : 'ONLINE',
      paymentStatus: isCod ? 'pending' : 'paid',
      gatewayOrderId: cleanRzpOrderId,
      gatewayPaymentId: razorpayPaymentId,
      gatewaySignature: razorpaySignature,
      checkoutSessionToken: sessionRow.session_token,
      rawEventReference: eventId,
      consent: magicConsent
    });

    const sessCols = await tableHasColumns('magic_checkout_sessions', ['actual_shipping_cost_paise', 'actual_cod_cost_paise', 'shipping_subsidy_paise'], connection);
    const updateCols = [
      "status = 'completed'",
      'payment_mode = ?',
      'applied_coupon_code = ?',
      'discount_paise = ?',
      'shipping_fee_paise = ?',
      'cod_fee_paise = ?',
      'shipping_snapshot = ?',
      'buyer_snapshot = ?',
      'finalized_order_id = ?',
      'finalized_order_number = ?',
      'finalized_is_custom_forge = ?'
    ];
    const updateParams = [
      isCod ? 'COD' : 'ONLINE',
      appliedCode || null,
      discountPaise,
      rzpShippingFee,
      rzpCodFee,
      JSON.stringify(shipAddr),
      JSON.stringify({ name: buyerName, email: buyerEmail, phone: buyerPhone }),
      finalized.id,
      finalized.order_number,
      finalized.is_custom_forge ? 1 : 0
    ];
    if (sessCols.actual_shipping_cost_paise) {
      updateCols.push('actual_shipping_cost_paise = ?', 'actual_cod_cost_paise = ?', 'shipping_subsidy_paise = ?');
      updateParams.push(finalActualShippingPaise, finalActualCodPaise, finalSubsidyPaise);
    }
    updateParams.push(sessionRow.id);

    await connection.execute(
      `UPDATE magic_checkout_sessions SET ${updateCols.join(', ')} WHERE id = ?`,
      updateParams
    );

    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }

  // Save/reuse normalized address for authenticated customer (zero duplicates)
  if (sessionRow?.firebase_uid && rzpOrder?.customer_details?.shipping_address) {
    const s = rzpOrder.customer_details.shipping_address;
    await addressService.upsertAddressFromOrder(sessionRow.firebase_uid, {
      full_name: s.name || rzpOrder.customer_details.name,
      phone: s.contact || rzpOrder.customer_details.contact,
      address_line: s.line1 || '',
      address_line2: s.line2 || '',
      city: s.city || '',
      state: s.state || '',
      pincode: s.zipcode || '',
      country: s.country || 'India'
    }).catch(() => {});
  }

  // Clear active Store 2 cart after order confirmation
  if (sessionRow?.firebase_uid || sessionRow?.guest_session_id) {
    const field = sessionRow.firebase_uid ? 'customer_uid = ?' : 'session_id = ?';
    const val = sessionRow.firebase_uid || sessionRow.guest_session_id;
    await pool.execute(
      `UPDATE carts SET status = 'converted', updated_at = NOW() WHERE ${field} AND store_id = 2 AND status = 'active'`,
      [val]
    ).catch(() => {});
  }

  await syncOrderToShiprocket({ orderId: finalized.id, isCustomForge: finalized.is_custom_forge }).catch(() => {});

  dispatchStore2WhatsAppConfirmation({
    orderId: finalized.id,
    isCustomForge: finalized.is_custom_forge,
    fallbackOrder: {
      ...finalized,
      store_id: STORE_2_ID
    },
    paymentUpdated: finalized.payment_status === 'paid'
  }).catch((waErr) => {
    console.warn(`[WhatsApp Magic Checkout Error] Order ${finalized.order_number}:`, waErr.message);
  });

  try {
    const adminPushService = require('./adminPushService');
    adminPushService.notifyNewMarshansOrder({
      order: finalized,
      orderId: finalized.id,
      orderNumber: finalized.order_number,
      storeId: STORE_2_ID,
      isCustomForge: finalized.is_custom_forge,
      paymentMethod: finalized.payment_method,
      paymentStatus: finalized.payment_status
    }).catch((pErr) => console.warn(`[AdminPush Magic Checkout Error] Order ${finalized.order_number}:`, pErr.message));
  } catch (_) {}

  return {
    found: true,
    ...finalized
  };
};

/**
 * Inbound Shiprocket Tracking Webhook Handler (authenticated via per-store x-api-key).
 * Persistent SHA-256 deduplication survives worker restarts and multi-worker scaling.
 */
const WEBHOOK_STAGE_RANK = Object.freeze({
  NEW: 1,
  PROCESSING: 1,
  READY_TO_SHIP: 1,
  ORDER_PLACED: 1,
  QUALITY_CHECK: 1,
  POST_PROCESSING: 1,
  NAMEPLATE_FABRICATION: 1,
  '3D_PRINTING': 1,
  AWB_ASSIGNED: 2,
  LABEL_GENERATED: 2,
  PICKUP_SCHEDULED: 3,
  SHIPPED: 4,
  IN_TRANSIT: 4,
  OUT_FOR_DELIVERY: 5,
  DELIVERY_FAILED: 5,
  DELIVERED: 6,
  RTO_INITIATED: 6,
  RTO_DELIVERED: 7,
  RETURNED: 7,
  CANCELLED: 7,
  CANCELED: 7,
  REFUNDED: 7
});

const buildOrderStageRankSql = (statusCol, srColExists) => {
  const colExpr = srColExists
    ? `GREATEST(
        CASE UPPER(COALESCE(${statusCol}, ''))
          WHEN 'NEW' THEN 1 WHEN 'PROCESSING' THEN 1 WHEN 'READY_TO_SHIP' THEN 1 WHEN 'ORDER_PLACED' THEN 1
          WHEN 'QUALITY_CHECK' THEN 1 WHEN 'POST_PROCESSING' THEN 1 WHEN 'NAMEPLATE_FABRICATION' THEN 1 WHEN '3D_PRINTING' THEN 1
          WHEN 'AWB_ASSIGNED' THEN 2 WHEN 'LABEL_GENERATED' THEN 2 WHEN 'PICKUP_SCHEDULED' THEN 3
          WHEN 'SHIPPED' THEN 4 WHEN 'IN_TRANSIT' THEN 4
          WHEN 'OUT_FOR_DELIVERY' THEN 5 WHEN 'DELIVERY_FAILED' THEN 5
          WHEN 'DELIVERED' THEN 6 WHEN 'RTO_INITIATED' THEN 6
          WHEN 'RTO_DELIVERED' THEN 7 WHEN 'RETURNED' THEN 7 WHEN 'CANCELLED' THEN 7 WHEN 'CANCELED' THEN 7 WHEN 'REFUNDED' THEN 7
          ELSE 0
        END,
        CASE UPPER(COALESCE(shiprocket_status, ''))
          WHEN 'NEW' THEN 1 WHEN 'PROCESSING' THEN 1 WHEN 'READY_TO_SHIP' THEN 1
          WHEN 'AWB_ASSIGNED' THEN 2 WHEN 'LABEL_GENERATED' THEN 2 WHEN 'PICKUP_SCHEDULED' THEN 3
          WHEN 'SHIPPED' THEN 4 WHEN 'IN_TRANSIT' THEN 4
          WHEN 'OUT_FOR_DELIVERY' THEN 5 WHEN 'DELIVERY_FAILED' THEN 5
          WHEN 'DELIVERED' THEN 6 WHEN 'RTO_INITIATED' THEN 6
          WHEN 'RTO_DELIVERED' THEN 7 WHEN 'RETURNED' THEN 7 WHEN 'CANCELLED' THEN 7 WHEN 'CANCELED' THEN 7 WHEN 'REFUNDED' THEN 7
          ELSE 0
        END
      )`
    : `CASE UPPER(COALESCE(${statusCol}, ''))
        WHEN 'NEW' THEN 1 WHEN 'PROCESSING' THEN 1 WHEN 'READY_TO_SHIP' THEN 1 WHEN 'ORDER_PLACED' THEN 1
        WHEN 'QUALITY_CHECK' THEN 1 WHEN 'POST_PROCESSING' THEN 1 WHEN 'NAMEPLATE_FABRICATION' THEN 1 WHEN '3D_PRINTING' THEN 1
        WHEN 'AWB_ASSIGNED' THEN 2 WHEN 'LABEL_GENERATED' THEN 2 WHEN 'PICKUP_SCHEDULED' THEN 3
        WHEN 'SHIPPED' THEN 4 WHEN 'IN_TRANSIT' THEN 4
        WHEN 'OUT_FOR_DELIVERY' THEN 5 WHEN 'DELIVERY_FAILED' THEN 5
        WHEN 'DELIVERED' THEN 6 WHEN 'RTO_INITIATED' THEN 6
        WHEN 'RTO_DELIVERED' THEN 7 WHEN 'RETURNED' THEN 7 WHEN 'CANCELLED' THEN 7 WHEN 'CANCELED' THEN 7 WHEN 'REFUNDED' THEN 7
        ELSE 0
      END`;
  return colExpr;
};

/**
 * Strictly validates mutually exclusive webhook alias pairs and rejects any malformed
 * or non-integer identifiers before any DB lookup or mutation.
 */
const parseAndValidateWebhookAliases = (payload = {}) => {
  const normText = (v) => (v !== undefined && v !== null ? String(v).trim() : '');
  const assertPair = (v1, v2, label, { numeric = false, upper = false } = {}) => {
    const s1 = normText(v1);
    const s2 = normText(v2);
    if (numeric) {
      const p1 = shiprocketService.parseStrictPositiveInt(v1);
      const p2 = shiprocketService.parseStrictPositiveInt(v2);
      if ((p1.provided && !p1.valid) || (p2.provided && !p2.valid)) {
        throw Object.assign(
          new Error(`Malformed numeric webhook ${label} identifier ('${s1 || s2}').`),
          { statusCode: 400, outcome: 'conflicting_identifiers', code: 'MALFORMED_WEBHOOK_IDENTIFIER' }
        );
      }
      if (p1.provided && p2.provided && p1.value !== p2.value) {
        throw Object.assign(
          new Error(`Conflicting Shiprocket webhook ${label} aliases ('${s1}' vs '${s2}').`),
          { statusCode: 409, outcome: 'conflicting_identifiers', code: 'CONFLICTING_WEBHOOK_ALIASES' }
        );
      }
      return String(p1.value || p2.value || '');
    }
    if (s1 && s2) {
      const a = upper ? s1.toUpperCase() : s1;
      const b = upper ? s2.toUpperCase() : s2;
      if (a !== b) {
        throw Object.assign(
          new Error(`Conflicting Shiprocket webhook ${label} aliases ('${s1}' vs '${s2}').`),
          { statusCode: 409, outcome: 'conflicting_identifiers', code: 'CONFLICTING_WEBHOOK_ALIASES' }
        );
      }
    }
    return s1 || s2;
  };

  const srOrderRaw = assertPair(payload?.order_id, payload?.sr_order_id, 'order_id/sr_order_id', { numeric: true });
  const srShipmentRaw = assertPair(payload?.shipment_id, payload?.sr_shipment_id, 'shipment_id/sr_shipment_id', { numeric: true });
  const rawAwb = assertPair(payload?.awb, payload?.awb_code, 'awb/awb_code');
  const orderNumber = assertPair(payload?.channel_order_id, payload?.order_number, 'channel_order_id/order_number');
  const currentStatus = assertPair(payload?.current_status, payload?.shipment_status, 'current_status/shipment_status', { upper: true });

  const chanCheck = shiprocketService.parseStrictPositiveInt(payload?.channel_id);
  if (chanCheck.provided && !chanCheck.valid) {
    throw Object.assign(
      new Error(`Malformed webhook channel_id '${String(payload?.channel_id ?? '').trim()}'.`),
      { statusCode: 400, outcome: 'conflicting_identifiers', code: 'MALFORMED_WEBHOOK_IDENTIFIER' }
    );
  }
  const compCheck = shiprocketService.parseStrictPositiveInt(payload?.company_id);
  if (compCheck.provided && !compCheck.valid) {
    throw Object.assign(
      new Error(`Malformed webhook company_id '${String(payload?.company_id ?? '').trim()}'.`),
      { statusCode: 400, outcome: 'conflicting_identifiers', code: 'MALFORMED_WEBHOOK_IDENTIFIER' }
    );
  }

  const srOrderId = srOrderRaw ? Number(srOrderRaw) : 0;
  const srShipmentId = srShipmentRaw ? Number(srShipmentRaw) : 0;
  const hasDummyAwb = Boolean(rawAwb && shiprocketService.isDummyOrInvalidAwb(rawAwb));
  const awbCode = shiprocketService.sanitizeAwbCode(rawAwb);

  return {
    srOrderId,
    srShipmentId,
    rawAwb,
    hasDummyAwb,
    awbCode,
    orderNumber,
    currentStatus,
    rawChan: chanCheck.value,
    payloadCompanyId: compCheck.value
  };
};

const isHistoricalChannel13324889AllowedForTarget = ({
  rawChan,
  storeId,
  orderRow,
  targetShipment,
  srOrderId = 0,
  awbCode = ''
}) => {
  if (Number(rawChan) !== shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID) return false;
  if (parseInt(storeId, 10) !== 2) return false;

  const explicitShipmentMatch = Boolean(
    targetShipment &&
    targetShipment.shiprocket_channel_id !== undefined &&
    targetShipment.shiprocket_channel_id !== null &&
    Number(targetShipment.shiprocket_channel_id) === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID
  );
  const explicitOrderMatch = Boolean(
    orderRow &&
    orderRow.shiprocket_channel_id !== undefined &&
    orderRow.shiprocket_channel_id !== null &&
    Number(orderRow.shiprocket_channel_id) === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID
  );
  if (explicitShipmentMatch || explicitOrderMatch) return true;

  // Legacy pre-channel historical order ONLY when exact remote shipment/order identifiers already exist
  // AND channel columns are unset AND operator explicitly enabled historical 13324889 tracking compatibility
  const allowLegacyFlag = shiprocketService.parseStrictBoolean(process.env.MARSHANS_ALLOW_HISTORICAL_CHANNEL_13324889_WEBHOOK);
  if (!allowLegacyFlag) return false;
  const noBoundChannel = (!targetShipment || !targetShipment.shiprocket_channel_id) && (!orderRow || !orderRow.shiprocket_channel_id);
  const matchesHistoricalIds = Boolean(
    orderRow &&
    ((srOrderId > 0 && orderRow.shiprocket_order_id && Number(orderRow.shiprocket_order_id) === srOrderId) ||
     (awbCode && orderRow.awb_code && String(orderRow.awb_code).trim() === awbCode))
  );
  return noBoundChannel && matchesHistoricalIds;
};

const resolveAuthoritativeWebhookTarget = async ({
  candidateStores = [1, 2],
  orderNumber = '',
  awbCode = '',
  srOrderId = 0,
  srShipmentId = 0,
  rawChan = null,
  payloadCompanyId = null,
  effectiveChannels = null
}) => {
  const matchedEntities = new Map();
  const matchedStores = new Set();
  let hasMigratedShipmentSchema = false;

  const inspectOrderTable = async (table, storeCandidate) => {
    const statusSelectCol = table === 'custom_forge_orders' ? 'production_status' : 'fulfillment_status';
    const cols = await tableHasColumns(table, ['shiprocket_order_id', 'shiprocket_shipment_id', 'awb_code', 'shiprocket_status', 'shiprocket_channel_id']);
    const optSelect = [
      cols.awb_code ? 'awb_code' : 'NULL AS awb_code',
      cols.shiprocket_order_id ? 'shiprocket_order_id' : 'NULL AS shiprocket_order_id',
      cols.shiprocket_shipment_id ? 'shiprocket_shipment_id' : 'NULL AS shiprocket_shipment_id',
      cols.shiprocket_status ? 'shiprocket_status' : 'NULL AS shiprocket_status',
      cols.shiprocket_channel_id ? 'shiprocket_channel_id' : 'NULL AS shiprocket_channel_id'
    ].join(', ');
    const condParts = ['order_number = ?'];
    const params = [storeCandidate, orderNumber || '__NONE__'];
    if (cols.awb_code) {
      condParts.push('awb_code = ?');
      params.push(awbCode || '__NONE__');
    }
    if (cols.shiprocket_order_id) {
      condParts.push('shiprocket_order_id = ?');
      params.push(srOrderId || 0);
    }
    if (cols.shiprocket_shipment_id) {
      condParts.push('shiprocket_shipment_id = ?');
      params.push(srShipmentId || 0);
    }
    let rows = [];
    try {
      const [execRows] = await pool.execute(
        `SELECT id, order_number, store_id, customer_email, customer_name, customer_phone, shipping_address, ${statusSelectCol} AS current_fulfillment_status, ${optSelect}
         FROM ${table}
         WHERE store_id = ? AND (${condParts.join(' OR ')})
         LIMIT 10`,
        params
      );
      rows = Array.isArray(execRows) ? execRows : [];
    } catch (qErr) {
      if (table === 'custom_forge_orders' && qErr?.code === 'ER_NO_SUCH_TABLE') {
        rows = [];
      } else {
        throw qErr;
      }
    }
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const entityStore = parseInt(row.store_id || storeCandidate, 10) === 1 ? 1 : 2;
      const isCf = table === 'custom_forge_orders';
      const key = `${entityStore}:${isCf ? 'cf' : 'retail'}:${row.id}`;
      matchedStores.add(entityStore);
      const existing = matchedEntities.get(key) || { storeId: entityStore, isCf, table, orderRow: null, shipments: [] };
      existing.table = table;
      existing.orderRow = row;
      matchedEntities.set(key, existing);
    }
  };

  const inspectShipmentTable = async (storeCandidate) => {
    const fsCols = await tableHasColumns('fulfillment_shipments', [
      'parcel_index',
      'channel_order_id',
      'order_number',
      'awb_code',
      'shiprocket_order_id',
      'shiprocket_shipment_id',
      'shiprocket_channel_id',
      'shiprocket_company_id'
    ]);
    if (!fsCols.order_number || !fsCols.channel_order_id) {
      if (process.env.NODE_ENV === 'production') {
        throw Object.assign(
          new Error('Migration 027 fulfillment_shipments schema is required in production webhook resolution.'),
          { statusCode: 503, code: 'MIGRATION_027_REQUIRED', outcome: 'failed' }
        );
      }
      return;
    }
    hasMigratedShipmentSchema = true;
    let fsRows = [];
    try {
      const [execFsRows] = await pool.execute(
        `SELECT id, store_id, order_id, is_custom_forge${fsCols.parcel_index ? ', parcel_index' : ''}, channel_order_id, order_number, awb_code, shiprocket_order_id${fsCols.shiprocket_shipment_id ? ', shiprocket_shipment_id' : ''}${fsCols.shiprocket_channel_id ? ', shiprocket_channel_id' : ''}${fsCols.shiprocket_company_id ? ', shiprocket_company_id' : ''}
         FROM fulfillment_shipments
         WHERE store_id = ?
           AND (channel_order_id = ? OR order_number = ? OR awb_code = ? OR shiprocket_order_id = ?${fsCols.shiprocket_shipment_id ? ' OR shiprocket_shipment_id = ?' : ''})
         LIMIT 10`,
        [
          storeCandidate,
          orderNumber || '__NONE__',
          orderNumber || '__NONE__',
          awbCode || '__NONE__',
          srOrderId ? String(srOrderId) : '__NONE__',
          ...(fsCols.shiprocket_shipment_id ? [srShipmentId ? String(srShipmentId) : '__NONE__'] : [])
        ]
      );
      fsRows = Array.isArray(execFsRows) ? execFsRows : [];
    } catch (fsErr) {
      if (fsErr?.code !== 'ER_NO_SUCH_TABLE') throw fsErr;
    }
    for (const fs of (Array.isArray(fsRows) ? fsRows : [])) {
      const entityStore = parseInt(fs.store_id || storeCandidate, 10) === 1 ? 1 : 2;
      const isCf = Boolean(fs.is_custom_forge);
      const key = `${entityStore}:${isCf ? 'cf' : 'retail'}:${fs.order_id}`;
      matchedStores.add(entityStore);
      const existing = matchedEntities.get(key) || {
        storeId: entityStore,
        isCf,
        table: isCf ? 'custom_forge_orders' : 'orders',
        orderRow: null,
        shipments: []
      };
      if (!existing.shipments.some((s) => Number(s.id) === Number(fs.id))) {
        existing.shipments.push(fs);
      }
      matchedEntities.set(key, existing);
    }
  };

  for (const sc of candidateStores) {
    await inspectOrderTable('orders', sc);
    if (sc === 2) {
      await inspectOrderTable('custom_forge_orders', 2);
    }
    await inspectShipmentTable(sc);
  }

  if (matchedStores.size > 1) {
    throw Object.assign(new Error('Ambiguous webhook identifier matched both Store 1 and Store 2.'), {
      statusCode: 409,
      outcome: 'conflicting_identifiers'
    });
  }
  if (matchedEntities.size > 1) {
    throw Object.assign(new Error('Conflicting Shiprocket webhook identifiers matched multiple orders within the same store.'), {
      statusCode: 409,
      outcome: 'conflicting_identifiers'
    });
  }

  if (matchedEntities.size === 1) {
    const match = Array.from(matchedEntities.values())[0];
    if (!match.orderRow && match.shipments.length > 0) {
      const refOrderId = match.shipments[0].order_id;
      const statusSelectCol = match.isCf ? 'production_status' : 'fulfillment_status';
      const cols = await tableHasColumns(match.table, ['shiprocket_order_id', 'shiprocket_shipment_id', 'awb_code', 'shiprocket_status', 'shiprocket_channel_id']);
      const optSelect = [
        cols.awb_code ? 'awb_code' : 'NULL AS awb_code',
        cols.shiprocket_order_id ? 'shiprocket_order_id' : 'NULL AS shiprocket_order_id',
        cols.shiprocket_shipment_id ? 'shiprocket_shipment_id' : 'NULL AS shiprocket_shipment_id',
        cols.shiprocket_status ? 'shiprocket_status' : 'NULL AS shiprocket_status',
        cols.shiprocket_channel_id ? 'shiprocket_channel_id' : 'NULL AS shiprocket_channel_id'
      ].join(', ');
      const [oRows] = await pool.execute(
        `SELECT id, order_number, store_id, customer_email, customer_name, customer_phone, shipping_address, ${statusSelectCol} AS current_fulfillment_status, ${optSelect}
         FROM ${match.table} WHERE id = ? AND store_id = ? LIMIT 1`,
        [refOrderId, match.storeId]
      );
      if (!oRows || !oRows[0]) {
        throw Object.assign(new Error(`Orphaned shipment row references missing ${match.table} id=${refOrderId}.`), {
          statusCode: 409,
          outcome: 'conflicting_identifiers',
          code: 'ORPHANED_SHIPMENT_ORDER'
        });
      }
      match.orderRow = oRows[0];
    }

    if (match.orderRow) {
      const o = match.orderRow;
      let targetShipment = null;

      let allowUnboundAdoption = false;
      if (match.shipments.length > 0) {
        allowUnboundAdoption = true;
        const hasParcelSuffix = Boolean(orderNumber && /-P\d+$/i.test(orderNumber));
        // Load all shipments belonging to this order without swallowing SQL failures
        const fsColsAll = await tableHasColumns('fulfillment_shipments', ['parcel_index', 'shiprocket_shipment_id', 'shiprocket_channel_id', 'shiprocket_company_id']);
        const [allOrderShips] = await pool.execute(
          `SELECT id, store_id, order_id, is_custom_forge${fsColsAll.parcel_index ? ', parcel_index' : ''}, channel_order_id, order_number, awb_code, shiprocket_order_id, shipment_status${fsColsAll.shiprocket_shipment_id ? ', shiprocket_shipment_id' : ''}${fsColsAll.shiprocket_channel_id ? ', shiprocket_channel_id' : ''}${fsColsAll.shiprocket_company_id ? ', shiprocket_company_id' : ''}
           FROM fulfillment_shipments WHERE store_id = ? AND order_id = ? AND is_custom_forge = ? ORDER BY parcel_index ASC, id ASC LIMIT 20`,
          [match.storeId, o.id, match.isCf ? 1 : 0]
        );
        if (!Array.isArray(allOrderShips) || allOrderShips.length === 0) {
          throw Object.assign(new Error(`Incomplete or missing shipment sibling set for order ${o.order_number}.`), {
            statusCode: 503,
            outcome: 'failed',
            code: 'INCOMPLETE_SHIPMENT_SIBLINGS'
          });
        }
        const parcelPool = allOrderShips;
        const multiParcel = parcelPool.length > 1;

        const parcelMatches = parcelPool.filter((sh) => {
          const orderNumMatches = !orderNumber || (
            String(sh.channel_order_id || '').trim() === orderNumber ||
            (!hasParcelSuffix && !multiParcel && String(sh.order_number || '').trim() === orderNumber)
          );
          const srOrderMatches = !(srOrderId > 0) || (sh.shiprocket_order_id && Number(sh.shiprocket_order_id) === srOrderId);
          const srShipMatches = !(srShipmentId > 0) || (sh.shiprocket_shipment_id && Number(sh.shiprocket_shipment_id) === srShipmentId);
          const awbMatches = !awbCode || (sh.awb_code && String(sh.awb_code).trim() === awbCode);
          return orderNumMatches && srOrderMatches && srShipMatches && awbMatches;
        });

        if (parcelMatches.length === 0) {
          throw Object.assign(new Error(`Webhook identifiers failed strict single-parcel agreement on order ${o.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (parcelMatches.length > 1) {
          throw Object.assign(new Error(`Ambiguous webhook identifiers matched ${parcelMatches.length} parcels on order ${o.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        targetShipment = parcelMatches[0];

        const parcelHasLinkage = Boolean(
          targetShipment.shiprocket_order_id ||
          targetShipment.shiprocket_shipment_id ||
          targetShipment.awb_code
        );
        if (!parcelHasLinkage) {
          throw Object.assign(
            new Error(`Shipment ${targetShipment.channel_order_id} has no bound Shiprocket IDs or AWB; refusing remote adoption by local order number alone.`),
            { statusCode: 409, outcome: 'conflicting_identifiers', code: 'UNLINKED_REMOTE_SHIPMENT_REJECTED' }
          );
        }

        if (orderNumber && targetShipment.channel_order_id && String(targetShipment.channel_order_id).trim() !== orderNumber) {
          if (hasParcelSuffix || multiParcel || String(targetShipment.order_number || '').trim() !== orderNumber) {
            throw Object.assign(new Error(`Conflicting parcel order identifier ${orderNumber} vs ${targetShipment.channel_order_id}.`), {
              statusCode: 409,
              outcome: 'conflicting_identifiers'
            });
          }
        }
        if (rawChan && targetShipment.shiprocket_channel_id && Number(targetShipment.shiprocket_channel_id) !== Number(rawChan)) {
          throw Object.assign(new Error(`Conflicting channel_id ${rawChan} on shipment ${targetShipment.channel_order_id}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (payloadCompanyId && targetShipment.shiprocket_company_id && Number(targetShipment.shiprocket_company_id) !== Number(payloadCompanyId)) {
          throw Object.assign(new Error(`Conflicting company_id ${payloadCompanyId} on shipment ${targetShipment.channel_order_id}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (!multiParcel) {
          if (srOrderId > 0 && o.shiprocket_order_id && Number(o.shiprocket_order_id) !== srOrderId) {
            throw Object.assign(new Error(`Conflicting Shiprocket order_id ${srOrderId} for order ${o.order_number}.`), { statusCode: 409, outcome: 'conflicting_identifiers' });
          }
          if (srShipmentId > 0 && o.shiprocket_shipment_id && Number(o.shiprocket_shipment_id) !== srShipmentId) {
            throw Object.assign(new Error(`Conflicting Shiprocket shipment_id ${srShipmentId} for order ${o.order_number}.`), { statusCode: 409, outcome: 'conflicting_identifiers' });
          }
          if (awbCode && o.awb_code && String(o.awb_code).trim() !== awbCode) {
            throw Object.assign(new Error(`Conflicting AWB ${awbCode} for order ${o.order_number}.`), { statusCode: 409, outcome: 'conflicting_identifiers' });
          }
        }
      } else {
        // Legacy order without fulfillment_shipments row: require exact order_number and strict remote agreement
        if (orderNumber && o.order_number && String(o.order_number).trim() !== orderNumber) {
          throw Object.assign(new Error(`Conflicting order number ${orderNumber} for order ${o.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (srOrderId > 0 && o.shiprocket_order_id && Number(o.shiprocket_order_id) !== srOrderId) {
          throw Object.assign(new Error(`Conflicting Shiprocket order_id ${srOrderId} for order ${o.order_number} (bound to ${o.shiprocket_order_id}).`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (srShipmentId > 0 && o.shiprocket_shipment_id && Number(o.shiprocket_shipment_id) !== srShipmentId) {
          throw Object.assign(new Error(`Conflicting Shiprocket shipment_id ${srShipmentId} for order ${o.order_number} (bound to ${o.shiprocket_shipment_id}).`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (awbCode && o.awb_code && String(o.awb_code).trim() !== awbCode) {
          throw Object.assign(new Error(`Conflicting AWB ${awbCode} for order ${o.order_number} (bound to ${o.awb_code}).`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (rawChan && o.shiprocket_channel_id && Number(o.shiprocket_channel_id) !== Number(rawChan)) {
          throw Object.assign(new Error(`Conflicting channel_id ${rawChan} for order ${o.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        const matchedSrOrder = Boolean(srOrderId > 0 && o.shiprocket_order_id && Number(o.shiprocket_order_id) === srOrderId);
        const matchedSrShip = Boolean(srShipmentId > 0 && o.shiprocket_shipment_id && Number(o.shiprocket_shipment_id) === srShipmentId);
        const matchedAwb = Boolean(awbCode && o.awb_code && String(o.awb_code).trim() === awbCode);
        const matchedPersistedRemote = matchedSrOrder || matchedSrShip || matchedAwb;
        if (!matchedPersistedRemote) {
          throw Object.assign(
            new Error(`Order ${o.order_number} did not match any supplied persisted Shiprocket order_id, shipment_id, or AWB; refusing order_number-only correlation.`),
            { statusCode: 409, outcome: 'conflicting_identifiers', code: 'UNLINKED_REMOTE_SHIPMENT_REJECTED' }
          );
        }

        const storeChan = match.storeId === 1 ? effectiveChannels?.chan1 : effectiveChannels?.chan2;
        const storeComp = match.storeId === 1 ? effectiveChannels?.comp1 : effectiveChannels?.comp2;
        const hasUnboundSuppliedRemote = Boolean(
          (srOrderId > 0 && !o.shiprocket_order_id) ||
          (srShipmentId > 0 && !o.shiprocket_shipment_id) ||
          (awbCode && !o.awb_code)
        );
        const channelVerifiedMatch = Boolean(
          rawChan &&
          storeChan &&
          Number(rawChan) === Number(storeChan) &&
          (!storeComp || !payloadCompanyId || Number(payloadCompanyId) === Number(storeComp)) &&
          (!orderNumber || !o.order_number || String(o.order_number).trim() === orderNumber)
        );
        if (hasUnboundSuppliedRemote && !channelVerifiedMatch && (hasMigratedShipmentSchema || process.env.NODE_ENV === 'production')) {
          throw Object.assign(
            new Error(`Refusing adoption of unbound Shiprocket identifier(s) on legacy order ${o.order_number} without verified store channel and seller ownership.`),
            { statusCode: 409, outcome: 'conflicting_identifiers', code: 'UNBOUND_REMOTE_ID_REJECTED' }
          );
        }
        allowUnboundAdoption = channelVerifiedMatch;
      }

      return {
        found: true,
        storeId: match.storeId,
        table: match.table,
        orderRow: match.orderRow,
        shipments: match.shipments,
        targetShipment,
        allowUnboundAdoption
      };
    }
  }

  return { found: false, storeId: null, table: null, orderRow: null, shipments: [], targetShipment: null };
};

const loadEffectiveWebhookStoreChannels = async (fulfillmentService) => {
  const [s1, s2] = await Promise.all([
    fulfillmentService.getEffectiveStoreLogisticsSettings(1, { strict: true }),
    fulfillmentService.getEffectiveStoreLogisticsSettings(2, { strict: true })
  ]);
  if (s1?.settings_conflict) {
    throw Object.assign(new Error(s1.settings_conflict.message || 'Store 1 logistics settings conflict.'), {
      statusCode: 409,
      code: s1.settings_conflict.code || 'SETTINGS_CONFLICT',
      outcome: 'conflicting_identifiers'
    });
  }
  if (s2?.settings_conflict) {
    throw Object.assign(new Error(s2.settings_conflict.message || 'Store 2 logistics settings conflict.'), {
      statusCode: 409,
      code: s2.settings_conflict.code || 'SETTINGS_CONFLICT',
      outcome: 'conflicting_identifiers'
    });
  }
  const chan1 = s1?.shiprocket_channel_id || shiprocketService.getShiprocketConfig(1).channelId || null;
  const chan2 = s2?.shiprocket_channel_id || shiprocketService.getShiprocketConfig(2).channelId || null;
  const comp1 = s1?.shiprocket_company_id || shiprocketService.getShiprocketConfig(1).companyId || null;
  const comp2 = s2?.shiprocket_company_id || shiprocketService.getShiprocketConfig(2).companyId || null;
  if (chan1 && chan2 && Number(chan1) === Number(chan2)) {
    throw Object.assign(new Error('Ambiguous shared channel_id configuration across stores.'), {
      statusCode: 409,
      code: 'SHARED_SELLER_CHANNEL_CONFLICT',
      outcome: 'conflicting_identifiers'
    });
  }
  return { s1, s2, chan1, chan2, comp1, comp2 };
};

const aggregateMultiParcelOrderStatus = (siblings = [], priorStageUpper = '', priorSrUpper = '', incomingStateUpper = '', isCf = false) => {
  const statuses = (siblings || []).map((s) => String(s?.shipment_status || 'NEW').toUpperCase());
  const allDelivered = statuses.length > 0 && statuses.every((st) => st === 'DELIVERED');
  const allCancelled = statuses.length > 0 && statuses.every((st) => st === 'CANCELLED');
  const allRtoDelivered = statuses.length > 0 && statuses.every((st) => st === 'RTO_DELIVERED');
  const allCancelledOrRto = statuses.length > 0 && statuses.every((st) => st === 'CANCELLED' || st === 'RTO_DELIVERED');
  const terminalPriorNonDelivered =
    ['CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(priorStageUpper) ||
    ['CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(priorSrUpper);

  if (terminalPriorNonDelivered) {
    return {
      isMultiParcel: siblings.length > 1,
      allDelivered: false,
      blockedByTerminalParent: true,
      fulfillmentStatus: priorStageUpper || 'CANCELLED',
      cfStatus: (priorStageUpper || 'cancelled').toLowerCase(),
      shiprocketStatus: priorSrUpper || 'CANCELLED'
    };
  }
  if (allDelivered && ['RETURNED', 'REFUNDED'].includes(incomingStateUpper)) {
    return {
      isMultiParcel: siblings.length > 1,
      allDelivered: false,
      fulfillmentStatus: incomingStateUpper,
      cfStatus: incomingStateUpper === 'REFUNDED' ? 'cancelled' : 'shipped',
      shiprocketStatus: incomingStateUpper
    };
  }
  if (allDelivered) {
    return {
      isMultiParcel: siblings.length > 1,
      allDelivered: true,
      fulfillmentStatus: 'DELIVERED',
      cfStatus: 'delivered',
      shiprocketStatus: 'DELIVERED'
    };
  }
  if (allRtoDelivered || allCancelled || allCancelledOrRto) {
    return {
      isMultiParcel: siblings.length > 1,
      allDelivered: false,
      fulfillmentStatus: 'CANCELLED',
      cfStatus: 'cancelled',
      shiprocketStatus: allRtoDelivered ? 'RTO_DELIVERED' : 'CANCELLED'
    };
  }

  // Pick highest active non-delivered progression among incomplete parcels without ever downgrading
  // an already SHIPPED/partially delivered multi-parcel parent back to PROCESSING/ready_to_ship
  const nonDelivered = statuses.filter((st) => !['DELIVERED', 'CANCELLED', 'RTO_DELIVERED'].includes(st));
  const RANK = {
    NEW: 1,
    AWB_ASSIGNED: 2,
    LABEL_GENERATED: 2,
    PICKUP_SCHEDULED: 3,
    SHIPPED: 4,
    IN_TRANSIT: 4,
    OUT_FOR_DELIVERY: 5,
    DELIVERY_FAILED: 5,
    RTO_INITIATED: 6
  };
  let bestSr = nonDelivered[0] || 'IN_TRANSIT';
  let bestRank = RANK[bestSr] || 0;
  for (const st of nonDelivered) {
    const r = RANK[st] || 0;
    if (r >= bestRank) {
      bestRank = r;
      bestSr = st;
    }
  }
  const anyProgressedShipped =
    statuses.some((st) => ['PICKUP_SCHEDULED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED', 'RTO_INITIATED', 'DELIVERED'].includes(st)) ||
    ['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(priorStageUpper) ||
    ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED', 'RTO_INITIATED', 'DELIVERED'].includes(priorSrUpper);
  const keepParentShipped = bestRank >= 2 || anyProgressedShipped;
  return {
    isMultiParcel: siblings.length > 1,
    allDelivered: false,
    fulfillmentStatus: keepParentShipped ? 'SHIPPED' : (isCf ? 'ready_to_ship' : 'PROCESSING'),
    cfStatus: keepParentShipped ? 'shipped' : 'ready_to_ship',
    shiprocketStatus: bestSr
  };
};

/**
 * Inbound Shiprocket Tracking Webhook Core (store-scoped, atomic journal & transactional CAS).
 */
const handleShiprocketWebhookCore = async (payload = {}, storeId = 2, payloadChannelId = null, preloadedSettings = null, preResolvedTarget = null) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const fulfillmentService = require('./fulfillmentService');
  const parsed = parseAndValidateWebhookAliases(payload);
  const {
    srOrderId,
    srShipmentId,
    rawAwb,
    hasDummyAwb,
    awbCode,
    orderNumber,
    currentStatus,
    payloadCompanyId
  } = parsed;
  const courierName = String(payload.courier_name || '').trim();
  const rawChan = payloadChannelId !== null && payloadChannelId !== undefined ? Number(payloadChannelId) : parsed.rawChan;

  if (['TEST', 'PING', 'WEBHOOK_TEST'].includes(currentStatus) || hasDummyAwb || (!srOrderId && !srShipmentId && !orderNumber && !awbCode)) {
    return {
      updated: false,
      ignored: true,
      dummy_awb: hasDummyAwb,
      dummy_awb_ignored: hasDummyAwb,
      reason: hasDummyAwb ? 'dummy_awb_rejected' : 'No matching order identifier in Shiprocket webhook'
    };
  }

  // Load authoritative store settings cleanly before claiming journal or mutating orders
  const effectiveChannels = preloadedSettings || await loadEffectiveWebhookStoreChannels(fulfillmentService);
  const myChan = sId === 1 ? effectiveChannels.chan1 : effectiveChannels.chan2;
  const otherChan = sId === 1 ? effectiveChannels.chan2 : effectiveChannels.chan1;
  const myComp = sId === 1 ? effectiveChannels.comp1 : effectiveChannels.comp2;

  if (payloadCompanyId && myComp && Number(myComp) !== Number(payloadCompanyId)) {
    throw Object.assign(new Error(`Webhook company_id ${payloadCompanyId} mismatches Store ${sId} configured seller ${myComp}.`), {
      statusCode: 403,
      code: 'CONFLICTING_COMPANY_ID',
      outcome: 'conflicting_identifiers'
    });
  }

  if (rawChan) {
    if (otherChan && Number(otherChan) === Number(rawChan)) {
      throw Object.assign(new Error(`Channel ID ${rawChan} belongs to Store ${sId === 1 ? 2 : 1}, rejected on Store ${sId} webhook.`), {
        statusCode: 403,
        outcome: 'conflicting_identifiers'
      });
    }
    const isMyChan = Boolean(myChan && Number(myChan) === Number(rawChan));
    const isHistoricalCandidate = Number(rawChan) === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID && sId === 2;
    if (!isMyChan && !isHistoricalCandidate) {
      throw Object.assign(new Error(`Channel ID ${rawChan} is unknown, unmatched, or not configured for Store ${sId}.`), {
        statusCode: 403,
        code: 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID',
        outcome: 'conflicting_identifiers'
      });
    }
  }

  // Persistent database-level deduplication (fail closed if DB recording fails or in-progress)
  const persistentWh = await fulfillmentService.recordPersistentWebhookEvent({
    storeId: sId,
    channelId: rawChan,
    companyId: payloadCompanyId,
    payload
  });
  if (persistentWh.duplicate) {
    if (persistentWh.outcome === 'quarantined_unknown_ownership') {
      throw Object.assign(new Error('Previously quarantined webhook event has unresolved ownership and cannot be acknowledged.'), {
        statusCode: 422,
        code: 'UNKNOWN_WEBHOOK_OWNERSHIP',
        quarantined: true,
        alreadyFinalized: true,
        outcome: 'quarantined_unknown_ownership'
      });
    }
    const normDup = shiprocketService.normalizeShiprocketTrackingStatus(currentStatus);
    if (persistentWh.outcome === 'ignored_stale') {
      return {
        updated: false,
        duplicate: true,
        stale_downgrade_blocked: true,
        stale_ignored: true,
        persistent: true,
        store_id: sId,
        order_number: orderNumber,
        shipping_state: normDup.shippingState,
        status: normDup.fulfillmentStatus || currentStatus
      };
    }
    return {
      updated: persistentWh.outcome !== 'order_not_found',
      duplicate: true,
      persistent: true,
      store_id: sId,
      order_number: orderNumber,
      shipping_state: normDup.shippingState,
      status: normDup.fulfillmentStatus || currentStatus
    };
  }

  let targetTable = null;
  let orderRow = null;
  let targetShipment = null;
  let isStaleWebhookDowngrade = false;
  let norm = null;
  let mappedStatus = null;
  let priorStageUpper = '';
  let postTxOutcome = null;
  let allowDeliveredWa = true;

  let allowUnboundAdoption = Boolean(preResolvedTarget?.allowUnboundAdoption);

  try {
    const resolvedTarget = preResolvedTarget || await resolveAuthoritativeWebhookTarget({
      candidateStores: [sId],
      orderNumber,
      awbCode,
      srOrderId,
      srShipmentId,
      rawChan,
      payloadCompanyId,
      effectiveChannels
    });
    if (resolvedTarget.found) {
      targetTable = resolvedTarget.table;
      orderRow = resolvedTarget.orderRow;
      targetShipment = resolvedTarget.targetShipment || null;
      allowUnboundAdoption = Boolean(resolvedTarget.allowUnboundAdoption || resolvedTarget.targetShipment);
    }

    if (!orderRow) {
      await fulfillmentService.finalizePersistentWebhookEvent({
        eventId: persistentWh.eventId,
        claimToken: persistentWh.claimToken,
        outcome: 'quarantined_unknown_ownership'
      });
      throw Object.assign(new Error(`Quarantined unknown Store ${sId} webhook target; zero order or parcel mutations performed.`), {
        statusCode: 422,
        code: 'UNKNOWN_WEBHOOK_OWNERSHIP',
        quarantined: true,
        alreadyFinalized: true,
        outcome: 'quarantined_unknown_ownership'
      });
    }

    if (rawChan) {
      const isMyChan = Boolean(myChan && Number(myChan) === Number(rawChan));
      const allowedHistorical = isHistoricalChannel13324889AllowedForTarget({
        rawChan,
        storeId: sId,
        orderRow,
        targetShipment,
        srOrderId,
        awbCode
      });
      if (!isMyChan && !allowedHistorical) {
        throw Object.assign(new Error(`Historical or unknown channel_id ${rawChan} is not permitted for Store ${sId} order ${orderRow.order_number}.`), {
          statusCode: 403,
          code: 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID',
          outcome: 'conflicting_identifiers'
        });
      }
    }

    norm = shiprocketService.normalizeShiprocketTrackingStatus(currentStatus);
    mappedStatus = targetTable === 'custom_forge_orders' ? norm.cfStatus : norm.fulfillmentStatus;
    const opsCols = await tableHasColumns(targetTable, [
      'shiprocket_order_id',
      'shiprocket_shipment_id',
      'awb_code',
      'tracking_no',
      'tracking_number',
      'courier_name',
      'courier',
      'shiprocket_status',
      'shiprocket_channel_id'
    ]);
    const statusCol = targetTable === 'custom_forge_orders' ? 'production_status' : 'fulfillment_status';
    const eventTimeKey = String(payload.current_timestamp || payload.timestamp || payload.etd || '').trim();
    const webhookEventFingerprint = crypto
      .createHash('sha256')
      .update(`${sId}|${orderRow.id}|${targetTable}|${srShipmentId || ''}|${awbCode || rawAwb}|${currentStatus}|${eventTimeKey}`)
      .digest('hex');

    if (!persistentWh.persistent && process.env.NODE_ENV !== 'production' && processedShiprocketWebhooks.has(webhookEventFingerprint)) {
      return {
        updated: true,
        duplicate: true,
        store_id: sId,
        order_number: orderRow.order_number,
        shipping_state: norm.shippingState,
        status: mappedStatus || currentStatus
      };
    }

    const isCfOrder = targetTable === 'custom_forge_orders';

    const runOrderAndShipmentTx = async (dbConn, inRealTx) => {
      const lockSuffix = inRealTx ? ' FOR UPDATE' : '';
      const lockedSelectExtras = [
        opsCols.shiprocket_status ? 'shiprocket_status' : 'NULL AS shiprocket_status',
        opsCols.shiprocket_order_id ? 'shiprocket_order_id' : 'NULL AS shiprocket_order_id',
        opsCols.shiprocket_shipment_id ? 'shiprocket_shipment_id' : 'NULL AS shiprocket_shipment_id',
        opsCols.awb_code ? 'awb_code' : 'NULL AS awb_code',
        opsCols.shiprocket_channel_id ? 'shiprocket_channel_id' : 'NULL AS shiprocket_channel_id'
      ].join(', ');
      const [lockedRows] = await dbConn.execute(
        `SELECT id, order_number, store_id, ${statusCol} AS current_fulfillment_status, ${lockedSelectExtras}
         FROM ${targetTable} WHERE store_id = ? AND id = ? LIMIT 1${lockSuffix}`,
        [sId, orderRow.id]
      );
      if (inRealTx && (!lockedRows || lockedRows.length === 0)) {
        throw Object.assign(new Error(`Order ${orderRow.order_number} vanished under transaction lock.`), {
          statusCode: 409,
          code: 'TARGET_ORDER_VANISHED_UNDER_LOCK',
          outcome: 'conflicting_identifiers'
        });
      }
      const lockedOrd = lockedRows?.[0] || orderRow;

      // Recheck all persisted identity & ownership columns under the locked row
      const hasMultiParcelTarget = Boolean(targetShipment && targetShipment.id);
      if (!hasMultiParcelTarget && lockedRows && lockedRows[0]) {
        if (srOrderId > 0 && lockedOrd.shiprocket_order_id && Number(lockedOrd.shiprocket_order_id) !== srOrderId) {
          throw Object.assign(new Error(`Locked Shiprocket order_id mismatch (${lockedOrd.shiprocket_order_id} vs ${srOrderId}) for order ${orderRow.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (srShipmentId > 0 && lockedOrd.shiprocket_shipment_id && Number(lockedOrd.shiprocket_shipment_id) !== srShipmentId) {
          throw Object.assign(new Error(`Locked Shiprocket shipment_id mismatch (${lockedOrd.shiprocket_shipment_id} vs ${srShipmentId}) for order ${orderRow.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (awbCode && lockedOrd.awb_code && String(lockedOrd.awb_code).trim() !== awbCode) {
          throw Object.assign(new Error(`Locked AWB mismatch (${lockedOrd.awb_code} vs ${awbCode}) for order ${orderRow.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
        if (rawChan && lockedOrd.shiprocket_channel_id && Number(lockedOrd.shiprocket_channel_id) !== Number(rawChan)) {
          throw Object.assign(new Error(`Locked channel_id mismatch (${lockedOrd.shiprocket_channel_id} vs ${rawChan}) for order ${orderRow.order_number}.`), {
            statusCode: 409,
            outcome: 'conflicting_identifiers'
          });
        }
      }

      priorStageUpper = String(lockedOrd.current_fulfillment_status || lockedOrd.fulfillment_status || lockedOrd.production_status || '').trim().toUpperCase();
      const priorSrUpper = String(lockedOrd.shiprocket_status || '').trim().toUpperCase();
      const incomingStateUpper = norm.shippingState ? norm.shippingState.toUpperCase() : '';
      const existingStageRank = Math.max(
        WEBHOOK_STAGE_RANK[priorStageUpper] || 0,
        WEBHOOK_STAGE_RANK[priorSrUpper] || 0
      );
      const incomingStageRank = WEBHOOK_STAGE_RANK[incomingStateUpper] || WEBHOOK_STAGE_RANK[String(mappedStatus || '').toUpperCase()] || 0;
      const terminalNonDeliveredParent =
        ['CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(priorStageUpper) ||
        ['CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(priorSrUpper);
      if (terminalNonDeliveredParent) {
        allowDeliveredWa = false;
        const allowPostTerminalRefundOrReturn =
          (['RETURNED', 'REFUNDED'].includes(priorStageUpper) && incomingStateUpper === 'REFUNDED');
        if (!allowPostTerminalRefundOrReturn) {
          return { staleBlocked: true };
        }
      }

      const isTerminalStage =
        ['DELIVERED', 'CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(priorStageUpper) ||
        ['DELIVERED', 'CANCELLED', 'CANCELED', 'RTO_DELIVERED'].includes(priorSrUpper);
      const allowedTerminalFollowups = priorStageUpper === 'DELIVERED' || priorSrUpper === 'DELIVERED'
        ? new Set(['DELIVERED', 'RETURNED', 'REFUNDED'])
        : new Set(['DELIVERED', 'RTO_DELIVERED', 'CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED']);
      const staleOrder =
        (isTerminalStage && incomingStateUpper && !allowedTerminalFollowups.has(incomingStateUpper)) ||
        (existingStageRank > 0 && incomingStageRank > 0 && incomingStageRank < existingStageRank);

      let lockedSiblings = [];
      if (hasMultiParcelTarget && inRealTx) {
        const [sibRows] = await dbConn.execute(
          `SELECT id, parcel_index, shipment_status FROM fulfillment_shipments
           WHERE store_id = ? AND order_id = ? AND is_custom_forge = ?
           ORDER BY id ASC FOR UPDATE`,
          [sId, orderRow.id, isCfOrder ? 1 : 0]
        );
        lockedSiblings = Array.isArray(sibRows) ? sibRows : [];
        if (!lockedSiblings.some((s) => Number(s.id) === Number(targetShipment.id))) {
          throw Object.assign(new Error(`Target shipment ${targetShipment.id} vanished under lock.`), {
            statusCode: 409,
            code: 'TARGET_SHIPMENT_VANISHED_UNDER_LOCK',
            outcome: 'conflicting_identifiers'
          });
        }
      }

      // Independent parcel progression: never apply another sibling's or parent order's rank
      // to suppress a sibling parcel in multi-parcel shipments
      const syncRes = await fulfillmentService.syncWebhookStatusToShipments({
        storeId: sId,
        payload,
        isStaleDowngrade: hasMultiParcelTarget ? false : staleOrder,
        targetShipmentId: targetShipment?.id || null,
        txConn: inRealTx ? dbConn : null
      });
      if (syncRes?.dummy_awb_rejected) {
        throw Object.assign(new Error('Dummy AWB rejected during shipment synchronization.'), {
          statusCode: 400,
          outcome: 'dummy_awb_rejected'
        });
      }
      if (syncRes?.conflicting_identifiers || syncRes?.ambiguous_parcel || syncRes?.target_vanished || syncRes?.error) {
        throw Object.assign(new Error(syncRes.reason || syncRes.error || 'Shipment synchronization conflict during webhook.'), {
          statusCode: 409,
          code: syncRes?.target_vanished ? 'TARGET_SHIPMENT_VANISHED_UNDER_LOCK' : 'CONFLICTING_SHIPMENT_SYNC',
          outcome: 'conflicting_identifiers'
        });
      }
      if (syncRes?.stale_downgrade_blocked) {
        return { staleBlocked: true };
      }
      if (hasMultiParcelTarget && !syncRes?.synced) {
        throw Object.assign(new Error(`Target shipment ${targetShipment.id} failed to sync safely.`), {
          statusCode: 409,
          code: 'SHIPMENT_SYNC_FAILED',
          outcome: 'conflicting_identifiers'
        });
      }

      let effectiveMappedStatus = mappedStatus;
      let effectiveSrState = norm.shippingState ? norm.shippingState.toUpperCase() : null;
      let useRankGuard = true;

      if (hasMultiParcelTarget && lockedSiblings.length > 1) {
        const updatedSiblings = lockedSiblings.map((sb) => (
          Number(sb.id) === Number(targetShipment.id)
            ? { ...sb, shipment_status: syncRes.updatedShipmentStatus || sb.shipment_status }
            : sb
        ));
        const agg = aggregateMultiParcelOrderStatus(updatedSiblings, priorStageUpper, priorSrUpper, incomingStateUpper, isCfOrder);
        if (agg.blockedByTerminalParent) {
          allowDeliveredWa = false;
          return { staleBlocked: true };
        }
        effectiveMappedStatus = isCfOrder ? agg.cfStatus : agg.fulfillmentStatus;
        effectiveSrState = agg.shiprocketStatus;
        allowDeliveredWa = agg.allDelivered;
        useRankGuard = false;
      } else if (!hasMultiParcelTarget && staleOrder) {
        return { staleBlocked: true };
      }

      const whUpdates = [];
      const whParams = [];
      if (opsCols.shiprocket_order_id && srOrderId > 0 && allowUnboundAdoption) {
        whUpdates.push('shiprocket_order_id = COALESCE(shiprocket_order_id, ?)');
        whParams.push(srOrderId);
      }
      if (opsCols.shiprocket_shipment_id && srShipmentId > 0 && allowUnboundAdoption) {
        whUpdates.push('shiprocket_shipment_id = COALESCE(shiprocket_shipment_id, ?)');
        whParams.push(srShipmentId);
      }
      if (opsCols.awb_code && allowUnboundAdoption) {
        whUpdates.push("awb_code = COALESCE(NULLIF(awb_code, ''), NULLIF(?, ''))");
        whParams.push(awbCode);
      }
      if (opsCols.tracking_no && allowUnboundAdoption) {
        whUpdates.push("tracking_no = COALESCE(NULLIF(tracking_no, ''), NULLIF(?, ''))");
        whParams.push(awbCode);
      }
      if (opsCols.tracking_number && allowUnboundAdoption) {
        whUpdates.push("tracking_number = COALESCE(NULLIF(tracking_number, ''), NULLIF(?, ''))");
        whParams.push(awbCode);
      }
      if (opsCols.courier_name) {
        whUpdates.push("courier_name = COALESCE(NULLIF(?, ''), courier_name)");
        whParams.push(courierName);
      }
      if (opsCols.courier) {
        whUpdates.push("courier = COALESCE(NULLIF(?, ''), courier)");
        whParams.push(courierName);
      }
      if (opsCols.shiprocket_status && effectiveSrState) {
        whUpdates.push('shiprocket_status = ?');
        whParams.push(effectiveSrState);
      }
      if (effectiveMappedStatus) {
        whUpdates.push(`${statusCol} = ?`);
        whParams.push(effectiveMappedStatus);
      }

      if (whUpdates.length > 0) {
        const allowOverwriteDelivered = !terminalNonDeliveredParent && (
          ['RETURNED', 'REFUNDED', 'RTO_DELIVERED', 'CANCELLED', 'CANCELED'].includes(incomingStateUpper) ||
          (hasMultiParcelTarget && lockedSiblings.length > 1 && priorStageUpper !== 'DELIVERED')
        );
        const extraWhere = !allowOverwriteDelivered
          ? ` AND UPPER(COALESCE(${statusCol}, '')) NOT IN ('DELIVERED', 'CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED')`
          : ` AND UPPER(COALESCE(${statusCol}, '')) NOT IN ('CANCELLED', 'CANCELED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED')`;
        let rankGuardSql = '';
        const finalParams = [...whParams];
        if (useRankGuard && incomingStageRank > 0 && !['RETURNED', 'REFUNDED', 'RTO_DELIVERED', 'CANCELLED', 'CANCELED'].includes(incomingStateUpper)) {
          rankGuardSql = ` AND ${buildOrderStageRankSql(statusCol, opsCols.shiprocket_status)} <= ?`;
          finalParams.push(incomingStageRank);
        }
        finalParams.push(orderRow.id, sId);
        const [updRes] = await dbConn.execute(
          `UPDATE ${targetTable} SET ${whUpdates.join(', ')} WHERE 1=1${extraWhere}${rankGuardSql} AND id = ? AND store_id = ?`,
          finalParams
        );
        if (inRealTx && (!updRes || Number(updRes.affectedRows || 0) === 0)) {
          return { staleBlocked: true };
        }
      }

      const milestoneNote = `Courier update: ${currentStatus || norm.shippingState}${awbCode ? ` (AWB: ${awbCode})` : ''}`;
      const historyTable = isCfOrder ? 'custom_forge_order_status_history' : 'order_status_history';
      let dupHist = [];
      try {
        const [dupRows] = await dbConn.execute(
          `SELECT id FROM ${historyTable} WHERE order_id = ? AND changed_by = 'Shiprocket Webhook' AND note = ? LIMIT 1`,
          [orderRow.id, milestoneNote]
        );
        dupHist = dupRows || [];
      } catch (dupErr) {
        if (dupErr?.code !== 'ER_NO_SUCH_TABLE') throw dupErr;
      }
      if (!dupHist || dupHist.length === 0) {
        if (isCfOrder) {
          await dbConn.execute(
            'INSERT INTO custom_forge_order_status_history (order_id, new_status, note, changed_by, created_at) VALUES (?, ?, ?, ?, NOW())',
            [orderRow.id, effectiveMappedStatus || 'shipped', milestoneNote, 'Shiprocket Webhook']
          );
        } else {
          await dbConn.execute(
            'INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, ?, ?, ?, NOW())',
            [orderRow.id, effectiveMappedStatus || 'SHIPPED', 'Shiprocket Webhook', milestoneNote]
          );
        }
      }

      if (inRealTx && persistentWh?.eventId) {
        await fulfillmentService.finalizePersistentWebhookEvent({
          eventId: persistentWh.eventId,
          claimToken: persistentWh.claimToken,
          outcome: 'processed',
          txConn: dbConn
        });
      }
      return { staleBlocked: false, effectiveMappedStatus, effectiveSrState };
    };

    let connection = null;
    let usePoolFallback = false;
    try {
      connection = await pool.getConnection();
    } catch (connErr) {
      const connRootCode = connErr?.code || connErr?.errors?.[0]?.code || '';
      if (process.env.NODE_ENV === 'production' || !['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(connRootCode)) {
        throw connErr;
      }
      usePoolFallback = true;
    }

    if (usePoolFallback) {
      postTxOutcome = await runOrderAndShipmentTx(pool, false);
      if (!postTxOutcome.staleBlocked && persistentWh?.eventId) {
        await fulfillmentService.finalizePersistentWebhookEvent({
          eventId: persistentWh.eventId,
          claimToken: persistentWh.claimToken,
          outcome: 'processed'
        });
      }
    } else {
      try {
        await connection.beginTransaction();
        postTxOutcome = await runOrderAndShipmentTx(connection, true);
        if (postTxOutcome.staleBlocked) {
          await connection.rollback();
        } else {
          await connection.commit();
        }
      } catch (txErr) {
        await connection.rollback().catch(() => {});
        throw txErr;
      } finally {
        if (connection) connection.release();
      }
    }

    if (postTxOutcome?.staleBlocked) {
      isStaleWebhookDowngrade = true;
      await fulfillmentService.finalizePersistentWebhookEvent({
        eventId: persistentWh.eventId,
        claimToken: persistentWh.claimToken,
        outcome: 'ignored_stale'
      });
      return {
        updated: false,
        stale_downgrade_blocked: true,
        stale_ignored: true,
        store_id: sId,
        order_number: orderRow.order_number,
        shipping_state: norm.shippingState,
        status: priorStageUpper || mappedStatus || currentStatus
      };
    }

    if (processedShiprocketWebhooks.size >= MAX_SHIPROCKET_WH_CACHE) {
      const oldestKey = processedShiprocketWebhooks.keys().next().value;
      processedShiprocketWebhooks.delete(oldestKey);
    }
    processedShiprocketWebhooks.set(webhookEventFingerprint, Date.now());
  } catch (whErr) {
    if (persistentWh?.eventId && !whErr?.alreadyFinalized && whErr?.code !== 'WEBHOOK_FINALIZE_LEASE_LOST') {
      await fulfillmentService.finalizePersistentWebhookEvent({
        eventId: persistentWh.eventId,
        claimToken: persistentWh.claimToken,
        outcome: whErr?.outcome || 'failed'
      }).catch(() => {});
    }
    throw whErr;
  }

  // Trigger Store-scoped WhatsApp milestone update non-blocking (Store 1 & Store 2 strictly isolated)
  (async () => {
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      const isCf = targetTable === 'custom_forge_orders';
      let hydratedOrder = null;
      if (isCf) {
        hydratedOrder = await customForgeService.getCustomForgeOrderByIdInternal(orderRow.id).catch(() => null);
      } else {
        const orderService = require('./orderService');
        hydratedOrder = await orderService.getOrderById(orderRow.id, sId).catch(() => null);
      }
      const targetOrder = hydratedOrder || orderRow;
      if (isStaleWebhookDowngrade && !targetOrder.fulfillment_status && !targetOrder.production_status && priorStageUpper) {
        if (isCf) targetOrder.production_status = priorStageUpper.toLowerCase();
        else targetOrder.fulfillment_status = priorStageUpper;
      }
      const trackUrl = awbCode ? `https://shiprocket.co/tracking/${encodeURIComponent(awbCode)}` : undefined;
      if (norm.shippingState === 'out_for_delivery' && awbCode) {
        const ofdExtra = {
          courier: courierName,
          tracking_no: awbCode,
          tracking_url: trackUrl
        };
        if (payload.etd) {
          ofdExtra.etd = payload.etd;
          ofdExtra.expected_delivery = payload.etd;
          if (typeof whatsappNotificationService.markCarrierOfdPayload === 'function') {
            whatsappNotificationService.markCarrierOfdPayload(ofdExtra);
          }
        }
        await whatsappNotificationService.notifyOutForDelivery({
          order: targetOrder,
          orderId: orderRow.id,
          storeId: sId,
          isCustomForge: isCf,
          extraData: ofdExtra
        });
      } else if (norm.shippingState === 'delivered' && allowDeliveredWa) {
        await whatsappNotificationService.notifyOrderDelivered({
          order: targetOrder,
          orderId: orderRow.id,
          storeId: sId,
          isCustomForge: isCf,
          deliveryDate: payload.current_timestamp || payload.delivered_date || payload.delivered_at || payload.timestamp || targetOrder.delivered_at || null
        });
      } else if (norm.shippingState === 'in_transit' && awbCode) {
        await whatsappNotificationService.notifyShippingUpdate({
          order: targetOrder,
          orderId: orderRow.id,
          storeId: sId,
          isCustomForge: isCf,
          trackingInfo: { courier: courierName, tracking_no: awbCode, tracking_url: trackUrl }
        });
      }
    } catch (waErr) {
      console.warn(`[WhatsApp Shiprocket Webhook Error] Store ${sId} Order ${orderRow.order_number}:`, waErr.message);
    }
  })();

  return {
    updated: true,
    store_id: sId,
    channel_id: rawChan || null,
    order_number: orderRow.order_number,
    shipping_state: norm.shippingState,
    status: postTxOutcome?.effectiveMappedStatus || mappedStatus || currentStatus,
    shiprocket_status: postTxOutcome?.effectiveSrState || (norm.shippingState ? norm.shippingState.toUpperCase() : null),
    delivered_notification_suppressed: norm.shippingState === 'delivered' && !allowDeliveredWa,
    awb_code: awbCode || null,
    dummy_awb_ignored: hasDummyAwb
  };
};

const handleShiprocketWebhook = async (payload = {}, headerToken = '', storeId = 2) => {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (!shiprocketService.verifyWebhookToken(headerToken, sId)) {
    throw Object.assign(new Error('Invalid Shiprocket webhook token.'), { statusCode: 401 });
  }
  return handleShiprocketWebhookCore(payload, sId, null);
};

/**
 * Neutral Shared Logistics Webhook Handler (POST /api/logistics/webhook)
 */
const handleNeutralLogisticsWebhook = async (payload = {}, headerToken = '') => {
  const auth = shiprocketService.verifyNeutralWebhookToken(headerToken);
  if (!auth.valid) {
    throw Object.assign(new Error('Invalid logistics webhook token.'), { statusCode: 401 });
  }

  const {
    srOrderId,
    srShipmentId,
    hasDummyAwb,
    awbCode,
    orderNumber,
    currentStatus,
    rawChan,
    payloadCompanyId
  } = parseAndValidateWebhookAliases(payload);

  if (['TEST', 'PING', 'WEBHOOK_TEST'].includes(currentStatus) || hasDummyAwb || (!srOrderId && !srShipmentId && !orderNumber && !awbCode)) {
    return {
      updated: false,
      ignored: true,
      dummy_awb: hasDummyAwb,
      dummy_awb_ignored: hasDummyAwb,
      reason: hasDummyAwb ? 'dummy_awb_rejected' : 'No matching order identifier in logistics webhook'
    };
  }

  const fulfillmentService = require('./fulfillmentService');
  const effectiveChannels = await loadEffectiveWebhookStoreChannels(fulfillmentService);
  const { chan1, chan2 } = effectiveChannels;

  let channelStoreId = null;
  let isHistoricalCandidate = false;
  if (rawChan) {
    if (chan1 && Number(chan1) === rawChan) channelStoreId = 1;
    else if (chan2 && Number(chan2) === rawChan) channelStoreId = 2;
    else if (Number(rawChan) === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID) {
      isHistoricalCandidate = true;
    } else {
      throw Object.assign(new Error(`Channel ID ${rawChan} is unknown, unmatched, or not configured for either store.`), {
        statusCode: 403,
        code: 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID',
        outcome: 'conflicting_identifiers'
      });
    }
  }

  const resolvedTarget = await resolveAuthoritativeWebhookTarget({
    candidateStores: [1, 2],
    orderNumber,
    awbCode,
    srOrderId,
    srShipmentId,
    rawChan,
    payloadCompanyId,
    effectiveChannels
  });

  let resolvedStoreId = null;
  if (resolvedTarget.found) {
    resolvedStoreId = resolvedTarget.storeId;
    if (channelStoreId && channelStoreId !== resolvedStoreId) {
      throw Object.assign(new Error(`Channel ID ${rawChan} belongs to Store ${channelStoreId}, conflicting with Store ${resolvedStoreId} order.`), {
        statusCode: 403,
        outcome: 'conflicting_identifiers'
      });
    }
    if (isHistoricalCandidate && !isHistoricalChannel13324889AllowedForTarget({
      rawChan,
      storeId: resolvedStoreId,
      orderRow: resolvedTarget.orderRow,
      targetShipment: resolvedTarget.targetShipment,
      srOrderId,
      awbCode
    })) {
      throw Object.assign(new Error(`Historical default channel ${rawChan} is not authorized for order ${resolvedTarget.orderRow?.order_number || orderNumber}.`), {
        statusCode: 403,
        code: 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID',
        outcome: 'conflicting_identifiers'
      });
    }
  } else if (channelStoreId) {
    resolvedStoreId = channelStoreId;
    const expectedComp = resolvedStoreId === 1 ? effectiveChannels.comp1 : effectiveChannels.comp2;
    if (payloadCompanyId && expectedComp && Number(expectedComp) !== Number(payloadCompanyId)) {
      throw Object.assign(new Error(`Webhook company_id ${payloadCompanyId} mismatches Store ${resolvedStoreId} seller ${expectedComp}.`), {
        statusCode: 403,
        code: 'CONFLICTING_COMPANY_ID',
        outcome: 'conflicting_identifiers'
      });
    }
  } else if (isHistoricalCandidate) {
    throw Object.assign(new Error(`Historical default channel ${rawChan} cannot be processed without an exact matching historical shipment/order.`), {
      statusCode: 403,
      code: 'UNKNOWN_OR_UNCONFIGURED_CHANNEL_ID',
      outcome: 'conflicting_identifiers'
    });
  } else {
    // Unknown ownership across Store 1 & Store 2: quarantine with zero order/parcel mutations, do NOT ACK as valid
    const journalStoreId = auth.matchedStoreIds[0] || 2;
    const unknownWh = await fulfillmentService.recordPersistentWebhookEvent({
      storeId: journalStoreId,
      channelId: rawChan,
      companyId: payloadCompanyId,
      payload
    });
    if (!unknownWh.duplicate && unknownWh.eventId) {
      await fulfillmentService.finalizePersistentWebhookEvent({
        eventId: unknownWh.eventId,
        claimToken: unknownWh.claimToken,
        outcome: 'quarantined_unknown_ownership'
      });
    }
    throw Object.assign(new Error('Webhook target ownership could not be resolved; quarantined without mutating orders or parcels.'), {
      statusCode: 422,
      code: 'UNKNOWN_WEBHOOK_OWNERSHIP',
      quarantined: true
    });
  }

  if (!auth.matchedStoreIds.includes(resolvedStoreId)) {
    throw Object.assign(new Error(`Logistics webhook token is not authorized for Store ${resolvedStoreId}.`), { statusCode: 401 });
  }

  return handleShiprocketWebhookCore(payload, resolvedStoreId, rawChan, effectiveChannels, resolvedTarget);
};

/**
 * Retrieve single Store 2 order confirmation details safely using either Firebase UID
 * ownership OR short-lived HMAC-signed guest_order_token (never exposes PII across customers).
 */
const getCheckoutConfirmationOrder = async ({ orderNumber, firebaseUser = null, guestOrderToken = null } = {}) => {
  const cleanOrderNum = String(orderNumber || '').trim();
  if (!cleanOrderNum) {
    throw Object.assign(new Error('Order number is required.'), { statusCode: 400 });
  }

  const isCf = cleanOrderNum.startsWith('CF-');
  const table = isCf ? 'custom_forge_orders' : 'orders';
  const [rows] = await pool.execute(
    `SELECT * FROM ${table} WHERE order_number = ? AND store_id = 2 LIMIT 1`,
    [cleanOrderNum]
  );
  if (!rows || rows.length === 0) {
    return null;
  }
  const order = rows[0];

  // Access check: verified owner OR valid short-lived guest order token
  if (firebaseUser?.uid) {
    const [uRows] = await pool.execute('SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUser.uid]);
    const userId = uRows?.[0]?.id;
    const userEmail = String(firebaseUser.email || uRows?.[0]?.email || '').trim().toLowerCase();
    const orderEmail = String(order.customer_email || '').trim().toLowerCase();
    const ownsById = userId && Number(order.customer_id) === Number(userId);
    const ownsByEmail = firebaseUser.emailVerified && userEmail && orderEmail && userEmail === orderEmail;
    if (!ownsById && !ownsByEmail) {
      throw Object.assign(new Error('Access denied for this order.'), { statusCode: 403 });
    }
  } else {
    const verifiedToken = verifyGuestOrderToken(guestOrderToken);
    if (!verifiedToken || String(verifiedToken.onum) !== String(order.order_number) || Number(verifiedToken.oid) !== Number(order.id)) {
      throw Object.assign(new Error('Valid sign-in or order confirmation token is required.'), { statusCode: 401 });
    }
  }

  let items = [];
  if (isCf) {
    const [cfItems] = await pool.execute(
      `SELECT i.*, p.hero_image_url, c.custom_mode_enabled, c.customer_name AS c_name, c.customer_designation AS c_desig,
              c.second_customer_name AS c_sec_name, c.second_customer_designation AS c_sec_desig,
              c.nameplate_material AS c_mat
       FROM custom_forge_order_items i
       LEFT JOIN custom_forge_products p ON i.product_id = p.id
       LEFT JOIN custom_forge_order_customizations c ON c.order_item_id = i.id
       WHERE i.order_id = ?`,
      [order.id]
    );
    items = (cfItems || []).map((it) => {
      const resolvedImage = customForgeService.resolveCustomForgeProductImage(it, it.hero_image_url);
      return {
        id: it.id,
        name: it.product_name_snapshot || 'Lady Justice',
        product_name: it.product_name_snapshot || 'Lady Justice',
        sku: it.variant_sku_snapshot || '',
        edition: it.size_label_snapshot,
        size_label: it.size_label_snapshot,
        quantity: it.quantity || 1,
        price: Math.round((parseInt(it.unit_price, 10) || 0) / 100),
        total_price: Math.round((parseInt(it.total_price, 10) || 0) / 100),
        img: resolvedImage,
        product_image: resolvedImage,
        image_url: resolvedImage,
        nameplate_material: it.c_mat || '',
        customization: it.custom_mode_enabled
          ? {
              custom_mode_enabled: true,
              name: it.c_name,
              designation: it.c_desig,
              second_name: it.c_sec_name,
              second_designation: it.c_sec_desig,
              material: it.c_mat
            }
          : null
      };
    });
  } else {
    const oiCols = await tableHasColumns('order_items', ['marshans_product_id'], pool);
    const [retItems] = await pool.execute(
      `SELECT oi.*,
              COALESCE(
                ${oiCols.marshans_product_id ? '(SELECT image_url FROM marshans_product_images WHERE product_id = oi.marshans_product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),' : ''}
                (SELECT image_url FROM product_images WHERE product_id = oi.product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),
                NULL
              ) AS product_image
       FROM order_items oi
       WHERE oi.order_id = ?`,
      [order.id]
    );
    items = (retItems || []).map((it) => {
      const resolvedImage = it.product_image || it.img || it.image_url || customForgeService.resolveCustomForgeProductImage(it);
      return {
        id: it.id,
        name: it.product_name,
        product_name: it.product_name,
        sku: it.sku || '',
        quantity: it.quantity || 1,
        price: Math.round((parseInt(it.unit_price, 10) || 0) / 100),
        total_price: Math.round((parseInt(it.total_price, 10) || 0) / 100),
        img: resolvedImage,
        product_image: resolvedImage,
        image_url: resolvedImage
      };
    });
  }

  return {
    id: order.id,
    order_number: order.order_number,
    is_custom_forge: isCf,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    fulfillment_status: isCf ? order.production_status : order.fulfillment_status,
    subtotal_rupees: Math.round((parseInt(order.subtotal, 10) || 0) / 100),
    discount_rupees: Math.round((parseInt(order.discount_total, 10) || 0) / 100),
    shipping_charge_rupees: Math.round((parseInt(order.shipping_charge, 10) || 0) / 100),
    cod_fee_rupees: Math.round((parseInt(order.cod_fee, 10) || 0) / 100),
    total_price_rupees: Math.round((parseInt(order.total_price, 10) || 0) / 100),
    coupon_code: order.coupon_code || '',
    customer_name: order.customer_name,
    customer_email: order.customer_email,
    customer_phone: order.customer_phone,
    shipping_address: safeJsonParse(order.shipping_address, {}),
    courier_name: order.courier_name || order.courier || null,
    awb_code: order.awb_code || order.tracking_no || null,
    shiprocket_status: order.shiprocket_status || null,
    pickup_status: order.pickup_status || null,
    pickup_scheduled_date: order.pickup_scheduled_date || order.ship_date || null,
    refund_status: order.refund_status || null,
    refund_id: order.refund_id || null,
    refund_amount_rupees: order.refund_amount ? Math.round(Number(order.refund_amount) / 100) : 0,
    track_url: (order.awb_code || order.tracking_no)
      ? `https://shiprocket.co/tracking/${encodeURIComponent(String(order.awb_code || order.tracking_no).trim())}`
      : null,
    created_at: order.created_at,
    items
  };
};

/**
 * Guest & Public Store 2 Order Tracking Verification (never exposes admin notes, courier cost, or another customer's PII).
 * Verifies ownership via either HMAC guest_order_token OR matching buyer email / last 10 phone digits.
 */
const trackStore2GuestOrder = async ({ orderNumber, guestOrderToken = null, firebaseUser = null } = {}) => {
  const cleanOrderNum = String(orderNumber || '').trim().toUpperCase();
  if (!cleanOrderNum) {
    throw Object.assign(new Error('Order number is required.'), { statusCode: 400 });
  }

  const isCf = cleanOrderNum.startsWith('CF-');
  const table = isCf ? 'custom_forge_orders' : 'orders';
  const [rows] = await pool.execute(
    `SELECT * FROM ${table} WHERE UPPER(order_number) = ? AND store_id = 2 LIMIT 1`,
    [cleanOrderNum]
  );
  if (!rows || rows.length === 0) {
    return null;
  }
  const order = rows[0];

  const verifiedToken = verifyGuestOrderToken(guestOrderToken);
  const tokenOk = Boolean(verifiedToken && String(verifiedToken.onum).toUpperCase() === cleanOrderNum && Number(verifiedToken.oid) === Number(order.id));
  let firebaseOwnerOk = false;
  if (!tokenOk && firebaseUser && firebaseUser.uid) {
    const [uRows] = await pool.execute('SELECT id FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUser.uid]).catch(() => [[]]);
    if (uRows && uRows[0] && Number(uRows[0].id) === Number(order.customer_id)) {
      firebaseOwnerOk = true;
    }
  }

  if (!tokenOk && !firebaseOwnerOk) {
    throw Object.assign(
      new Error('Verified guest order token or customer account sign-in is required to view order tracking details.'),
      { statusCode: 403 }
    );
  }

  // Timeline
  let timeline = [];
  if (isCf) {
    const [hRows] = await pool.execute(
      'SELECT new_status AS status, note, created_at FROM custom_forge_order_status_history WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );
    timeline = hRows || [];
  } else {
    const [hRows] = await pool.execute(
      'SELECT status, note, created_at FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC',
      [order.id]
    );
    timeline = hRows || [];
  }

  const awb = order.awb_code || order.tracking_no || null;
  const courier = order.courier_name || order.courier || null;
  let activities = [];
  let liveTrackUrl = awb ? `https://shiprocket.co/tracking/${encodeURIComponent(String(awb).trim())}` : null;
  let liveCurrentStatus = order.shiprocket_status || (isCf ? order.production_status : order.fulfillment_status);
  let pickupDate = order.pickup_scheduled_date || order.ship_date || null;
  let deliveredDate = null;

  if (awb && shiprocketService.getShiprocketConfig().configured) {
    try {
      const srRes = await shiprocketService.trackByAwb(awb);
      const td = srRes?.data?.tracking_data || srRes?.data || {};
      const track = Array.isArray(td.shipment_track) ? td.shipment_track[0] : (td.shipment_track || {});
      if (Array.isArray(td.shipment_track_activities)) activities = td.shipment_track_activities;
      if (td.track_url) liveTrackUrl = td.track_url;
      if (track?.current_status) liveCurrentStatus = track.current_status;
      if (track?.pickup_date) pickupDate = track.pickup_date;
      if (track?.delivered_date) deliveredDate = track.delivered_date;
    } catch (_) {}
  }

  const isCod = String(order.payment_method || '').toUpperCase() === 'COD';
  const addr = safeJsonParse(order.shipping_address, {});

  return {
    id: order.id,
    order_number: order.order_number,
    is_custom_forge: isCf,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    fulfillment_status: isCf ? order.production_status : order.fulfillment_status,
    shiprocket_status: order.shiprocket_status || null,
    current_status: liveCurrentStatus,
    subtotal_rupees: Math.round((parseInt(order.subtotal, 10) || 0) / 100),
    discount_rupees: Math.round((parseInt(order.discount_total, 10) || 0) / 100),
    shipping_charge_rupees: Math.round((parseInt(order.shipping_charge, 10) || 0) / 100),
    cod_fee_rupees: isCod ? Math.round((parseInt(order.cod_fee, 10) || 0) / 100) : 0,
    total_price_rupees: Math.round((parseInt(order.total_price, 10) || 0) / 100),
    coupon_code: order.coupon_code || null,
    refund_status: order.refund_status || null,
    refund_id: order.refund_id || null,
    refund_amount_rupees: order.refund_amount ? Math.round(Number(order.refund_amount) / 100) : 0,
    courier,
    tracking_no: awb,
    track_url: liveTrackUrl,
    pickup_date: pickupDate,
    delivered_date: deliveredDate,
    shipping_city: addr?.city || null,
    shipping_state: addr?.state || null,
    shipping_pincode: addr?.pincode || addr?.postal_code || null,
    created_at: order.created_at,
    timeline,
    activities
  };
};

/**
 * Guest & Authenticated Store 2 WhatsApp Opt-Out by Verified Authorization ONLY.
 * Requires either a cryptographically signed, unexpired HMAC guestOrderToken
 * OR an authenticated Firebase session matching order.customer_id.
 * Never permits unauthenticated order_number + phone/email alone to trigger phone-wide opt-out.
 */
const optOutStore2GuestOrder = async ({ orderNumber, guestOrderToken = null, firebaseUser = null } = {}) => {
  const cleanOrderNum = String(orderNumber || '').trim().toUpperCase();
  if (!cleanOrderNum) {
    throw Object.assign(new Error('Order number is required.'), { statusCode: 400 });
  }

  const verifiedToken = verifyGuestOrderToken(guestOrderToken);
  const tokenClaimsMatchNum = Boolean(
    verifiedToken &&
    String(verifiedToken.onum || '').toUpperCase() === cleanOrderNum &&
    Number(verifiedToken.oid) > 0
  );

  if (!tokenClaimsMatchNum && !(firebaseUser && firebaseUser.uid)) {
    throw Object.assign(
      new Error('Verified guest order token or customer authentication is required to opt out.'),
      { statusCode: 403 }
    );
  }

  const isCf = cleanOrderNum.startsWith('CF-');
  const table = isCf ? 'custom_forge_orders' : 'orders';
  const [rows] = await pool.execute(
    `SELECT * FROM ${table} WHERE UPPER(order_number) = ? AND store_id = 2 LIMIT 1`,
    [cleanOrderNum]
  );
  if (!rows || rows.length === 0) {
    return null;
  }
  const order = rows[0];

  const tokenOk = Boolean(tokenClaimsMatchNum && Number(verifiedToken.oid) === Number(order.id));
  let firebaseOwnerOk = false;
  if (firebaseUser && firebaseUser.uid) {
    const [uRows] = await pool.execute('SELECT id FROM users WHERE firebase_uid = ? LIMIT 1', [firebaseUser.uid]);
    if (uRows && uRows.length > 0 && Number(uRows[0].id) === Number(order.customer_id)) {
      firebaseOwnerOk = true;
    }
  }

  if (!tokenOk && !firebaseOwnerOk) {
    throw Object.assign(
      new Error('Verified guest order token or owning customer authentication is required to opt out.'),
      { statusCode: 403 }
    );
  }

  const addr = safeJsonParse(order.shipping_address, {});
  const targetPhone = order.whatsapp_consent_phone || order.customer_phone || addr?.phone;
  const optOutRes = await whatsappConsentService.recordOptOut({
    phone: targetPhone,
    source: 'customer_guest_optout',
    customerId: order.customer_id,
    orderId: order.id,
    isCustomForge: isCf
  });

  if (!optOutRes.ok) {
    throw Object.assign(new Error('Unable to record opt-out preference for this order phone number.'), { statusCode: 400 });
  }

  return {
    order_number: order.order_number,
    opted_out: true,
    outcome: optOutRes.outcome,
    masked_phone: optOutRes.phone ? `${optOutRes.phone.slice(0, 4)}****${optOutRes.phone.slice(-2)}` : null
  };
};

module.exports = {
  clearSchemaCache,
  getStore2CodPolicy,
  getStore2CustomerTariff,
  computeShippingSubsidy,
  signGuestOrderToken,
  verifyGuestOrderToken,
  resolveCheckoutCustomer,
  resolveStore2ItemsSnapshot,
  resolveQuoteMetadataFromPayload,
  resolveStore2DeliveryQuote,
  validateOrderForShiprocketDispatch,
  reconcileRemoteShiprocketOrder,
  createMagicCheckoutSession,
  getMagicPromotions,
  applyMagicPromotion,
  getMagicShippingInfo,
  createStore2DirectOrder,
  initiateStore2DirectPayment,
  verifyStore2DirectPayment,
  finalizeMagicCheckoutOrder,
  syncOrderToShiprocket,
  assignShiprocketAwbForOrder,
  scheduleShiprocketPickupForOrder,
  generateShiprocketLabelForOrder,
  generateShiprocketManifestForOrder,
  cancelShiprocketForOrder,
  reconcileShiprocketTrackingForOrder,
  resolveAuthoritativeWebhookTarget,
  handleShiprocketWebhook,
  handleNeutralLogisticsWebhook,
  getCheckoutConfirmationOrder,
  trackStore2GuestOrder,
  optOutStore2GuestOrder
};
