const { pool } = require('../config/database');
const couponService = require('./couponService');
const shippingService = require('./shippingService');
const settingsService = require('./settingsService');
const { isMarshansHybridCatalogEnabled } = require('../config/features');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');
const { resolveOrCreateCustomer } = require('./customerService');
const core = require('../utils/taxCore');
const taxUtils = require('../utils/taxUtils');
const taxProfileService = require('./taxProfileService');
const customForgeService = require('./customForgeService');
const whatsappConsentService = require('./whatsappConsentService');

let hasTaxColsCached = null;
const checkHasTaxCols = async () => {
  if (hasTaxColsCached !== null) return hasTaxColsCached;
  try {
    const [cols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'tax_amount'"
    );
    hasTaxColsCached = cols && cols.length > 0;
  } catch (_) {
    hasTaxColsCached = false;
  }
  return hasTaxColsCached;
};

let hasCustomerPhoneColCached = null;
const checkHasCustomerPhoneCol = async () => {
  if (hasCustomerPhoneColCached !== null) return hasCustomerPhoneColCached;
  try {
    const [cols] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'customer_phone'"
    );
    hasCustomerPhoneColCached = cols && cols.length > 0;
  } catch (_) {
    hasCustomerPhoneColCached = false;
  }
  return hasCustomerPhoneColCached;
};

let opsColsCache = {};
const checkTableOpsCols = async (tableName = 'orders') => {
  if (opsColsCache[tableName]) return opsColsCache[tableName];
  const wanted = [
    'cod_fee',
    'shiprocket_order_id',
    'shiprocket_shipment_id',
    'awb_code',
    'courier_name',
    'courier',
    'tracking_no',
    'ship_date',
    'shiprocket_status',
    'pickup_status',
    'pickup_scheduled_date',
    'pickup_token_number',
    'label_url',
    'manifest_url',
    'carrier_provider',
    'ready_to_ship_approved',
    'refund_id',
    'refund_amount',
    'refund_status',
    'refunded_at',
    'whatsapp_opt_in',
    'whatsapp_feedback_opt_in',
    'whatsapp_consent_phone',
    'whatsapp_consent_at',
    'whatsapp_consent_source',
    'whatsapp_consent_version'
  ];
  const map = {};
  for (const col of wanted) map[col] = false;
  try {
    const [rows] = await pool.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    );
    for (const r of rows || []) {
      if (Object.prototype.hasOwnProperty.call(map, r.COLUMN_NAME)) {
        map[r.COLUMN_NAME] = true;
      }
    }
    opsColsCache[tableName] = map;
  } catch (_) {
    return map;
  }
  return map;
};

const buildOpsSelectSql = (alias, colsMap, { includeLegacyCourierCols = false } = {}) => {
  const cols = [
    ['cod_fee', '0'],
    ['shiprocket_order_id', 'NULL'],
    ['shiprocket_shipment_id', 'NULL'],
    ['awb_code', 'NULL'],
    ['courier_name', 'NULL'],
    ['shiprocket_status', 'NULL'],
    ['pickup_status', 'NULL'],
    ['pickup_scheduled_date', 'NULL'],
    ['pickup_token_number', 'NULL'],
    ['label_url', 'NULL'],
    ['manifest_url', 'NULL'],
    ['carrier_provider', 'NULL'],
    ['ready_to_ship_approved', '0'],
    ['refund_id', 'NULL'],
    ['refund_amount', '0'],
    ['refund_status', 'NULL'],
    ['refunded_at', 'NULL'],
    ['whatsapp_opt_in', 'NULL'],
    ['whatsapp_feedback_opt_in', 'NULL'],
    ['whatsapp_consent_phone', 'NULL'],
    ['whatsapp_consent_at', 'NULL'],
    ['whatsapp_consent_source', 'NULL'],
    ['whatsapp_consent_version', 'NULL']
  ];
  if (includeLegacyCourierCols) {
    cols.push(['courier', 'NULL'], ['tracking_no', 'NULL'], ['ship_date', 'NULL']);
  }
  return cols
    .map(([c, def]) => (colsMap[c] ? `${alias}.${c} AS ${c}` : `${def} AS ${c}`))
    .join(', ');
};

/** Which of the optional GST configuration / snapshot columns exist yet (migration 017). */
const getTaxSchemaSupport = async (db) => {
  const support = { products: false, categories: false, marshans_products: false, marshans_categories: false, orderSnapshot: false, itemSplit: false };
  try {
    const [rows] = await db.execute(
      "SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((COLUMN_NAME = 'hsn_code' AND TABLE_NAME IN ('products','categories','marshans_products','marshans_categories')) OR (TABLE_NAME = 'orders' AND COLUMN_NAME = 'supplier_gstin') OR (TABLE_NAME = 'order_items' AND COLUMN_NAME = 'taxable_value'))"
    );
    (rows || []).forEach((r) => {
      if (r.COLUMN_NAME === 'hsn_code' && support[r.TABLE_NAME] !== undefined) support[r.TABLE_NAME] = true;
      if (r.TABLE_NAME === 'orders' && r.COLUMN_NAME === 'supplier_gstin') support.orderSnapshot = true;
      if (r.TABLE_NAME === 'order_items' && r.COLUMN_NAME === 'taxable_value') support.itemSplit = true;
    });
  } catch (_) { /* treated as: nothing migrated */ }
  return support;
};

/**
 * Custom Sticker Tiers & Pricing Multipliers (Server Authoritative)
 */
const MIN_ITEM_QUANTITY = 1;
const MAX_ITEM_QUANTITY = 10000;
const MAX_ORDER_ITEMS = 50;
const MAX_ORDER_TOTAL_RUPEES = 50000;
const ALLOWED_PAYMENT_METHODS = ['RAZORPAY', 'ONLINE', 'UPI', 'CARD', 'NETBANKING', 'WALLET'];

const CUSTOM_STICKER_TIERS = {
  10: 499,
  25: 899,
  50: 1499,
  100: 2499,
  250: 4999,
  500: 8499
};

const ALLOWED_CUT_TYPES = ['Die Cut', 'Kiss Cut', 'Holographic', 'Clear Vinyl', 'Clear'];
const ALLOWED_SIZES = ['2" x 2"', '3" x 3"', '4" x 4"'];
const ALLOWED_FINISHES = ['Glossy', 'Matte'];

const calculateAuthoritativeCustomStickerPrice = (customData) => {
  if (!customData || typeof customData !== 'object') {
    const err = new Error('Custom design specifications are required for custom stickers.');
    err.statusCode = 400;
    throw err;
  }

  const qty = parseInt(customData.quantity, 10);
  if (!CUSTOM_STICKER_TIERS[qty]) {
    const err = new Error(`Invalid custom sticker quantity tier: ${customData.quantity}. Allowed tiers are 10, 25, 50, 100, 250, 500.`);
    err.statusCode = 400;
    throw err;
  }

  const cutType = customData.cutType || 'Die Cut';
  if (!ALLOWED_CUT_TYPES.includes(cutType)) {
    const err = new Error(`Invalid custom sticker cut type: ${cutType}. Allowed types: ${ALLOWED_CUT_TYPES.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }

  const size = customData.size || '3" x 3"';
  if (!ALLOWED_SIZES.includes(size)) {
    const err = new Error(`Invalid custom sticker size: ${size}. Allowed sizes: ${ALLOWED_SIZES.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }

  if (customData.finish && !ALLOWED_FINISHES.includes(customData.finish)) {
    const err = new Error(`Invalid custom sticker finish: ${customData.finish}. Allowed finishes: ${ALLOWED_FINISHES.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }

  let basePrice = CUSTOM_STICKER_TIERS[qty];

  // Cut type multiplier
  if (cutType === 'Holographic') {
    basePrice = Math.round(basePrice * 1.25);
  } else if (cutType === 'Clear Vinyl' || cutType === 'Clear') {
    basePrice = Math.round(basePrice * 1.15);
  }

  // Size multiplier
  if (size === '4" x 4"') {
    basePrice = Math.round(basePrice * 1.2);
  }

  return basePrice;
};

let hasMarshansColInOrderItems = null;
const checkHasMarshansOrderCol = async (conn = pool) => {
  if (hasMarshansColInOrderItems !== null) return hasMarshansColInOrderItems;
  try {
    const [cols] = await conn.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME = 'marshans_product_id'"
    );
    hasMarshansColInOrderItems = cols && cols.length > 0;
  } catch (_) {
    hasMarshansColInOrderItems = false;
  }
  return hasMarshansColInOrderItems;
};

/**
 * Approved Fulfillment Statuses (Strict Uppercase Machine Values)
 */
const ALLOWED_FULFILLMENT_STATUSES = [
  'NEW',
  'ORDER PLACED',
  'CONFIRMED',
  'ORDER CONFIRMED',
  'PROCESSING',
  'PREPARING',
  'QUALITY CHECK',
  'QUALITY_CHECK',
  'READY',
  'READY_TO_SHIP',
  'PACKED',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'RETURNED',
  'REFUNDED'
];

/**
 * Safe JSON parser helper
 */
const safeJsonParse = (val, fallback = null) => {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch (e) {
    return fallback;
  }
};

let hasHistoryTable = null;
const checkHasHistoryTable = async (connection = pool) => {
  if (hasHistoryTable !== null) return hasHistoryTable;
  try {
    const [tables] = await connection.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_status_history'"
    );
    hasHistoryTable = tables && tables.length > 0;
  } catch (err) {
    hasHistoryTable = false;
  }
  return hasHistoryTable;
};

/**
 * Automatically record a chronological status history transition
 */
const recordOrderStatusHistory = async (orderId, status, { changed_by = 'System', note = null } = {}, connection = pool) => {
  try {
    const hasTable = await checkHasHistoryTable(connection);
    if (!hasTable) return;
    await connection.execute(
      'INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, ?, ?, ?, NOW())',
      [orderId, String(status).trim(), changed_by || 'System', note || null]
    );
  } catch (err) {
    console.warn('[OrderStatusHistory Warning]', err.message);
  }
};

/**
 * Retrieve chronological status history timeline for an order
 */
const getOrderStatusHistory = async (orderId, connection = pool) => {
  try {
    const hasTable = await checkHasHistoryTable(connection);
    if (!hasTable) return [];
    const [rows] = await connection.execute(
      'SELECT id, order_id, status, changed_by, note, created_at FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC, id ASC',
      [orderId]
    );
    return rows.map(r => ({
      id: r.id,
      status: r.status,
      changed_by: r.changed_by,
      actor: r.changed_by,
      note: r.note,
      created_at: r.created_at,
      timestamp: r.created_at
    }));
  } catch (err) {
    console.warn('[OrderStatusHistory Fetch Error]', err.message);
    return [];
  }
};

/**
 * Fetch list of orders with filters & pagination
 * Supports search (order_number, customer_name, customer_email, customer_phone),
 * fulfillment_status, payment_status, store_id, and pagination.
 */
const getOrders = async ({
  search,
  fulfillment_status,
  payment_status,
  store_id = null,
  limit = 50,
  offset = 0
} = {}) => {
  const conditions = [];
  const params = [];

  if (fulfillment_status && String(fulfillment_status).trim()) {
    conditions.push('o.fulfillment_status = ?');
    params.push(String(fulfillment_status).trim().toUpperCase());
  }

  if (payment_status && String(payment_status).trim()) {
    conditions.push('o.payment_status = ?');
    params.push(String(payment_status).trim().toLowerCase());
  }

  if (store_id !== null && store_id !== undefined && String(store_id).trim() !== '') {
    const sId = parseInt(store_id, 10);
    if (!isNaN(sId)) {
      if (sId === 1) {
        conditions.push('(o.store_id = 1 OR o.store_id IS NULL)');
      } else {
        conditions.push('o.store_id = ?');
        params.push(sId);
      }
    }
  }

  const hasPhone = await checkHasCustomerPhoneCol();

  if (search && String(search).trim()) {
    const term = `%${String(search).trim()}%`;
    if (hasPhone) {
      conditions.push('(o.order_number LIKE ? OR o.customer_name LIKE ? OR o.customer_email LIKE ? OR o.customer_phone LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone")), "") LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.name")), "") LIKE ?)');
      params.push(term, term, term, term, term, term);
    } else {
      conditions.push('(o.order_number LIKE ? OR o.customer_name LIKE ? OR o.customer_email LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone")), "") LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.name")), "") LIKE ?)');
      params.push(term, term, term, term, term);
    }
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

  // Total matching count query
  const countQuery = `SELECT COUNT(*) AS total FROM orders o ${whereClause}`;
  const [countRows] = await pool.execute(countQuery, params);
  const total = countRows[0].total || 0;

  const hasTax = await checkHasTaxCols();
  const opsCols = await checkTableOpsCols('orders');
  const opsSelectSql = buildOpsSelectSql('o', opsCols);
  const phoneSql = hasPhone
    ? 'COALESCE(NULLIF(TRIM(o.customer_phone), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone"))), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phoneNumber"))), ""), "") AS customer_phone,'
    : 'COALESCE(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone"))), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phoneNumber"))), ""), "") AS customer_phone,';

  const query = `
    SELECT
      o.id,
      o.order_number,
      o.customer_id,
      COALESCE(NULLIF(TRIM(o.customer_name), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, '$.name'))), ''), 'Customer') AS customer_name,
      COALESCE(NULLIF(TRIM(o.customer_email), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, '$.email'))), ''), '') AS customer_email,
      ${phoneSql}
      o.shipping_address,
      o.payment_method,
      o.payment_status,
      o.fulfillment_status,
      o.subtotal,
      o.discount_total,
      o.shipping_charge,
      ${hasTax ? 'COALESCE(o.tax_amount, 0) AS tax_amount, COALESCE(o.cgst_amount, 0) AS cgst_amount, COALESCE(o.sgst_amount, 0) AS sgst_amount, COALESCE(o.igst_amount, 0) AS igst_amount, COALESCE(o.shipping_method, "standard") AS shipping_method,' : '0 AS tax_amount, 0 AS cgst_amount, 0 AS sgst_amount, 0 AS igst_amount, "standard" AS shipping_method,'}
      o.total_price,
      o.coupon_code,
      o.courier,
      o.tracking_no,
      o.ship_date,
      o.ship_notes,
      ${opsSelectSql},
      COALESCE(o.store_id, 1) AS store_id,
      o.created_at,
      o.updated_at
    FROM orders o
    ${whereClause}
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT ? OFFSET ?
  `;

  const queryParams = [...params, parsedLimit, parsedOffset];
  const [rows] = await pool.execute(query, queryParams);

  const orders = rows.map(r => {
    let parsedAddress = safeJsonParse(r.shipping_address, null);
    if (typeof parsedAddress === 'string') {
      parsedAddress = safeJsonParse(parsedAddress, null);
    }
    const resolvedName = r.customer_name || (parsedAddress && parsedAddress.name) || 'Customer';
    const resolvedPhone = r.customer_phone || (parsedAddress && parsedAddress.phone) || '';
    const resolvedEmail = r.customer_email || (parsedAddress && parsedAddress.email) || '';

    const isStore2 = parseInt(r.store_id, 10) === 2;
    const rawTotalPrice = parseInt(r.total_price, 10) || 0;
    const rawSubtotal = parseInt(r.subtotal, 10) || 0;
    const rawDiscount = parseInt(r.discount_total, 10) || 0;
    const rawShipping = parseInt(r.shipping_charge, 10) || 0;
    const rawCodFee = parseInt(r.cod_fee, 10) || 0;
    const rawTax = parseInt(r.tax_amount, 10) || 0;
    const rawCgst = parseInt(r.cgst_amount, 10) || 0;
    const rawSgst = parseInt(r.sgst_amount, 10) || 0;
    const rawIgst = parseInt(r.igst_amount, 10) || 0;

    const totalPriceRupees = isStore2 ? Math.round(rawTotalPrice / 100) : rawTotalPrice;
    const taxRupees = isStore2 ? Math.round(rawTax / 100) : rawTax;

    return {
      ...r,
      customer_name: resolvedName,
      customer_email: resolvedEmail,
      customer_phone: resolvedPhone,
      shipping_address: parsedAddress,
      total_price_rupees: totalPriceRupees,
      subtotal_rupees: isStore2 ? Math.round(rawSubtotal / 100) : rawSubtotal,
      discount_total_rupees: isStore2 ? Math.round(rawDiscount / 100) : rawDiscount,
      shipping_charge_rupees: isStore2 ? Math.round(rawShipping / 100) : rawShipping,
      cod_fee: rawCodFee,
      cod_fee_rupees: isStore2 ? Math.round(rawCodFee / 100) : 0,
      refund_id: r.refund_id || null,
      refund_amount: parseInt(r.refund_amount, 10) || 0,
      refund_amount_rupees: isStore2 ? Math.round((parseInt(r.refund_amount, 10) || 0) / 100) : (parseInt(r.refund_amount, 10) || 0),
      refund_status: r.refund_status || null,
      refunded_at: r.refunded_at || null,
      shiprocket_status: r.shiprocket_status || null,
      pickup_status: r.pickup_status || null,
      pickup_scheduled_date: r.pickup_scheduled_date || null,
      label_url: r.label_url || null,
      manifest_url: r.manifest_url || null,
      awb_code: r.awb_code || r.tracking_no || null,
      courier_name: r.courier_name || r.courier || null,
      tax_amount: 0,
      cgst_amount: 0,
      sgst_amount: 0,
      igst_amount: 0,
      tax_amount_rupees: 0,
      cgst_amount_rupees: 0,
      sgst_amount_rupees: 0,
      igst_amount_rupees: 0,
      taxable_amount_rupees: totalPriceRupees,
      shipping_method: r.shipping_method || 'standard'
    };
  });

  return {
    total,
    limit: parsedLimit,
    offset: parsedOffset,
    orders
  };
};

/**
 * Fetch a single order by BIGINT ID or order_number string with line items.
 */
const getOrderById = async (orderIdOrNumber, storeId = null) => {
  if (!orderIdOrNumber) return null;

  const numId = parseInt(orderIdOrNumber, 10);
  const isNumeric = !isNaN(numId) && String(numId) === String(orderIdOrNumber);

  const params = [isNumeric ? numId : String(orderIdOrNumber).trim()];
  let storeCondition = '';
  if (storeId !== null && storeId !== undefined && String(storeId).trim() !== '') {
    const sId = parseInt(storeId, 10);
    if (!isNaN(sId)) {
      if (sId === 1) {
        storeCondition = ' AND (o.store_id = 1 OR o.store_id IS NULL)';
      } else {
        storeCondition = ' AND o.store_id = ?';
        params.push(sId);
      }
    }
  }

  const hasTax = await checkHasTaxCols();
  const hasPhone = await checkHasCustomerPhoneCol();
  const opsCols = await checkTableOpsCols('orders');
  const opsSelectSql = buildOpsSelectSql('o', opsCols);
  const phoneSql = hasPhone
    ? 'COALESCE(NULLIF(TRIM(o.customer_phone), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone"))), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phoneNumber"))), ""), "") AS customer_phone,'
    : 'COALESCE(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone"))), ""), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phoneNumber"))), ""), "") AS customer_phone,';

  const orderQuery = `
    SELECT
      o.id,
      o.order_number,
      o.customer_id,
      COALESCE(NULLIF(TRIM(o.customer_name), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, '$.name'))), ''), 'Customer') AS customer_name,
      COALESCE(NULLIF(TRIM(o.customer_email), ''), NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, '$.email'))), ''), '') AS customer_email,
      ${phoneSql}
      o.shipping_address,
      o.payment_method,
      o.payment_status,
      o.fulfillment_status,
      o.subtotal,
      o.discount_total,
      o.shipping_charge,
      ${hasTax ? 'COALESCE(o.tax_amount, 0) AS tax_amount, COALESCE(o.cgst_amount, 0) AS cgst_amount, COALESCE(o.sgst_amount, 0) AS sgst_amount, COALESCE(o.igst_amount, 0) AS igst_amount, COALESCE(o.shipping_method, "standard") AS shipping_method,' : '0 AS tax_amount, 0 AS cgst_amount, 0 AS sgst_amount, 0 AS igst_amount, "standard" AS shipping_method,'}
      o.total_price,
      o.coupon_code,
      o.courier,
      o.tracking_no,
      o.ship_date,
      o.ship_notes,
      ${opsSelectSql},
      COALESCE(o.store_id, 1) AS store_id,
      o.created_at,
      o.updated_at
    FROM orders o
    WHERE ${isNumeric ? 'o.id = ?' : 'o.order_number = ?'}${storeCondition}
    LIMIT 1
  `;

  const [orderRows] = await pool.execute(orderQuery, params);

  if (!orderRows || orderRows.length === 0) {
    return null;
  }

  const order = orderRows[0];
  const numOrderId = order.id;

  let parsedAddress = safeJsonParse(order.shipping_address, null);
  if (typeof parsedAddress === 'string') {
    parsedAddress = safeJsonParse(parsedAddress, null);
  }
  order.shipping_address = parsedAddress;

  if (order.customer_id) {
    try {
      const [uRows] = await pool.execute(
        'SELECT email, full_name, phone FROM users WHERE id = ? LIMIT 1',
        [order.customer_id]
      ).catch(async () => {
        return pool.execute(
          'SELECT email, name AS full_name, phone FROM users WHERE id = ? LIMIT 1',
          [order.customer_id]
        );
      });
      if (uRows && uRows.length > 0) {
        const u = uRows[0];
        if (!order.customer_name || order.customer_name === 'Customer') order.customer_name = u.full_name || order.customer_name;
        if (!order.customer_email) order.customer_email = u.email || '';
        if (!order.customer_phone) order.customer_phone = u.phone || '';
      }
    } catch (_) {}
  }

  if (!order.customer_name || order.customer_name === 'Customer') {
    order.customer_name = (parsedAddress && parsedAddress.name) || order.customer_name || 'Customer';
  }
  if (!order.customer_email) {
    order.customer_email = (parsedAddress && parsedAddress.email) || '';
  }
  if (!order.customer_phone) {
    order.customer_phone = (parsedAddress && parsedAddress.phone) || '';
  }

  const isStore2 = parseInt(order.store_id, 10) === 2;
  const rawTotalPrice = parseInt(order.total_price, 10) || 0;
  const rawSubtotal = parseInt(order.subtotal, 10) || 0;
  const rawDiscount = parseInt(order.discount_total, 10) || 0;
  const rawShipping = parseInt(order.shipping_charge, 10) || 0;
  const rawCodFee = parseInt(order.cod_fee, 10) || 0;
  const rawTax = parseInt(order.tax_amount, 10) || 0;
  const rawCgst = parseInt(order.cgst_amount, 10) || 0;
  const rawSgst = parseInt(order.sgst_amount, 10) || 0;
  const rawIgst = parseInt(order.igst_amount, 10) || 0;

  order.total_price_rupees = isStore2 ? Math.round(rawTotalPrice / 100) : rawTotalPrice;
  order.subtotal_rupees = isStore2 ? Math.round(rawSubtotal / 100) : rawSubtotal;
  order.discount_total_rupees = isStore2 ? Math.round(rawDiscount / 100) : rawDiscount;
  order.shipping_charge_rupees = isStore2 ? Math.round(rawShipping / 100) : rawShipping;
  order.cod_fee = rawCodFee;
  order.cod_fee_rupees = isStore2 ? Math.round(rawCodFee / 100) : 0;
  order.refund_id = order.refund_id || null;
  order.refund_amount = parseInt(order.refund_amount, 10) || 0;
  order.refund_amount_rupees = isStore2 ? Math.round(order.refund_amount / 100) : order.refund_amount;
  order.refund_status = order.refund_status || null;
  order.refunded_at = order.refunded_at || null;
  order.awb_code = order.awb_code || order.tracking_no || null;
  order.courier_name = order.courier_name || order.courier || null;
  order.shiprocket_status = order.shiprocket_status || null;
  order.pickup_status = order.pickup_status || null;
  order.pickup_scheduled_date = order.pickup_scheduled_date || null;
  order.pickup_token_number = order.pickup_token_number || null;
  order.label_url = order.label_url || null;
  order.manifest_url = order.manifest_url || null;
  order.tax_amount = 0;
  order.cgst_amount = 0;
  order.sgst_amount = 0;
  order.igst_amount = 0;
  order.tax_amount_rupees = 0;
  order.cgst_amount_rupees = 0;
  order.sgst_amount_rupees = 0;
  order.igst_amount_rupees = 0;
  order.taxable_amount_rupees = order.total_price_rupees;
  order.shipping_method = order.shipping_method || 'standard';

  // Fetch Order Items with product image
  const hasMarshansProductCol = await checkHasMarshansOrderCol();
  const itemsQuery = `
    SELECT
      oi.id,
      oi.order_id,
      oi.product_id,
      ${hasMarshansProductCol ? 'oi.marshans_product_id,' : 'NULL AS marshans_product_id,'}
      oi.variant_id,
      oi.product_name,
      oi.sku,
      oi.variant_options,
      oi.unit_price,
      oi.quantity,
      oi.total_price,
      ${hasTax ? 'oi.hsn_code AS hsn_code, oi.tax_rate AS tax_rate, COALESCE(oi.tax_amount, 0) AS tax_amount,' : 'NULL AS hsn_code, NULL AS tax_rate, 0 AS tax_amount,'}
      oi.admin_product_id_snapshot,
      oi.production_status,
      oi.created_at,
      COALESCE(
        (SELECT image_url FROM product_images WHERE product_id = oi.product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),
        ${hasMarshansProductCol ? '(SELECT image_url FROM marshans_product_images WHERE product_id = oi.marshans_product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),' : ''}
        NULL
      ) AS product_image
    FROM order_items oi
    WHERE oi.order_id = ?
    ORDER BY oi.id ASC
  `;

  const [itemRows] = await pool.execute(itemsQuery, [numOrderId]);

  // Fetch any linked custom designs/artwork
  let customDesignsByItem = {};
  if (itemRows.length > 0) {
    try {
      const placeholders = itemRows.map(() => '?').join(',');
      const itemIds = itemRows.map(i => i.id);
      const [designRows] = await pool.execute(`
        SELECT id, order_item_id, file_role, storage_path, image_url, original_filename, verification_status
        FROM order_item_custom_designs
        WHERE order_item_id IN (${placeholders})
      `, itemIds);

      designRows.forEach(d => {
        if (!customDesignsByItem[d.order_item_id]) customDesignsByItem[d.order_item_id] = [];
        customDesignsByItem[d.order_item_id].push(d);
      });
    } catch (err) {
      // Ignore if table does not exist or empty
    }
  }

  order.items = itemRows.map(item => ({
    ...item,
    product_id: item.marshans_product_id || item.product_id,
    marshans_product_id: item.marshans_product_id || null,
    img: item.product_image || null,
    custom_designs: customDesignsByItem[item.id] || [],
    variant_options: safeJsonParse(item.variant_options, null),
    unit_price_rupees: isStore2 ? Math.round((parseInt(item.unit_price, 10) || 0) / 100) : (parseInt(item.unit_price, 10) || 0),
    total_price_rupees: isStore2 ? Math.round((parseInt(item.total_price, 10) || 0) / 100) : (parseInt(item.total_price, 10) || 0),
    // GST is inactive: tax rates and amounts are suppressed
    hsn_code: null,
    tax_rate: null,
    tax_amount: 0,
    tax_amount_rupees: 0,
    cgst_amount: 0,
    sgst_amount: 0,
    igst_amount: 0
  }));

  // Attach status history timeline
  order.status_history = await getOrderStatusHistory(numOrderId);

  return order;
};

/**
 * Update order fulfillment_status with strict validation and audit timeline
 */
const updateOrderStatus = async (id, status, options = {}) => {
  const numId = parseInt(id, 10);
  if (isNaN(numId)) {
    throw new Error('Invalid order ID format. Expected numeric BIGINT ID.');
  }

  const normalizedStatus = String(status || '').trim().toUpperCase();

  if (!ALLOWED_FULFILLMENT_STATUSES.includes(normalizedStatus)) {
    throw new Error(`Invalid fulfillment status. Allowed values: ${ALLOWED_FULFILLMENT_STATUSES.join(', ')}`);
  }

  const existing = await getOrderById(numId, options.store_id);
  if (!existing) {
    return null;
  }

  const query = 'UPDATE orders SET fulfillment_status = ? WHERE id = ?';
  await pool.execute(query, [normalizedStatus, numId]);

  if (normalizedStatus === 'CANCELLED') {
    try {
      await pool.execute(
        "UPDATE coupon_usage SET status = 'released' WHERE order_id = ? AND status = 'reserved'",
        [numId]
      );
    } catch (_) {}

    if (parseInt(existing.store_id, 10) === 2 && existing.shiprocket_order_id) {
      try {
        const shiprocketService = require('./shiprocketService');
        shiprocketService.cancelShiprocketOrder(existing.shiprocket_order_id).catch(() => {});
      } catch (_) {}
    }
  }

  // Record status history transition
  await recordOrderStatusHistory(numId, normalizedStatus, {
    changed_by: options.changed_by || 'Admin',
    note: options.note || `Status changed from ${existing.fulfillment_status} to ${normalizedStatus}`
  });

  const updatedOrder = await getOrderById(numId, options.store_id);

  // Trigger WhatsApp lifecycle notifications for Store 1 (CHIPAKK) and Store 2 (THE MARSHANS)
  const notifyStoreId = updatedOrder ? parseInt(updatedOrder.store_id, 10) : null;
  if (updatedOrder && (notifyStoreId === 1 || notifyStoreId === 2)) {
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      if (normalizedStatus === 'SHIPPED') {
        whatsappNotificationService.notifyShippingUpdate({
          order: updatedOrder,
          orderId: numId,
          storeId: notifyStoreId,
          isCustomForge: false,
          trackingInfo: {
            courier: updatedOrder.courier,
            tracking_no: updatedOrder.tracking_no
          }
        }).catch((waErr) => console.warn(`[WhatsApp Status Shipped Error] Order ${numId}:`, waErr.message));
      } else if (normalizedStatus === 'OUT_FOR_DELIVERY') {
        whatsappNotificationService.notifyOutForDelivery({
          order: updatedOrder,
          orderId: numId,
          storeId: notifyStoreId,
          isCustomForge: false
        }).catch((waErr) => console.warn(`[WhatsApp Status OutForDelivery Error] Order ${numId}:`, waErr.message));
      } else if (normalizedStatus === 'DELIVERED') {
        whatsappNotificationService.notifyOrderDelivered({
          order: updatedOrder,
          orderId: numId,
          storeId: notifyStoreId,
          isCustomForge: false
        }).catch((waErr) => console.warn(`[WhatsApp Status Delivered Error] Order ${numId}:`, waErr.message));
      }
    } catch (err) {
      console.warn(`[WhatsApp Status Update Init Error] Order ${numId}:`, err.message);
    }
  }

  return updatedOrder;
};

/**
 * Update order courier shipping tracking details
 */
const updateOrderShipping = async (id, shippingData = {}, storeId = null) => {
  const numId = parseInt(id, 10);
  if (isNaN(numId)) {
    throw new Error('Invalid order ID format. Expected numeric BIGINT ID.');
  }

  const existing = await getOrderById(numId, storeId);
  if (!existing) {
    return null;
  }

  const { courier, tracking_no, ship_date, ship_notes } = shippingData;

  const safeCourier = courier !== undefined ? (courier && String(courier).trim() ? String(courier).trim() : null) : existing.courier;
  const safeTrackingNo = tracking_no !== undefined ? (tracking_no && String(tracking_no).trim() ? String(tracking_no).trim() : null) : existing.tracking_no;

  let safeShipDate = existing.ship_date;
  if (ship_date !== undefined) {
    if (ship_date) {
      const parsedDate = new Date(ship_date);
      safeShipDate = !isNaN(parsedDate.getTime()) ? parsedDate.toISOString().slice(0, 10) : String(ship_date).trim().slice(0, 10);
    } else {
      safeShipDate = null;
    }
  }

  const safeShipNotes = ship_notes !== undefined ? (ship_notes && String(ship_notes).trim() ? String(ship_notes).trim() : null) : existing.ship_notes;

  const query = `
    UPDATE orders
    SET courier = ?, tracking_no = ?, ship_date = ?, ship_notes = ?
    WHERE id = ?
  `;

  await pool.execute(query, [safeCourier, safeTrackingNo, safeShipDate, safeShipNotes, numId]);

  const updatedOrder = await getOrderById(numId, storeId);

  // Trigger WhatsApp lifecycle notifications ONLY when authoritative persisted stage is actually SHIPPED / OUT_FOR_DELIVERY
  const shipStoreId = updatedOrder ? parseInt(updatedOrder.store_id, 10) : null;
  if (updatedOrder && (shipStoreId === 1 || shipStoreId === 2) && (safeCourier || safeTrackingNo)) {
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      const fulfillmentStage = String(updatedOrder.fulfillment_status || '').trim().toUpperCase();
      const shiprocketStage = String(updatedOrder.shiprocket_status || '').trim().toUpperCase();
      const isOutForDeliveryStage =
        shipStoreId === 2 &&
        (fulfillmentStage === 'OUT_FOR_DELIVERY' || (fulfillmentStage === 'SHIPPED' && shiprocketStage === 'OUT_FOR_DELIVERY'));
      const isActuallyShippedStage =
        (fulfillmentStage === 'SHIPPED' || fulfillmentStage === 'IN_TRANSIT') &&
        shiprocketStage !== 'OUT_FOR_DELIVERY';

      if (isOutForDeliveryStage) {
        whatsappNotificationService.notifyOutForDelivery({
          order: updatedOrder,
          orderId: numId,
          storeId: 2,
          isCustomForge: false,
          trackingInfo: {
            courier: safeCourier || updatedOrder.courier_name || updatedOrder.courier,
            tracking_no: safeTrackingNo || updatedOrder.awb_code || updatedOrder.tracking_no,
            etd: updatedOrder.etd || undefined
          }
        }).catch((waErr) => console.warn(`[WhatsApp OutForDelivery Shipping Update Error] Order ${numId}:`, waErr.message));
      } else if (isActuallyShippedStage) {
        whatsappNotificationService.notifyShippingUpdate({
          order: updatedOrder,
          orderId: numId,
          storeId: shipStoreId,
          isCustomForge: false,
          trackingInfo: {
            courier: safeCourier,
            tracking_no: safeTrackingNo
          }
        }).catch((waErr) => console.warn(`[WhatsApp Shipping Update Error] Order ${numId}:`, waErr.message));
      }
    } catch (err) {
      console.warn(`[WhatsApp Shipping Update Init Error] Order ${numId}:`, err.message);
    }
  }

  return updatedOrder;
};

/**
 * Helper to find or create customer record in users table linked to Firebase UID & phone
 */
const upsertCustomerUser = async (firebaseUser, connection = pool) => {
  const { uid, email, name, phone } = firebaseUser;
  if (!uid) {
    throw new Error('Firebase UID is required to identify customer.');
  }

  const customerRecord = await resolveOrCreateCustomer(
    { uid },
    { email, full_name: name, name, phone },
    connection
  );
  return customerRecord.id;
};

/**
 * Create a new customer order with atomic MySQL transaction & server-side validation
 */
const createCustomerOrder = async (orderPayload, firebaseUser) => {
  if (!firebaseUser || !firebaseUser.uid) {
    const err = new Error('Authentication required to place an order.');
    err.statusCode = 401;
    throw err;
  }

  const {
    items,
    shipping_address,
    coupon_code,
    payment_method
  } = orderPayload || {};

  const activeStoreId = parseInt(orderPayload?.store_id, 10) === 2 ? 2 : 1;
  if (String(payment_method || '').trim().toUpperCase() === 'COD') {
    const storeName = activeStoreId === 2 ? 'THE MARSHANS' : 'CHIPAKK';
    const err = new Error(`${storeName} does not offer Cash on Delivery. Please pay securely using Razorpay.`);
    err.statusCode = 400;
    throw err;
  }

  // 1. Validate items array or cart_id
  if ((!items || !Array.isArray(items) || items.length === 0) && !orderPayload?.cart_id) {
    const err = new Error('Order must contain at least one item.');
    err.statusCode = 400;
    throw err;
  }

  // 2. Validate shipping address
  if (!shipping_address || typeof shipping_address !== 'object') {
    const err = new Error('Valid delivery address is required.');
    err.statusCode = 400;
    throw err;
  }

  const {
    name: recipientName,
    phone: recipientPhone,
    address: streetAddress,
    city,
    state,
    pincode,
    country = 'India'
  } = shipping_address;

  if (!recipientName || typeof recipientName !== 'string' || recipientName.trim().length < 2) {
    const err = new Error('Recipient name is required.');
    err.statusCode = 400;
    throw err;
  }

  const phoneValidation = normalizeIndianPhoneNumber(recipientPhone);
  if (!phoneValidation.valid) {
    const err = new Error('Valid 10-digit mobile phone number is required.');
    err.statusCode = 400;
    throw err;
  }
  const cleanPhone = phoneValidation.phone;

  if (!streetAddress || typeof streetAddress !== 'string' || streetAddress.trim().length < 5) {
    const err = new Error('Complete street address is required.');
    err.statusCode = 400;
    throw err;
  }

  if (!city || typeof city !== 'string' || city.trim().length < 2) {
    const err = new Error('City is required.');
    err.statusCode = 400;
    throw err;
  }

  if (!state || typeof state !== 'string' || state.trim().length < 2) {
    const err = new Error('State is required.');
    err.statusCode = 400;
    throw err;
  }

  const cleanPin = String(pincode || '').trim();
  if (!cleanPin || !/^\d{6}$/.test(cleanPin)) {
    const err = new Error('Valid 6-digit postal PIN code is required.');
    err.statusCode = 400;
    throw err;
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // Resolve buyer account details vs recipient delivery details
    const buyerName = (orderPayload?.customer_name || (firebaseUser && (firebaseUser.name || firebaseUser.displayName)) || recipientName).trim();
    const rawBuyerPhone = (orderPayload?.customer_phone || (firebaseUser && (firebaseUser.phoneNumber || firebaseUser.phone)) || cleanPhone).trim();
    const buyerPhoneCheck = normalizeIndianPhoneNumber(rawBuyerPhone);
    const buyerPhone = buyerPhoneCheck.valid ? buyerPhoneCheck.phone : rawBuyerPhone;
    const buyerEmail = (firebaseUser?.email || orderPayload?.customer_email || shipping_address.email || '').trim().toLowerCase();

    // 3. Upsert customer in users table (linked safely by UID and normalized phone)
    const customerId = await upsertCustomerUser({
      uid: firebaseUser.uid,
      email: buyerEmail,
      name: buyerName,
      phone: buyerPhone
    }, connection);

    const activeStoreId = parseInt(orderPayload?.store_id, 10) === 2 ? 2 : 1;
    if (activeStoreId === 2 && !isMarshansHybridCatalogEnabled()) {
      const err = new Error('THE MARSHANS store catalog is currently unavailable.');
      err.statusCode = 400;
      throw err;
    }
    const isHybridMarshans = isMarshansHybridCatalogEnabled() && activeStoreId === 2;

    // GST identity first: without a valid registered supplier a tax snapshot would be wrong and unfixable later,
    // so the order is refused (503) instead of being written with invented supplier data.
    const taxProfile = await taxProfileService.getTaxProfile(activeStoreId);
    taxProfileService.assertCheckoutReady(taxProfile);
    const customerStateCode = core.resolveStateCode(state);
    if (taxProfile.gst_enabled && !customerStateCode) {
      const err = new Error('Please enter a valid Indian state or union territory for delivery (it decides how GST is applied).');
      err.statusCode = 400;
      throw err;
    }
    let recipientGstin = null;
    const rawRecipientGstin = orderPayload?.recipient_gstin || orderPayload?.gstin || shipping_address?.gstin;
    if (rawRecipientGstin) {
      const rg = taxUtils.validateGstin(String(rawRecipientGstin));
      if (!rg.valid) {
        const err = new Error(`Buyer GSTIN is not valid: ${rg.reason}`);
        err.statusCode = 400;
        throw err;
      }
      recipientGstin = rg.gstin;
    }
    const taxSupport = await getTaxSchemaSupport(connection);

    // Resolve items from cart if cart_id is provided and items is empty or omitted
    let orderItems = items;
    if ((!orderItems || !Array.isArray(orderItems) || orderItems.length === 0) && orderPayload?.cart_id) {
      const numCartId = parseInt(orderPayload.cart_id, 10);
      if (isNaN(numCartId)) {
        const err = new Error('Invalid cart ID.');
        err.statusCode = 400;
        throw err;
      }

      // Verify cart existence and ownership
      const [cRows] = await connection.execute(
        'SELECT id, user_id, store_id, session_id, status FROM carts WHERE id = ? LIMIT 1',
        [numCartId]
      );
      if (!cRows || cRows.length === 0) {
        const err = new Error('Cart not found.');
        err.statusCode = 404;
        throw err;
      }

      const cartRec = cRows[0];
      if (cartRec.status !== 'active') {
        const err = new Error('Cart is no longer active.');
        err.statusCode = 400;
        throw err;
      }

      if (parseInt(cartRec.store_id, 10) !== activeStoreId) {
        const err = new Error('Cart does not belong to the active store.');
        err.statusCode = 400;
        throw err;
      }

      if (!cartRec.user_id || parseInt(cartRec.user_id, 10) !== parseInt(customerId, 10)) {
        const err = new Error("Access denied: Cannot checkout another customer's cart.");
        err.statusCode = 403;
        throw err;
      }

      const [cItems] = await connection.execute(
        'SELECT product_id, marshans_product_id, variant_id, quantity FROM cart_items WHERE cart_id = ?',
        [numCartId]
      );

      if (!cItems || cItems.length === 0) {
        const err = new Error('Cart is empty.');
        err.statusCode = 400;
        throw err;
      }

      // Enforce cart item invariants
      for (const ci of cItems) {
        if (isHybridMarshans) {
          if (ci.product_id !== null && ci.product_id !== undefined) {
            const err = new Error('Corrupt cart item: CHIPAKK product found in MARSHANS cart.');
            err.statusCode = 400;
            throw err;
          }
          if (!ci.marshans_product_id) {
            const err = new Error('Corrupt cart item: Missing MARSHANS product ID in cart item.');
            err.statusCode = 400;
            throw err;
          }
        } else {
          if (ci.marshans_product_id !== null && ci.marshans_product_id !== undefined) {
            const err = new Error('Corrupt cart item: MARSHANS product found in CHIPAKK cart.');
            err.statusCode = 400;
            throw err;
          }
          if (!ci.product_id) {
            const err = new Error('Corrupt cart item: Missing product ID in CHIPAKK cart item.');
            err.statusCode = 400;
            throw err;
          }
        }
      }

      orderItems = cItems.map(ci => ({
        product_id: isHybridMarshans ? ci.marshans_product_id : ci.product_id,
        variant_id: ci.variant_id,
        quantity: ci.quantity
      }));
    }

    if (!orderItems || !Array.isArray(orderItems) || orderItems.length === 0) {
      const err = new Error('Order must contain at least one item.');
      err.statusCode = 400;
      throw err;
    }

    if (orderItems.length > MAX_ORDER_ITEMS) {
      const err = new Error(`Order cannot exceed ${MAX_ORDER_ITEMS} items.`);
      err.statusCode = 400;
      throw err;
    }

    // 4. Server-side validation of cart items & price lookup
    let subtotalPaise = 0;
    const validatedItems = [];

    for (const item of orderItems) {
      const rawQty = item.quantity !== undefined ? item.quantity : item.qty;
      const parsedQty = typeof rawQty === 'number'
        ? rawQty
        : (typeof rawQty === 'string' && /^\d+$/.test(rawQty.trim()) ? parseInt(rawQty.trim(), 10) : NaN);

      if (!Number.isInteger(parsedQty) || parsedQty < MIN_ITEM_QUANTITY || parsedQty > MAX_ITEM_QUANTITY) {
        const err = new Error(`Item quantity must be an integer between ${MIN_ITEM_QUANTITY} and ${MAX_ITEM_QUANTITY}.`);
        err.statusCode = 400;
        throw err;
      }
      const qty = parsedQty;

      // Support Custom Sticker Packs (print-on-demand)
      const isCustomItem = Boolean(item.is_custom || (!item.product_id && (item.name || item.product_name)));
      if (isCustomItem) {
        if (activeStoreId !== 1) {
          const err = new Error('Custom stickers are only available for CHIPAKK (Store 1).');
          err.statusCode = 400;
          throw err;
        }

        const customPrice = calculateAuthoritativeCustomStickerPrice(item.custom_design_data);
        const lineTotal = customPrice * qty;
        subtotalPaise += lineTotal;

        const spec = item.custom_design_data;
        const cutType = spec.cutType || 'Die Cut';
        const size = spec.size || '3" x 3"';
        const finish = spec.finish || 'Glossy';
        const packQty = parseInt(spec.quantity, 10);

        const customName = `Custom ${cutType} Stickers (${packQty} pcs)`;
        const customSku = `SKU-CUSTOM-${packQty}-${String(cutType).toUpperCase().replace(/[^A-Z0-9]/g, '-')}`;
        const customVariantOptions = JSON.stringify({
          cutType,
          size,
          finish,
          pack_quantity: packQty
        });

        validatedItems.push({
          product_id: null,
          marshans_product_id: null,
          variant_id: null,
          product_name: customName.slice(0, 255),
          sku: customSku.slice(0, 100),
          admin_product_id_snapshot: 'CUSTOM-POD',
          variant_options: customVariantOptions,
          unit_price: customPrice,
          quantity: qty,
          total_price: lineTotal,
          // custom stickers have no catalogue record: their HSN/rate come from explicit store settings, else unset
          tax_cfg: { hsn: taxProfile.custom_item_hsn || null, hsn_source: taxProfile.custom_item_hsn ? 'store_setting' : 'unset',
            rate: taxProfile.custom_item_gst_rate !== null && taxProfile.custom_item_gst_rate !== undefined ? taxProfile.custom_item_gst_rate : taxProfile.default_gst_rate,
            rate_source: taxProfile.custom_item_gst_rate !== null && taxProfile.custom_item_gst_rate !== undefined ? 'store_setting' : 'store_default' },
          custom_design_data: {
            storagePath: typeof spec.storagePath === 'string' ? spec.storagePath.slice(0, 255) : '',
            uploadedPreviewUrl: (typeof spec.uploadedPreviewUrl === 'string' && !spec.uploadedPreviewUrl.startsWith('data:')) ? spec.uploadedPreviewUrl.slice(0, 1024) : '',
            fileName: typeof spec.fileName === 'string' ? spec.fileName.slice(0, 255) : 'custom-artwork.png'
          }
        });
        continue;
      }

      const productId = parseInt(item.product_id || item.id, 10);

      if (isNaN(productId)) {
        const err = new Error('Invalid product ID in order items.');
        err.statusCode = 400;
        throw err;
      }

      let product;
      let unitPricePaise = 0;
      let itemSku = '';
      let variantId = null;
      let variantOptions = null;

      if (isHybridMarshans) {
        // Fetch active Store 2 product from marshans_products
        const mpCols = taxSupport.marshans_products ? ', p.hsn_code, p.gst_rate' : '';
        const mcCols = taxSupport.marshans_categories ? ', c.hsn_code AS category_hsn_code, c.gst_rate AS category_gst_rate' : '';
        const [prodRows] = (mpCols || mcCols)
          ? await connection.execute(
            `SELECT p.id, p.name, p.sku, p.price, p.active, p.admin_product_id${mpCols}${mcCols} FROM marshans_products p${mcCols ? ' LEFT JOIN marshans_categories c ON c.id = p.category_id' : ''} WHERE p.id = ? AND p.store_id = 2 LIMIT 1`,
            [productId]
          )
          : await connection.execute(
            'SELECT id, name, sku, price, active, admin_product_id FROM marshans_products WHERE id = ? AND store_id = 2 LIMIT 1',
            [productId]
          );

        if (!prodRows || prodRows.length === 0 || !prodRows[0].active) {
          const err = new Error(`Product #${productId} is invalid or no longer available in THE MARSHANS catalog.`);
          err.statusCode = 400;
          throw err;
        }

        product = prodRows[0];
        unitPricePaise = parseInt(product.price, 10) || 0;
        itemSku = product.sku;
      } else {
        // Fetch active Store 1 product from products
        const pCols = taxSupport.products ? ', p.hsn_code, p.gst_rate' : '';
        const cCols = taxSupport.categories ? ', c.hsn_code AS category_hsn_code, c.gst_rate AS category_gst_rate' : '';
        const [prodRows] = (pCols || cCols)
          ? await connection.execute(
            `SELECT p.id, p.name, p.sku, p.price, p.active, p.admin_product_id, p.store_id${pCols}${cCols} FROM products p${cCols ? ' LEFT JOIN categories c ON c.id = p.category_id' : ''} WHERE p.id = ? AND (p.store_id = 1 OR p.store_id IS NULL) LIMIT 1`,
            [productId]
          )
          : await connection.execute(
            'SELECT id, name, sku, price, active, admin_product_id, store_id FROM products WHERE id = ? AND (store_id = 1 OR store_id IS NULL) LIMIT 1',
            [productId]
          );

        if (!prodRows || prodRows.length === 0 || !prodRows[0].active) {
          const err = new Error(`Product #${productId} is invalid or no longer available.`);
          err.statusCode = 400;
          throw err;
        }

        product = prodRows[0];
        if (product.store_id && parseInt(product.store_id, 10) === 2) {
          const err = new Error(`Product #${productId} does not belong to CHIPAKK store.`);
          err.statusCode = 400;
          throw err;
        }

        unitPricePaise = parseInt(product.price, 10) || 0;
        itemSku = product.sku;

        // Validate variant if provided
        const rawVariantId = item.variant_id;
        if (rawVariantId) {
          const numVariantId = parseInt(rawVariantId, 10);
          if (!isNaN(numVariantId)) {
            const [variantRows] = await connection.execute(
              'SELECT id, product_id, sku, price, option_combination, active FROM product_variants WHERE id = ? AND product_id = ? LIMIT 1',
              [numVariantId, productId]
            );

            if (!variantRows || variantRows.length === 0 || !variantRows[0].active) {
              const err = new Error(`Variant #${numVariantId} is invalid or no longer available for product "${product.name}".`);
              err.statusCode = 400;
              throw err;
            }

            const variant = variantRows[0];
            variantId = variant.id;
            unitPricePaise = parseInt(variant.price, 10) || 0;
            if (variant.sku) itemSku = variant.sku;
            variantOptions = typeof variant.option_combination === 'string'
              ? variant.option_combination
              : JSON.stringify(variant.option_combination);
          }
        }
      }

      if (unitPricePaise <= 0) {
        const err = new Error(`Product #${productId} has an invalid price.`);
        err.statusCode = 400;
        throw err;
      }

      const lineTotalPaise = unitPricePaise * qty;
      subtotalPaise += lineTotalPaise;

      validatedItems.push({
        product_id: isHybridMarshans ? null : product.id,
        marshans_product_id: isHybridMarshans ? product.id : null,
        variant_id: variantId,
        product_name: product.name,
        sku: itemSku,
        admin_product_id_snapshot: product.admin_product_id || null,
        variant_options: variantOptions,
        unit_price: unitPricePaise,
        quantity: qty,
        total_price: lineTotalPaise,
        tax_cfg: taxProfileService.resolveLineTaxConfig(product, taxProfile)
      });
    }

    // 5. Server-side coupon validation (store-scoped) with row locking
    let discountPaise = 0;
    let validatedCoupon = null;

    if (coupon_code && String(coupon_code).trim()) {
      const codeStr = String(coupon_code).trim().toUpperCase();

      // Lock the coupon row FOR UPDATE within this active transaction to eliminate race conditions
      let lockedCoupon = null;
      try {
        const [lockedRows] = await connection.execute(
          'SELECT * FROM coupons WHERE UPPER(code) = ? AND (store_id = ? OR (store_id IS NULL AND ? = 1)) LIMIT 1 FOR UPDATE',
          [codeStr, activeStoreId, activeStoreId]
        );
        if (lockedRows && lockedRows.length > 0) lockedCoupon = lockedRows[0];
      } catch (lockErr) {
        // Falls back to an unlocked read (still validated below); make the degradation visible.
        console.warn('[Order] Coupon row lock unavailable, validating without FOR UPDATE:', lockErr.message);
      }

      const couponCheck = await couponService.validateCoupon(codeStr, subtotalPaise, activeStoreId, customerId, null, lockedCoupon);

      if (!couponCheck.valid) {
        const err = new Error(couponCheck.message || 'Invalid coupon code.');
        err.statusCode = 400;
        throw err;
      }

      validatedCoupon = couponCheck.coupon;
      discountPaise = activeStoreId === 2 ? (validatedCoupon.discount_paise || 0) : (validatedCoupon.discount_rupees !== undefined ? validatedCoupon.discount_rupees : (validatedCoupon.discount_value || 0));

      // Merchandise discount is strictly capped at the gross merchandise subtotal
      if (discountPaise > subtotalPaise) {
        discountPaise = subtotalPaise;
      }
    }

    // 6. Server-side shipping fee calculation (store-scoped)
    // CRITICAL COMMERCIAL RULE: Free shipping eligibility is based strictly on the
    // GROSS MERCHANDISE SUBTOTAL (subtotalPaise) BEFORE any coupon/product discounts.
    let shippingChargePaise = 0;
    let actualShippingCostPaise = 0;
    let shippingSubsidyPaise = 0;
    if (activeStoreId === 2) {
      const shiprocketService = require('./shiprocketService');
      if (shiprocketService.getShiprocketConfig().configured) {
        const magicCheckoutService = require('./magicCheckoutService');
        const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
          deliveryPincode: cleanPin,
          region: state.trim(),
          subtotalPaise,
          allowCod: false
        });
        if (!quote.available) {
          const err = new Error(quote.message || 'Live Shiprocket serviceability is temporarily unavailable.');
          err.statusCode = 503;
          throw err;
        }
        if (!quote.serviceable) {
          const err = new Error(`Delivery is not serviceable for PIN code ${cleanPin}.`);
          err.statusCode = 400;
          throw err;
        }
        shippingChargePaise = quote.shipping_fee_paise || 0;
        actualShippingCostPaise = quote.actual_shipping_cost_paise || 0;
        shippingSubsidyPaise = quote.prepaid_subsidy_paise || 0;
      } else {
        const shippingCheck = await shippingService.calculateShippingFee({
          subtotal: subtotalPaise,
          region: state.trim(),
          storeId: activeStoreId
        });
        shippingChargePaise = shippingCheck.shipping_fee || 0;
      }
    } else {
      const shippingCheck = await shippingService.calculateShippingFee({
        subtotal: subtotalPaise,
        region: state.trim(),
        storeId: activeStoreId
      });
      shippingChargePaise = shippingCheck.shipping_fee || 0;
    }

    // 7. Server-side GST and total calculation
    const discountedSubtotalPaise = Math.max(0, subtotalPaise - discountPaise);
    const totalPricePaise = discountedSubtotalPaise + shippingChargePaise;

    const maxTotal = activeStoreId === 2 ? (MAX_ORDER_TOTAL_RUPEES * 100) : MAX_ORDER_TOTAL_RUPEES;
    if (totalPricePaise > maxTotal) {
      const err = new Error(`Order total cannot exceed ₹${MAX_ORDER_TOTAL_RUPEES}.`);
      err.statusCode = 400;
      throw err;
    }

    if (String(payment_method || '').trim().toUpperCase() === 'COD') {
      const storeName = activeStoreId === 2 ? 'THE MARSHANS' : 'CHIPAKK';
      const err = new Error(`${storeName} does not offer Cash on Delivery. Please pay securely using Razorpay.`);
      err.statusCode = 400;
      throw err;
    }

    const defaultPaymentMethod = 'ONLINE';
    const rawPaymentMethod = String(payment_method || defaultPaymentMethod).toUpperCase();
    const safePaymentMethod = ALLOWED_PAYMENT_METHODS.includes(rawPaymentMethod)
      ? rawPaymentMethod
      : defaultPaymentMethod;

    // 7.1 Authoritative GST (inclusive): per-line HSN + rate snapshot, discount allocated across lines, shipping taxed
    //     as a composite supply, CGST+SGST vs IGST from supplier state vs place of supply. The storefront runs the
    //     identical core (taxCore.js), so what the customer sees is what is stored.
    const orderTax = core.computeOrderTax({
      lines: validatedItems.map((it, idx) => ({ key: idx, gross: it.total_price, rate: it.tax_cfg.rate, hsn: it.tax_cfg.hsn })),
      discount: discountPaise,
      shipping: shippingChargePaise,
      gstEnabled: taxProfile.gst_enabled,
      defaultRate: taxProfile.default_gst_rate,
      sellerState: taxProfile.seller_state_code,
      customerState: state.trim()
    });
    if (orderTax.totals.total_value !== totalPricePaise ||
        (taxProfile.gst_enabled && orderTax.supply_type === 'UNDETERMINED') ||
        orderTax.totals.taxable_value + orderTax.totals.tax !== totalPricePaise) {
      console.error('[GST] Tax computation did not reconcile with the order total', { totalPricePaise, totals: orderTax.totals, supply: orderTax.supply_type });
      const err = new Error('We could not complete the tax calculation for this order. Please try again.');
      err.statusCode = 500;
      throw err;
    }
    validatedItems.forEach((it, idx) => { it.tax = orderTax.lines[idx]; });
    const placeOfSupplyName = core.stateNameFromCode(orderTax.place_of_supply_code) || state.trim();

    // 8. Generate order number (CHP for CHIPAKK, MRSH for THE MARSHANS)
    const timestampPart = Date.now().toString().slice(-6);
    const randomPart = Math.floor(1000 + Math.random() * 9000);
    const orderPrefix = activeStoreId === 2 ? 'MRSH' : 'CHP';
    const orderNumber = `${orderPrefix}-${timestampPart}${randomPart}`;

    // 9. Shipping address snapshot JSON
    const shippingSnapshot = {
      name: recipientName.trim(),
      phone: cleanPhone,
      email: shipping_address.email || buyerEmail,
      address: streetAddress.trim(),
      address_line1: String(shipping_address.address_line1 || shipping_address.addressLine1 || streetAddress).trim(),
      address_line2: String(shipping_address.address_line2 || shipping_address.addressLine2 || '').trim(),
      city: city.trim(),
      state: state.trim(),
      pincode: cleanPin,
      country: country ? country.trim() : 'India'
    };

    // 10. Insert into orders table (check for columns dynamically)
    const storeConsent = (activeStoreId === 1 || activeStoreId === 2)
      ? whatsappConsentService.parseCheckoutConsent({
          payload: orderPayload,
          expectedSource: activeStoreId === 1 ? 'store1_retail_api' : 'store2_retail_api',
          buyerPhone,
          recipientPhone: cleanPhone
        })
      : { present: false };

    let hasPhoneCol = false;
    let hasStoreIdCol = true;
    let hasTaxCols = false;
    let hasShippingMethodCol = false;
    let hasActualShippingCols = false;
    let hasConsentCols = false;

    try {
      const [orderCols] = await connection.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'"
      );
      const colNames = (orderCols || []).map(c => c.COLUMN_NAME.toLowerCase());
      hasPhoneCol = colNames.includes('customer_phone');
      hasStoreIdCol = colNames.includes('store_id');
      hasTaxCols = colNames.includes('tax_amount');
      hasShippingMethodCol = colNames.includes('shipping_method');
      hasActualShippingCols = colNames.includes('actual_shipping_cost') && colNames.includes('shipping_subsidy');
      hasConsentCols = colNames.includes('whatsapp_opt_in') && colNames.includes('whatsapp_consent_at') && colNames.includes('whatsapp_consent_phone');
    } catch (e) { }
    const hasSnapshotCols = taxSupport.orderSnapshot;

    const orderColumns = [
      'order_number', 'customer_id', 'customer_email', 'customer_name'
    ];
    const orderPlaceholders = ['?', '?', '?', '?'];
    const orderParams = [
      orderNumber,
      customerId,
      buyerEmail,
      buyerName
    ];

    if (hasStoreIdCol) {
      orderColumns.push('store_id');
      orderPlaceholders.push('?');
      orderParams.push(activeStoreId);
    }

    if (hasPhoneCol) {
      orderColumns.push('customer_phone');
      orderPlaceholders.push('?');
      orderParams.push(buyerPhone);
    }

    orderColumns.push('shipping_address');
    orderPlaceholders.push('?');
    orderParams.push(JSON.stringify(shippingSnapshot));

    if (hasShippingMethodCol) {
      orderColumns.push('shipping_method');
      orderPlaceholders.push('?');
      orderParams.push('standard');
    }

    if (hasActualShippingCols && activeStoreId === 2) {
      orderColumns.push('actual_shipping_cost', 'actual_cod_cost', 'shipping_subsidy');
      orderPlaceholders.push('?', '0', '?');
      orderParams.push(actualShippingCostPaise, shippingSubsidyPaise);
    }

    let initialFulfillmentStatus = safePaymentMethod === 'COD' ? 'PROCESSING' : 'NEW';
    try {
      const [fsCol] = await connection.execute(
        "SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'fulfillment_status' LIMIT 1"
      );
      const colType = String(fsCol?.[0]?.COLUMN_TYPE || '');
      if (colType && !colType.includes("'NEW'")) {
        initialFulfillmentStatus = safePaymentMethod === 'COD' ? 'processing' : 'pending';
      }
    } catch (_) {}
    orderColumns.push('payment_method', 'payment_status', 'fulfillment_status', 'subtotal', 'discount_total', 'shipping_charge');
    orderPlaceholders.push('?', "'pending'", '?', '?', '?', '?');
    orderParams.push(
      safePaymentMethod,
      initialFulfillmentStatus,
      subtotalPaise,
      discountPaise,
      shippingChargePaise
    );

    if (hasTaxCols) {
      orderColumns.push('tax_amount', 'cgst_amount', 'sgst_amount', 'igst_amount');
      orderPlaceholders.push('?', '?', '?', '?');
      orderParams.push(
        orderTax.totals.tax,
        orderTax.totals.cgst,
        orderTax.totals.sgst,
        orderTax.totals.igst
      );
    }

    if (hasSnapshotCols) {
      orderColumns.push('supplier_legal_name', 'supplier_trade_name', 'supplier_gstin', 'supplier_address', 'supplier_state', 'supplier_state_code',
        'place_of_supply', 'place_of_supply_code', 'tax_supply_type', 'tax_pricing_mode', 'recipient_gstin',
        'shipping_taxable_value', 'shipping_tax_rate', 'shipping_tax_amount', 'shipping_cgst_amount', 'shipping_sgst_amount', 'shipping_igst_amount');
      orderPlaceholders.push('?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?');
      orderParams.push(
        taxProfile.legal_supplier_name, taxProfile.trade_name, taxProfile.gstin, taxProfile.seller_address,
        taxProfile.seller_state, taxProfile.seller_state_code,
        placeOfSupplyName, orderTax.place_of_supply_code || null, orderTax.supply_type, orderTax.pricing_mode, recipientGstin,
        orderTax.shipping.taxable, orderTax.shipping.rate, orderTax.shipping.tax, orderTax.shipping.cgst, orderTax.shipping.sgst, orderTax.shipping.igst
      );
    }

    orderColumns.push('total_price', 'coupon_code');
    orderPlaceholders.push('?', '?');
    orderParams.push(
      totalPricePaise,
      validatedCoupon ? validatedCoupon.code : null
    );

    if ((activeStoreId === 1 || activeStoreId === 2) && hasConsentCols && storeConsent.present) {
      orderColumns.push(
        'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
        'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
      );
      orderPlaceholders.push('?', '?', '?', '?', '?', '?');
      orderParams.push(
        storeConsent.order_updates_granted ? 1 : 0,
        storeConsent.feedback_granted ? 1 : 0,
        storeConsent.bound_phone || null,
        storeConsent.consent_at || null,
        storeConsent.consent_source || null,
        storeConsent.wording_version || null
      );
    }

    const orderInsertQuery = `INSERT INTO orders (${orderColumns.join(', ')}) VALUES (${orderPlaceholders.join(', ')})`;
    const [orderResult] = await connection.execute(orderInsertQuery, orderParams);
    const orderId = orderResult.insertId;

    if ((activeStoreId === 1 || activeStoreId === 2) && storeConsent.present) {
      await whatsappConsentService.persistOrderConsentEvents({
        connection,
        storeId: activeStoreId,
        customerId,
        orderId,
        isCustomForge: false,
        consent: storeConsent
      });
    }

    // 11. Insert order items (Hybrid Architecture Bridge & Tax Snapshot)
    let hasMarshansProductCol = false;
    let hasItemTaxCols = false;

    try {
      const [colCheck] = await connection.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items'"
      );
      const colNames = (colCheck || []).map(c => c.COLUMN_NAME.toLowerCase());
      hasMarshansProductCol = colNames.includes('marshans_product_id');
      hasItemTaxCols = colNames.includes('tax_amount');
    } catch (_) { }

    for (const it of validatedItems) {
      const itemTax = it.tax; // computed once for the whole order (line taxes sum exactly to the order tax)

      const itemCols = ['order_id', 'product_id'];
      const itemVals = ['?', '?'];
      const itemParams = [orderId, hasMarshansProductCol ? it.product_id : (it.product_id || it.marshans_product_id)];

      if (hasMarshansProductCol) {
        itemCols.push('marshans_product_id');
        itemVals.push('?');
        itemParams.push(it.marshans_product_id);
      }

      itemCols.push('variant_id', 'product_name', 'sku');
      itemVals.push('?', '?', '?');
      itemParams.push(it.variant_id, it.product_name, it.sku);

      if (hasItemTaxCols) {
        itemCols.push('hsn_code', 'tax_rate', 'tax_amount');
        itemVals.push('?', '?', '?');
        itemParams.push(it.tax_cfg.hsn, itemTax.rate, itemTax.tax);
      }

      if (taxSupport.itemSplit) {
        itemCols.push('discount_allocated', 'taxable_value', 'cgst_amount', 'sgst_amount', 'igst_amount');
        itemVals.push('?', '?', '?', '?', '?');
        itemParams.push(itemTax.discount_allocated, itemTax.taxable, itemTax.cgst, itemTax.sgst, itemTax.igst);
      }

      itemCols.push('admin_product_id_snapshot', 'variant_options', 'unit_price', 'quantity', 'total_price');
      itemVals.push('?', '?', '?', '?', '?');
      itemParams.push(it.admin_product_id_snapshot, it.variant_options, it.unit_price, it.quantity, it.total_price);

      const itemInsertQuery = `INSERT INTO order_items (${itemCols.join(', ')}) VALUES (${itemVals.join(', ')})`;
      const [itemRes] = await connection.execute(itemInsertQuery, itemParams);

      if (it.custom_design_data && itemRes && itemRes.insertId) {
        try {
          await connection.execute(`
            INSERT INTO order_item_custom_designs (
              order_item_id, file_role, storage_path, image_url, original_filename, file_type, file_size_bytes, verification_status, uploaded_at
            ) VALUES (?, 'original_upload', ?, ?, ?, 'image/png', 0, 'PENDING', NOW())
          `, [
            itemRes.insertId,
            it.custom_design_data.storagePath || '',
            it.custom_design_data.uploadedPreviewUrl || '',
            it.custom_design_data.fileName || 'custom-artwork.png'
          ]);
        } catch (customErr) {
          console.warn('[OrderItemCustomDesign Insert Warning]', customErr.message);
        }
      }
    }

    // 12. Record coupon usage (lifecycle: reserved for online pending, consumed for COD)
    if (validatedCoupon) {
      const isCod = safePaymentMethod === 'COD';
      const initialUsageStatus = isCod ? 'consumed' : 'reserved';

      let hasUsageStatusCol = false;
      try {
        const [usageCols] = await connection.execute(
          "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'coupon_usage' AND COLUMN_NAME = 'status'"
        );
        hasUsageStatusCol = usageCols && usageCols.length > 0;
      } catch (_) {}

      if (hasUsageStatusCol) {
        await connection.execute(
          'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount, status, reserved_at) VALUES (?, ?, ?, ?, ?, NOW())',
          [validatedCoupon.id, orderId, customerId, discountPaise, initialUsageStatus]
        );
      } else {
        await connection.execute(
          'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount) VALUES (?, ?, ?, ?)',
          [validatedCoupon.id, orderId, customerId, discountPaise]
        );
      }

      if (isCod) {
        await connection.execute(
          'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?',
          [validatedCoupon.id]
        );
      }
    }

    // 13. Record initial chronological status transition
    await recordOrderStatusHistory(orderId, 'ORDER PLACED', {
      changed_by: 'Customer',
      note: 'Order placed by customer checkout'
    }, connection);

    // 14. Convert & clear persistent cart atomically if order originated from a cart
    if (orderPayload?.cart_id) {
      const [convertedCart] = await connection.execute(
        'UPDATE carts SET status = "converted" WHERE id = ? AND user_id = ? AND store_id = ? AND status = "active"',
        [orderPayload.cart_id, customerId, activeStoreId]
      );
      if (!convertedCart.affectedRows) {
        const err = new Error('Cart could not be converted for this customer and store.');
        err.statusCode = 409;
        throw err;
      }
      await connection.execute('DELETE FROM cart_items WHERE cart_id = ?', [orderPayload.cart_id]);
    }

    await connection.commit();
    connection.release();

    const createdOrder = await getOrderById(orderId, activeStoreId);

    // Asynchronously dispatch WhatsApp order confirmation for Store 1 & Store 2 if paid (non-blocking)
    if (activeStoreId === 1 || activeStoreId === 2) {
      try {
        const whatsappNotificationService = require('./whatsappNotificationService');
        whatsappNotificationService.notifyOrderConfirmation({
          order: createdOrder,
          orderId,
          storeId: activeStoreId,
          isCustomForge: false
        }).catch((waErr) => console.warn(`[WhatsApp Order Create Error] Order ${orderId}:`, waErr.message));
      } catch (err) {
        console.warn(`[WhatsApp Order Create Init Error] Order ${orderId}:`, err.message);
      }
    }

    // Store ID 2 ONLY: non-blocking, idempotent FCM admin alert (Store 1 untouched)
    if (activeStoreId === 2) {
      try {
        const adminPushService = require('./adminPushService');
        adminPushService.notifyNewMarshansOrder({
          order: createdOrder,
          orderId,
          storeId: 2,
          isCustomForge: false
        }).catch((pErr) => console.warn(`[AdminPush Retail Order Error] Order ${orderId}:`, pErr.message));
      } catch (_) {}
    }

    return createdOrder;
  } catch (error) {
    await connection.rollback();
    connection.release();
    throw error;
  }
};

/**
 * Normalize a Custom Forge order into the unified customer order schema
 */
const normalizeCustomForgeOrder = (cfOrder) => {
  if (!cfOrder) return null;
  const isRefunded = cfOrder.payment_status === 'refunded';
  const isPaid = cfOrder.payment_status === 'paid';
  const isConfirmedCod = String(cfOrder.payment_method || '').toUpperCase() === 'COD' && cfOrder.payment_status !== 'failed' && !isRefunded;
  const rawStatus = cfOrder.production_status || cfOrder.fulfillment_status || 'order_placed';
  const authoritativeStatus = isRefunded
    ? (rawStatus || 'refunded')
    : (isPaid || isConfirmedCod)
      ? rawStatus
      : (cfOrder.payment_status === 'failed' ? 'payment_failed' : 'pending_payment');

  const shippingAddr = typeof cfOrder.shipping_address === 'string'
    ? safeJsonParse(cfOrder.shipping_address, null)
    : (cfOrder.shipping_address || null);

  const rawSubtotal = parseInt(cfOrder.subtotal, 10) || 0;
  const rawShipping = parseInt(cfOrder.shipping_charge, 10) || 0;
  const rawCodFee = parseInt(cfOrder.cod_fee, 10) || 0;
  const rawTotal = parseInt(cfOrder.total_price, 10) || 0;
  let rawDiscount = parseInt(cfOrder.discount_total, 10);
  if (isNaN(rawDiscount)) {
    rawDiscount = Math.max(0, (rawSubtotal + rawShipping + rawCodFee) - rawTotal);
  }

  return {
    id: cfOrder.id,
    order_number: cfOrder.order_number,
    store_id: 2,
    customer_id: cfOrder.customer_id,
    customer_name: cfOrder.customer_name,
    customer_email: cfOrder.customer_email,
    customer_phone: cfOrder.customer_phone || (shippingAddr?.phone || ''),
    shipping_address: shippingAddr,
    payment_method: cfOrder.payment_method || 'ONLINE',
    payment_status: cfOrder.payment_status || 'pending',
    fulfillment_status: authoritativeStatus,
    production_status: authoritativeStatus,
    status: authoritativeStatus,
    subtotal: rawSubtotal,
    subtotal_rupees: cfOrder.subtotal_rupees !== undefined ? cfOrder.subtotal_rupees : Math.round(rawSubtotal / 100),
    discount_total: rawDiscount,
    discount_total_rupees: cfOrder.discount_total_rupees !== undefined ? cfOrder.discount_total_rupees : Math.round(rawDiscount / 100),
    shipping_charge: rawShipping,
    shipping_charge_rupees: cfOrder.shipping_charge_rupees !== undefined ? cfOrder.shipping_charge_rupees : Math.round(rawShipping / 100),
    cod_fee: rawCodFee,
    cod_fee_rupees: cfOrder.cod_fee_rupees !== undefined ? cfOrder.cod_fee_rupees : Math.round(rawCodFee / 100),
    total_price: rawTotal,
    total_price_rupees: cfOrder.total_price_rupees !== undefined ? cfOrder.total_price_rupees : Math.round(rawTotal / 100),
    coupon_code: cfOrder.coupon_code || null,
    courier: cfOrder.courier_name || cfOrder.courier || null,
    courier_name: cfOrder.courier_name || cfOrder.courier || null,
    tracking_no: cfOrder.awb_code || cfOrder.tracking_no || null,
    awb_code: cfOrder.awb_code || cfOrder.tracking_no || null,
    ship_date: cfOrder.pickup_scheduled_date || cfOrder.ship_date || null,
    shiprocket_status: cfOrder.shiprocket_status || null,
    pickup_status: cfOrder.pickup_status || null,
    pickup_scheduled_date: cfOrder.pickup_scheduled_date || null,
    refund_id: cfOrder.refund_id || null,
    refund_amount: parseInt(cfOrder.refund_amount, 10) || 0,
    refund_amount_rupees: cfOrder.refund_amount_rupees !== undefined ? cfOrder.refund_amount_rupees : Math.round((parseInt(cfOrder.refund_amount, 10) || 0) / 100),
    refund_status: cfOrder.refund_status || null,
    refunded_at: cfOrder.refunded_at || null,
    created_at: cfOrder.created_at,
    updated_at: cfOrder.updated_at,
    is_custom_forge: true,
    item_count: Array.isArray(cfOrder.items) ? cfOrder.items.length : 1,
    items: (cfOrder.items || []).map(it => {
      const prodName = it.product_name_snapshot || it.product_name || 'Lady Justice Statue';
      const sku = it.variant_sku_snapshot || it.sku || '';
      const sizeLabel = it.size_label_snapshot || it.size_label || it.finishing || '';
      const customData = it.customization || (it.custom_mode_enabled ? {
        name: it.engraved_name,
        designation: it.engraved_designation,
        material: it.nameplate_material,
        status: it.verification_status
      } : null);
      const mat = it.nameplate_material || (customData ? customData.material : null) || (it.custom_mode_enabled ? 'Custom Nameplate' : null);

        const resolvedImg = customForgeService.resolveCustomForgeProductImage(it, it.hero_image_url);
        return {
          id: it.id,
          order_id: it.order_id || cfOrder.id,
          product_id: it.product_id,
          variant_id: it.variant_id,
          product_name: prodName,
          name: prodName,
          sku,
          size_label: sizeLabel,
          finishing: sizeLabel,
          height_mm: it.height_mm_snapshot || it.height_mm || null,
          unit_price: parseInt(it.unit_price, 10) || 0,
          quantity: parseInt(it.quantity, 10) || 1,
          total_price: parseInt(it.total_price, 10) || 0,
          unit_price_rupees: it.unit_price_rupees !== undefined ? it.unit_price_rupees : Math.round((parseInt(it.unit_price, 10) || 0) / 100),
          total_price_rupees: it.total_price_rupees !== undefined ? it.total_price_rupees : Math.round((parseInt(it.total_price, 10) || 0) / 100),
          img: resolvedImg,
          product_image: resolvedImg,
        material: mat,
        nameplate_material: it.nameplate_material || (customData ? customData.material : null),
        customization: customData,
        variant_options: {
          size: sizeLabel,
          height_mm: it.height_mm_snapshot || it.height_mm || null,
          nameplate: customData
        }
      };
    }),
    status_history: cfOrder.status_history || []
  };
};

/**
 * Helper to extract email safely from a shipping address string or object.
 * Handles normal JSON, double-stringified JSON, and regex fallback without calling MySQL JSON functions.
 */
const extractEmailFromAddress = (addr) => {
  if (!addr) return '';
  if (typeof addr === 'object' && addr !== null) {
    return addr.email ? String(addr.email).toLowerCase().trim() : '';
  }
  if (typeof addr === 'string') {
    try {
      let parsed = JSON.parse(addr);
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) {}
      }
      if (parsed && typeof parsed === 'object' && parsed.email) {
        return String(parsed.email).toLowerCase().trim();
      }
    } catch (_) {}
    const match = addr.match(/"email"\s*:\s*"([^"\\]+)"/i);
    if (match && match[1]) return match[1].toLowerCase().trim();
  }
  return '';
};

/**
 * Fetch orders for a specific authenticated customer
 */
const getCustomerOrders = async (firebaseUserOrUid, { limit = 20, offset = 0, store_id = 1 } = {}) => {
  if (!firebaseUserOrUid) return { total: 0, limit, offset, orders: [] };

  const firebaseUid = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null
    ? (firebaseUserOrUid.uid || '')
    : String(firebaseUserOrUid || '').trim();

  const authEmail = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null && firebaseUserOrUid.email
    ? String(firebaseUserOrUid.email).trim().toLowerCase()
    : '';

  const authUserPayload = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null
    ? firebaseUserOrUid
    : { uid: firebaseUid };

  let customerId = null;
  let customerEmail = authEmail;

  // 1. Resolve or bind customer record using authoritative customerService
  try {
    const customerService = require('./customerService');
    const resolvedCustomer = await customerService.resolveOrCreateCustomer(authUserPayload);
    if (resolvedCustomer) {
      customerId = resolvedCustomer.id;
      if (!customerEmail && resolvedCustomer.email) {
        customerEmail = String(resolvedCustomer.email).trim().toLowerCase();
      }
    }
  } catch (resolveErr) {
    console.warn('[orderService.getCustomerOrders] Auto-resolve customer warning:', resolveErr.message);
  }

  // Fallback to direct lookup by firebase_uid if resolveOrCreateCustomer did not return an id
  if (!customerId && firebaseUid) {
    try {
      const [userRows] = await pool.execute(
        'SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1',
        [firebaseUid]
      );
      if (userRows && userRows.length > 0) {
        customerId = userRows[0].id;
        if (!customerEmail && userRows[0].email) {
          customerEmail = String(userRows[0].email).trim().toLowerCase();
        }
      }
    } catch (dbErr) {
      console.warn('[orderService.getCustomerOrders] Direct user lookup warning:', dbErr.message);
    }
  }

  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);
  const targetStoreId = parseInt(store_id, 10) === 2 ? 2 : 1;

  // Find all candidate customer IDs belonging to this user (matches historical orders across linked profiles)
  let candidateCustomerIds = customerId ? [Number(customerId)] : [];
  let addressMatchedOrderIds = { retail: [], customForge: [] };

  if (customerEmail) {
    try {
      const [emailUserRows] = await pool.execute(
        'SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?)',
        [customerEmail]
      );
      if (emailUserRows && emailUserRows.length > 0) {
        for (const u of emailUserRows) {
          const numId = Number(u.id);
          if (!candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}

    // Resolve historical customer_id from retail orders where customer_email matches exactly
    try {
      const [histOrderRows] = await pool.execute(
        'SELECT DISTINCT customer_id FROM orders WHERE customer_id IS NOT NULL AND customer_id > 0 AND LOWER(TRIM(COALESCE(customer_email, ""))) = LOWER(TRIM(?))',
        [customerEmail]
      );
      if (histOrderRows && histOrderRows.length > 0) {
        for (const r of histOrderRows) {
          const numId = Number(r.customer_id);
          if (numId && !candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}

    // Resolve historical customer_id from Custom Forge orders where customer_email matches exactly
    try {
      const [histCfRows] = await pool.execute(
        'SELECT DISTINCT customer_id FROM custom_forge_orders WHERE customer_id IS NOT NULL AND customer_id > 0 AND LOWER(TRIM(COALESCE(customer_email, ""))) = LOWER(TRIM(?))',
        [customerEmail]
      );
      if (histCfRows && histCfRows.length > 0) {
        for (const r of histCfRows) {
          const numId = Number(r.customer_id);
          if (numId && !candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}

    // For Store 2, inspect historical orders where header customer_email is blank and email exists in shipping_address snapshot
    if (targetStoreId === 2) {
      try {
        const [cfAddrRows] = await pool.execute(
          'SELECT id, customer_id, shipping_address FROM custom_forge_orders WHERE store_id = 2 AND (customer_email IS NULL OR customer_email = "") AND shipping_address IS NOT NULL'
        );
        for (const row of cfAddrRows) {
          const em = extractEmailFromAddress(row.shipping_address);
          if (em && em === customerEmail) {
            addressMatchedOrderIds.customForge.push(row.id);
            if (row.customer_id && !candidateCustomerIds.includes(Number(row.customer_id))) {
              candidateCustomerIds.push(Number(row.customer_id));
            }
          }
        }
      } catch (_) {}

      try {
        const [retAddrRows] = await pool.execute(
          'SELECT id, customer_id, shipping_address FROM orders WHERE store_id = 2 AND (customer_email IS NULL OR customer_email = "") AND shipping_address IS NOT NULL'
        );
        for (const row of retAddrRows) {
          const em = extractEmailFromAddress(row.shipping_address);
          if (em && em === customerEmail) {
            addressMatchedOrderIds.retail.push(row.id);
            if (row.customer_id && !candidateCustomerIds.includes(Number(row.customer_id))) {
              candidateCustomerIds.push(Number(row.customer_id));
            }
          }
        }
      } catch (_) {}
    }
  }

  if (candidateCustomerIds.length === 0 && !customerEmail && addressMatchedOrderIds.retail.length === 0 && addressMatchedOrderIds.customForge.length === 0) {
    return { total: 0, limit: parsedLimit, offset: parsedOffset, orders: [] };
  }

  // -------------------------------------------------------------
  // STORE 1 (CHIPAKK): 100% UNTOUCHED LEGACY PATH
  // -------------------------------------------------------------
  if (targetStoreId === 1) {
    const storeCondition = '(store_id = 1 OR store_id IS NULL)';
    const idPlaceholders = candidateCustomerIds.length > 0
      ? candidateCustomerIds.map(() => '?').join(',')
      : '0';
    const countQuery = `SELECT COUNT(*) AS total FROM orders WHERE customer_id IN (${idPlaceholders}) AND ${storeCondition}`;
    const [countRows] = await pool.execute(countQuery, candidateCustomerIds);
    const total = countRows[0]?.total || 0;

    const oStoreCondition = '(o.store_id = 1 OR o.store_id IS NULL)';
    const queryParams = [...candidateCustomerIds, parsedLimit, parsedOffset];

    const query = `
      SELECT
        o.id,
        o.order_number,
        o.customer_id,
        o.customer_name,
        o.customer_email,
        COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, '$.phone')), '') AS customer_phone,
        o.shipping_address,
        o.payment_method,
        o.payment_status,
        o.fulfillment_status,
        o.subtotal,
        o.discount_total,
        o.shipping_charge,
        o.total_price,
        o.coupon_code,
        o.courier,
        o.tracking_no,
        o.ship_date,
        o.created_at,
        COALESCE(o.store_id, 1) AS store_id,
        (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count
      FROM orders o
      WHERE o.customer_id IN (${idPlaceholders}) AND ${oStoreCondition}
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await pool.execute(query, queryParams);

    let itemsByOrderId = {};
    if (rows.length > 0) {
      try {
        const hasMarshansProductCol = await checkHasMarshansOrderCol();
        const orderIds = rows.map(r => r.id);
        const placeholders = orderIds.map(() => '?').join(',');
        const [allItemRows] = await pool.execute(`
          SELECT
            oi.id,
            oi.order_id,
            oi.product_id,
            ${hasMarshansProductCol ? 'oi.marshans_product_id,' : 'NULL AS marshans_product_id,'}
            oi.variant_id,
            oi.product_name,
            oi.sku,
            oi.variant_options,
            oi.unit_price,
            oi.quantity,
            oi.total_price,
            COALESCE(
              (SELECT image_url FROM product_images WHERE product_id = oi.product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),
              ${hasMarshansProductCol ? '(SELECT image_url FROM marshans_product_images WHERE product_id = oi.marshans_product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),' : ''}
              NULL
            ) AS product_image
          FROM order_items oi
          WHERE oi.order_id IN (${placeholders})
          ORDER BY oi.id ASC
        `, orderIds);

        for (const item of allItemRows) {
          if (!itemsByOrderId[item.order_id]) itemsByOrderId[item.order_id] = [];
          itemsByOrderId[item.order_id].push({
            ...item,
            product_id: item.marshans_product_id || item.product_id,
            marshans_product_id: item.marshans_product_id || null,
            img: item.product_image || null,
            variant_options: safeJsonParse(item.variant_options, null)
          });
        }
      } catch (itemErr) {
        console.warn('[orderService.getCustomerOrders] Could not fetch preview items:', itemErr.message);
      }
    }

    const orders = rows.map(r => {
      const isStore2 = false;
      const rawTotalPrice = parseInt(r.total_price, 10) || 0;
      const rawSubtotal = parseInt(r.subtotal, 10) || 0;
      const rawDiscount = parseInt(r.discount_total, 10) || 0;
      const rawShipping = parseInt(r.shipping_charge, 10) || 0;
      const orderItems = itemsByOrderId[r.id] || [];

      return {
        ...r,
        shipping_address: safeJsonParse(r.shipping_address, null),
        total_price_rupees: rawTotalPrice,
        subtotal_rupees: rawSubtotal,
        discount_total_rupees: rawDiscount,
        shipping_charge_rupees: rawShipping,
        items: orderItems.map(item => ({
          ...item,
          unit_price_rupees: parseInt(item.unit_price, 10) || 0,
          total_price_rupees: parseInt(item.total_price, 10) || 0
        }))
      };
    });

    return {
      total,
      limit: parsedLimit,
      offset: parsedOffset,
      orders
    };
  }

  // -------------------------------------------------------------
  // STORE 2 (THE MARSHANS): UNIFIED RETAIL + CUSTOM FORGE RETRIEVAL
  // -------------------------------------------------------------
  let retailOrdersFormatted = [];
  let cfOrdersFormatted = [];

  let cfTablesExist = false;
  try {
    const [tRows] = await pool.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders'"
    );
    cfTablesExist = tRows && tRows.length > 0;
  } catch (_) {}

  // 1. Build Retail Order Query for Store 2
  const retailConditions = [];
  const retailParams = [];

  if (candidateCustomerIds.length > 0) {
    const idPlaceholders = candidateCustomerIds.map(() => '?').join(',');
    retailConditions.push(`customer_id IN (${idPlaceholders})`);
    retailParams.push(...candidateCustomerIds);
  }

  if (customerEmail) {
    retailConditions.push(`LOWER(TRIM(COALESCE(customer_email, ''))) = LOWER(TRIM(?))`);
    retailParams.push(customerEmail);
  }

  if (addressMatchedOrderIds.retail.length > 0) {
    const addrPlaceholders = addressMatchedOrderIds.retail.map(() => '?').join(',');
    retailConditions.push(`id IN (${addrPlaceholders})`);
    retailParams.push(...addressMatchedOrderIds.retail);
  }

  let retailTotal = 0;
  let retailRows = [];

  if (retailConditions.length > 0) {
    try {
      const [retailCountRows] = await pool.execute(
        `SELECT COUNT(*) AS total FROM orders WHERE (${retailConditions.join(' OR ')}) AND store_id = 2`,
        retailParams
      );
      retailTotal = retailCountRows[0]?.total || 0;

      if (retailTotal > 0) {
        const fetchLimit = parsedOffset + parsedLimit;
        const retailWhere = retailConditions.map(c =>
          c.replace(/\bcustomer_id\b/g, 'o.customer_id')
           .replace(/\bcustomer_email\b/g, 'o.customer_email')
           .replace(/\bid\b/g, 'o.id')
        ).join(' OR ');

        const retailOpsCols = await checkTableOpsCols('orders');
        const retailOpsSql = buildOpsSelectSql('o', retailOpsCols);
        const [rows] = await pool.execute(`
          SELECT
            o.id,
            o.order_number,
            o.customer_id,
            o.customer_name,
            o.customer_email,
            '' AS customer_phone,
            o.shipping_address,
            o.payment_method,
            o.payment_status,
            o.fulfillment_status,
            o.subtotal,
            o.discount_total,
            o.shipping_charge,
            o.total_price,
            o.coupon_code,
            o.courier,
            o.tracking_no,
            o.ship_date,
            ${retailOpsSql},
            o.created_at,
            2 AS store_id,
            (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count
          FROM orders o
          WHERE (${retailWhere}) AND o.store_id = 2
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ?
        `, [...retailParams, fetchLimit]);

        retailRows = rows;
      }
    } catch (retErr) {
      console.error('[orderService.getCustomerOrders] Retail orders query error:', retErr.message);
    }
  }

  if (retailRows.length > 0) {
    let itemsByOrderId = {};
    try {
      const hasMarshansProductCol = await checkHasMarshansOrderCol();
      const orderIds = retailRows.map(r => r.id);
      const placeholders = orderIds.map(() => '?').join(',');
      const [allItemRows] = await pool.execute(`
        SELECT
          oi.id,
          oi.order_id,
          oi.product_id,
          ${hasMarshansProductCol ? 'oi.marshans_product_id,' : 'NULL AS marshans_product_id,'}
          oi.variant_id,
          oi.product_name,
          oi.sku,
          oi.variant_options,
          oi.unit_price,
          oi.quantity,
          oi.total_price,
          COALESCE(
            (SELECT image_url FROM marshans_product_images WHERE product_id = oi.marshans_product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),
            (SELECT image_url FROM product_images WHERE product_id = oi.product_id ORDER BY is_primary DESC, sort_order ASC, id ASC LIMIT 1),
            NULL
          ) AS product_image
        FROM order_items oi
        WHERE oi.order_id IN (${placeholders})
        ORDER BY oi.id ASC
      `, orderIds);

      for (const item of allItemRows) {
        if (!itemsByOrderId[item.order_id]) itemsByOrderId[item.order_id] = [];
        itemsByOrderId[item.order_id].push({
          ...item,
          product_id: item.marshans_product_id || item.product_id,
          marshans_product_id: item.marshans_product_id || null,
          img: item.product_image || null,
          variant_options: safeJsonParse(item.variant_options, null)
        });
      }
    } catch (itemErr) {
      console.warn('[orderService.getCustomerOrders] Could not fetch preview items for Store 2 retail:', itemErr.message);
    }

    retailOrdersFormatted = retailRows.map(r => {
      const rawTotalPrice = parseInt(r.total_price, 10) || 0;
      const rawSubtotal = parseInt(r.subtotal, 10) || 0;
      const rawDiscount = parseInt(r.discount_total, 10) || 0;
      const rawShipping = parseInt(r.shipping_charge, 10) || 0;
      const rawCodFee = parseInt(r.cod_fee, 10) || 0;
      const orderItems = itemsByOrderId[r.id] || [];
      const parsedAddr = safeJsonParse(r.shipping_address, null);
      const isRefunded = r.payment_status === 'refunded';
      const isPaid = r.payment_status === 'paid';
      const isConfirmedCod = String(r.payment_method || '').toUpperCase() === 'COD' && r.payment_status !== 'failed' && !isRefunded;
      const authoritativeFulfillment = isRefunded
        ? (r.fulfillment_status && String(r.fulfillment_status).toUpperCase() !== 'PENDING_PAYMENT' ? r.fulfillment_status : 'refunded')
        : (isPaid || isConfirmedCod)
          ? (r.fulfillment_status || 'order_placed')
          : (r.payment_status === 'failed' ? 'payment_failed' : 'pending_payment');

      return {
        ...r,
        fulfillment_status: authoritativeFulfillment,
        status: authoritativeFulfillment,
        customer_phone: parsedAddr?.phone || parsedAddr?.phoneNumber || r.customer_phone || '',
        shipping_address: parsedAddr,
        total_price_rupees: Math.round(rawTotalPrice / 100),
        subtotal_rupees: Math.round(rawSubtotal / 100),
        discount_total_rupees: Math.round(rawDiscount / 100),
        shipping_charge_rupees: Math.round(rawShipping / 100),
        cod_fee: rawCodFee,
        cod_fee_rupees: Math.round(rawCodFee / 100),
        courier: r.courier_name || r.courier || null,
        courier_name: r.courier_name || r.courier || null,
        tracking_no: r.awb_code || r.tracking_no || null,
        awb_code: r.awb_code || r.tracking_no || null,
        ship_date: r.pickup_scheduled_date || r.ship_date || null,
        shiprocket_status: r.shiprocket_status || null,
        pickup_status: r.pickup_status || null,
        pickup_scheduled_date: r.pickup_scheduled_date || null,
        refund_id: r.refund_id || null,
        refund_amount: parseInt(r.refund_amount, 10) || 0,
        refund_amount_rupees: Math.round((parseInt(r.refund_amount, 10) || 0) / 100),
        refund_status: r.refund_status || null,
        refunded_at: r.refunded_at || null,
        is_custom_forge: false,
        items: orderItems.map(item => ({
          ...item,
          unit_price_rupees: Math.round((parseInt(item.unit_price, 10) || 0) / 100),
          total_price_rupees: Math.round((parseInt(item.total_price, 10) || 0) / 100)
        }))
      };
    });
  }

  // 2. Build Custom Forge Query for Store 2
  const cfConditions = [];
  const cfParams = [];

  if (candidateCustomerIds.length > 0) {
    const idPlaceholders = candidateCustomerIds.map(() => '?').join(',');
    cfConditions.push(`customer_id IN (${idPlaceholders})`);
    cfParams.push(...candidateCustomerIds);
  }

  if (customerEmail) {
    cfConditions.push(`LOWER(TRIM(COALESCE(customer_email, ''))) = LOWER(TRIM(?))`);
    cfParams.push(customerEmail);
  }

  if (addressMatchedOrderIds.customForge.length > 0) {
    const addrPlaceholders = addressMatchedOrderIds.customForge.map(() => '?').join(',');
    cfConditions.push(`id IN (${addrPlaceholders})`);
    cfParams.push(...addressMatchedOrderIds.customForge);
  }

  let cfTotal = 0;
  let cfRows = [];

  if (cfTablesExist && cfConditions.length > 0) {
    try {
      const [cfCountRows] = await pool.execute(
        `SELECT COUNT(*) AS total FROM custom_forge_orders WHERE (${cfConditions.join(' OR ')}) AND store_id = 2`,
        cfParams
      );
      cfTotal = cfCountRows[0]?.total || 0;

      if (cfTotal > 0) {
        const fetchLimit = parsedOffset + parsedLimit;
        const cfWhere = cfConditions.map(c =>
          c.replace(/\bcustomer_id\b/g, 'o.customer_id')
           .replace(/\bcustomer_email\b/g, 'o.customer_email')
           .replace(/\bid\b/g, 'o.id')
        ).join(' OR ');

        const cfOpsCols = await checkTableOpsCols('custom_forge_orders');
        const cfOpsSql = buildOpsSelectSql('o', cfOpsCols, { includeLegacyCourierCols: true });
        const [rows] = await pool.execute(`
          SELECT
            o.id,
            o.order_number,
            o.customer_id,
            o.customer_name,
            o.customer_email,
            o.customer_phone,
            o.shipping_address,
            o.payment_method,
            o.payment_status,
            o.production_status,
            o.subtotal,
            o.shipping_charge,
            o.total_price,
            o.gateway_order_id,
            ${cfOpsSql},
            o.created_at,
            2 AS store_id
          FROM custom_forge_orders o
          WHERE (${cfWhere}) AND o.store_id = 2
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ?
        `, [...cfParams, fetchLimit]);

        cfRows = rows;
      }

      if (cfRows.length > 0) {
        const cfOrderIds = cfRows.map(r => r.id);
        const placeholders = cfOrderIds.map(() => '?').join(',');

        let hasSecondCols = false;
        try {
          const [checkCols] = await pool.execute(
            "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_order_customizations' AND COLUMN_NAME = 'second_customer_name'"
          );
          hasSecondCols = checkCols && checkCols.length > 0;
        } catch (_) {}

        const secondColsSelect = hasSecondCols
          ? 'oc.second_customer_name, oc.second_customer_designation,'
          : 'NULL AS second_customer_name, NULL AS second_customer_designation,';

        // 1. Fetch line items and customization snapshots
        const [cfItemRows] = await pool.execute(`
          SELECT
            oi.id,
            oi.order_id,
            oi.product_id,
            oi.variant_id,
            oi.product_name_snapshot,
            oi.variant_sku_snapshot,
            oi.size_label_snapshot,
            oi.height_mm_snapshot,
            oi.unit_price,
            oi.quantity,
            oi.total_price,
            oc.custom_mode_enabled,
            oc.customer_name AS engraved_name,
            oc.customer_designation AS engraved_designation,
            ${secondColsSelect}
            oc.nameplate_material,
            oc.verification_status,
            p.hero_image_url
          FROM custom_forge_order_items oi
          LEFT JOIN custom_forge_order_customizations oc ON oc.order_item_id = oi.id
          LEFT JOIN custom_forge_products p ON oi.product_id = p.id
          WHERE oi.order_id IN (${placeholders})
          ORDER BY oi.id ASC
        `, cfOrderIds);

        const cfItemsByOrderId = {};
        for (const it of cfItemRows) {
          if (!cfItemsByOrderId[it.order_id]) cfItemsByOrderId[it.order_id] = [];
          const customData = it.custom_mode_enabled ? {
            name: it.engraved_name,
            designation: it.engraved_designation,
            second_name: it.second_customer_name || null,
            second_designation: it.second_customer_designation || null,
            material: it.nameplate_material,
            status: it.verification_status
          } : null;

          const resolvedCfImg = customForgeService.resolveCustomForgeProductImage(it, it.hero_image_url);
          cfItemsByOrderId[it.order_id].push({
            id: it.id,
            order_id: it.order_id,
            product_id: it.product_id,
            variant_id: it.variant_id,
            product_name: it.product_name_snapshot,
            name: it.product_name_snapshot,
            sku: it.variant_sku_snapshot,
            size_label: it.size_label_snapshot,
            finishing: it.size_label_snapshot,
            height_mm: it.height_mm_snapshot,
            unit_price: it.unit_price,
            quantity: it.quantity,
            total_price: it.total_price,
            unit_price_rupees: Math.round(Number(it.unit_price) / 100),
            total_price_rupees: Math.round(Number(it.total_price) / 100),
            img: resolvedCfImg,
            product_image: resolvedCfImg,
            material: it.nameplate_material || (customData ? customData.material : null) || (it.custom_mode_enabled ? 'Custom Nameplate' : null),
            nameplate_material: it.nameplate_material || (customData ? customData.material : null),
            customization: customData,
            variant_options: {
              size: it.size_label_snapshot,
              height_mm: it.height_mm_snapshot,
              nameplate: customData
            }
          });
        }

        // 2. Fetch coupon reservations / applied coupons if any
        let couponsByOrderId = {};
        try {
          const [cuRows] = await pool.execute(`
            SELECT cu.order_id, cu.discount_amount, c.code
            FROM coupon_usage cu
            JOIN coupons c ON cu.coupon_id = c.id
            WHERE cu.order_id IN (${placeholders})
          `, cfOrderIds);
          for (const cu of cuRows) {
            couponsByOrderId[cu.order_id] = {
              code: cu.code,
              discount: cu.discount_amount
            };
          }
        } catch (_) {}

        cfOrdersFormatted = cfRows.map(r => {
          const rawTotalPrice = parseInt(r.total_price, 10) || 0;
          const rawSubtotal = parseInt(r.subtotal, 10) || 0;
          const rawShipping = parseInt(r.shipping_charge, 10) || 0;
          const rawCodFee = parseInt(r.cod_fee, 10) || 0;
          const couponInfo = couponsByOrderId[r.id];
          const rawDiscount = couponInfo?.discount || Math.max(0, (rawSubtotal + rawShipping + rawCodFee) - rawTotalPrice);
          const couponCode = couponInfo?.code || r.coupon_code || null;
          const cfItems = cfItemsByOrderId[r.id] || [];

          const isRefunded = r.payment_status === 'refunded';
          const isPaid = r.payment_status === 'paid';
          const isConfirmedCod = String(r.payment_method || '').toUpperCase() === 'COD' && r.payment_status !== 'failed' && !isRefunded;
          const authoritativeProductionStatus = isRefunded
            ? (r.production_status || 'refunded')
            : (isPaid || isConfirmedCod)
              ? (r.production_status || 'order_placed')
              : (r.payment_status === 'failed' ? 'payment_failed' : 'pending_payment');

          return {
            id: r.id,
            order_number: r.order_number,
            customer_id: r.customer_id,
            customer_name: r.customer_name,
            customer_email: r.customer_email,
            customer_phone: r.customer_phone || '',
            shipping_address: safeJsonParse(r.shipping_address, null),
            payment_method: r.payment_method,
            payment_status: r.payment_status,
            fulfillment_status: authoritativeProductionStatus,
            production_status: authoritativeProductionStatus,
            status: authoritativeProductionStatus,
            subtotal: rawSubtotal,
            discount_total: rawDiscount,
            shipping_charge: rawShipping,
            cod_fee: rawCodFee,
            total_price: rawTotalPrice,
            coupon_code: couponCode,
            courier: r.courier_name || r.courier || null,
            courier_name: r.courier_name || r.courier || null,
            tracking_no: r.awb_code || r.tracking_no || null,
            awb_code: r.awb_code || r.tracking_no || null,
            ship_date: r.pickup_scheduled_date || r.ship_date || null,
            shiprocket_status: r.shiprocket_status || null,
            pickup_status: r.pickup_status || null,
            pickup_scheduled_date: r.pickup_scheduled_date || null,
            refund_id: r.refund_id || null,
            refund_amount: parseInt(r.refund_amount, 10) || 0,
            refund_amount_rupees: Math.round((parseInt(r.refund_amount, 10) || 0) / 100),
            refund_status: r.refund_status || null,
            refunded_at: r.refunded_at || null,
            created_at: r.created_at,
            store_id: 2,
            is_custom_forge: true,
            total_price_rupees: Math.round(rawTotalPrice / 100),
            subtotal_rupees: Math.round(rawSubtotal / 100),
            discount_total_rupees: Math.round(rawDiscount / 100),
            shipping_charge_rupees: Math.round(rawShipping / 100),
            cod_fee_rupees: Math.round(rawCodFee / 100),
            item_count: cfItems.length,
            items: cfItems
          };
        });
      }
    } catch (cfErr) {
      console.error('[orderService.getCustomerOrders] Custom Forge query error:', cfErr.message);
    }
  }

  // 3. Merge both streams, sort newest first, and slice for exact pagination
  const combinedTotal = retailTotal + cfTotal;
  const allOrders = [...retailOrdersFormatted, ...cfOrdersFormatted];
  allOrders.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const paginatedOrders = allOrders.slice(parsedOffset, parsedOffset + parsedLimit);

  return {
    total: combinedTotal,
    limit: parsedLimit,
    offset: parsedOffset,
    orders: paginatedOrders
  };
};

/**
 * Fetch a single order by ID or order_number for an authenticated customer
 */
const getCustomerOrderById = async (orderIdOrNumber, firebaseUserOrUid, storeId = 1) => {
  if (!orderIdOrNumber || !firebaseUserOrUid) return null;

  const firebaseUid = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null
    ? (firebaseUserOrUid.uid || '')
    : String(firebaseUserOrUid || '').trim();

  const authEmail = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null && firebaseUserOrUid.email
    ? String(firebaseUserOrUid.email).trim().toLowerCase()
    : '';

  const authUserPayload = typeof firebaseUserOrUid === 'object' && firebaseUserOrUid !== null
    ? firebaseUserOrUid
    : { uid: firebaseUid };

  let customerId = null;
  let customerEmail = authEmail;

  try {
    const customerService = require('./customerService');
    const resolvedCustomer = await customerService.resolveOrCreateCustomer(authUserPayload);
    if (resolvedCustomer) {
      customerId = resolvedCustomer.id;
      if (!customerEmail && resolvedCustomer.email) {
        customerEmail = String(resolvedCustomer.email).trim().toLowerCase();
      }
    }
  } catch (resolveErr) {
    console.warn('[orderService.getCustomerOrderById] Customer resolution warning:', resolveErr.message);
  }

  if (!customerId && firebaseUid) {
    const [userRows] = await pool.execute(
      'SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1',
      [firebaseUid]
    );
    if (userRows && userRows.length > 0) {
      customerId = userRows[0].id;
      if (!customerEmail && userRows[0].email) {
        customerEmail = String(userRows[0].email).trim().toLowerCase();
      }
    }
  }

  let candidateCustomerIds = customerId ? [Number(customerId)] : [];
  if (customerEmail) {
    try {
      const [emailUserRows] = await pool.execute(
        'SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?)',
        [customerEmail]
      );
      if (emailUserRows && emailUserRows.length > 0) {
        for (const u of emailUserRows) {
          const numId = Number(u.id);
          if (!candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}

    try {
      const [histOrderRows] = await pool.execute(
        'SELECT DISTINCT customer_id FROM orders WHERE customer_id IS NOT NULL AND customer_id > 0 AND LOWER(TRIM(COALESCE(customer_email, ""))) = LOWER(TRIM(?))',
        [customerEmail]
      );
      if (histOrderRows && histOrderRows.length > 0) {
        for (const r of histOrderRows) {
          const numId = Number(r.customer_id);
          if (numId && !candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}

    try {
      const [histCfRows] = await pool.execute(
        'SELECT DISTINCT customer_id FROM custom_forge_orders WHERE customer_id IS NOT NULL AND customer_id > 0 AND LOWER(TRIM(COALESCE(customer_email, ""))) = LOWER(TRIM(?))',
        [customerEmail]
      );
      if (histCfRows && histCfRows.length > 0) {
        for (const r of histCfRows) {
          const numId = Number(r.customer_id);
          if (numId && !candidateCustomerIds.includes(numId)) {
            candidateCustomerIds.push(numId);
          }
        }
      }
    } catch (_) {}
  }

  if (candidateCustomerIds.length === 0 && !customerEmail) return null;

  const activeStoreId = parseInt(storeId, 10) === 2 ? 2 : 1;

  // 1. First attempt: Look up in regular retail orders
  const order = await getOrderById(orderIdOrNumber, activeStoreId);
  if (order) {
    const shipEmail = extractEmailFromAddress(order.shipping_address);
    const isOwner = (order.customer_id && candidateCustomerIds.includes(Number(order.customer_id))) ||
                    (order.customer_email && customerEmail && order.customer_email.toLowerCase().trim() === customerEmail) ||
                    (shipEmail && customerEmail && shipEmail === customerEmail);
    if (isOwner) {
      if (activeStoreId === 2) {
        const isRefunded = order.payment_status === 'refunded';
        const isPaid = order.payment_status === 'paid';
        const isConfirmedCod = String(order.payment_method || '').toUpperCase() === 'COD' && order.payment_status !== 'failed' && !isRefunded;
        const authoritativeStatus = isRefunded
          ? (order.fulfillment_status || 'refunded')
          : (isPaid || isConfirmedCod)
            ? (order.fulfillment_status || 'order_placed')
            : (order.payment_status === 'failed' ? 'payment_failed' : 'pending_payment');
        return {
          ...order,
          fulfillment_status: authoritativeStatus,
          status: authoritativeStatus
        };
      }
      return order;
    }
  }

  // 2. Second attempt (Store 2 only): Check custom_forge_orders with strict customer ownership
  if (activeStoreId === 2 || String(orderIdOrNumber).trim().startsWith('CF-')) {
    try {
      const cleanId = String(orderIdOrNumber).trim();
      const numId = parseInt(cleanId, 10);
      const isNumeric = !isNaN(numId) && numId > 0;

      const [cfRows] = await pool.execute(
        `SELECT id, customer_id, customer_email, shipping_address FROM custom_forge_orders
         WHERE (id = ? OR order_number = ?) AND store_id = 2
         LIMIT 1`,
        [isNumeric ? numId : 0, cleanId]
      );

      if (cfRows && cfRows.length > 0) {
        const cfMeta = cfRows[0];
        const shipEmail = extractEmailFromAddress(cfMeta.shipping_address);

        // Enforce strict customer ownership (zero cross-customer leakage)
        const isOwner = (cfMeta.customer_id && candidateCustomerIds.includes(Number(cfMeta.customer_id))) ||
                        (cfMeta.customer_email && customerEmail && cfMeta.customer_email.toLowerCase().trim() === customerEmail) ||
                        (shipEmail && customerEmail && shipEmail === customerEmail);
        if (!isOwner) {
          return null; // Access denied: order belongs to another customer
        }

        const fullCf = await customForgeService.getCustomForgeOrderByIdInternal(cfMeta.id);
        if (fullCf) {
          return normalizeCustomForgeOrder(fullCf);
        }
      }
    } catch (cfErr) {
      console.warn('[orderService.getCustomerOrderById] Custom Forge lookup error:', cfErr.message);
    }
  }

  return null;
};

module.exports = {
  ALLOWED_FULFILLMENT_STATUSES,
  recordOrderStatusHistory,
  getOrders,
  getOrderById,
  updateOrderStatus,
  updateOrderShipping,
  createCustomerOrder,
  getCustomerOrders,
  getCustomerOrderById
};

