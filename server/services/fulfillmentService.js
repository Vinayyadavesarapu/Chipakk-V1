/**
 * Unified Shipping & Ready-to-Ship Fulfillment Engine
 * server/services/fulfillmentService.js
 *
 * Shared multi-store logistics orchestrator (Shiprocket-first) for:
 *   - Store ID 1 (CHIPAKK): Shiprocket fulfillment (writes gated until credentials/pickup verified)
 *   - Store ID 2 (THE MARSHANS): Retail & Custom Forge Shiprocket fulfillment
 *
 * Core Safety Invariants:
 *   1. Strict Ready-to-Ship gate: Verified Paid or confirmed COD + QC passed +
 *      physically packed + verified_physical weight & dimensions + authorized staff approval.
 *   2. forceDispatch / env flags NEVER bypass missing Ready-to-Ship approval.
 *   3. Packaging profiles are strictly estimated presets and NEVER count as verified physical data.
 *   4. Multi-parcel shipments use unique canonical keys & channel_order_id suffixes (-P2, -P3...).
 *   5. Crash-safe durable job leases promote ambiguous/expired mutating steps to 'uncertain'
 *      and require remote reconciliation instead of blind retries.
 *   6. Persistent SHA-256 webhook deduplication survives restarts across multiple workers.
 *   7. Sculpture insurance and Shiprocket Smart Orders WhatsApp remain strictly OFF.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const shiprocketService = require('./shiprocketService');

const STEP_ORDER = ['create_order', 'assign_awb', 'generate_label', 'request_pickup', 'generate_manifest'];
const MUTATING_STEPS = new Set(['create_order', 'assign_awb', 'request_pickup']);
const LEASE_SECONDS = 45;

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  let val = raw;
  for (let i = 0; i < 2; i++) {
    if (typeof val === 'string' && val.trim()) {
      try {
        val = JSON.parse(val);
      } catch (_) {
        break;
      }
    }
  }
  return val && typeof val === 'object' ? val : fallback;
}

function normalizeStoreId(storeId) {
  const n = parseInt(storeId, 10);
  if (n !== 1 && n !== 2) {
    const err = new Error(`Unsupported store ID '${storeId}'. Only Store 1 and Store 2 are supported.`);
    err.statusCode = 403;
    throw err;
  }
  return n;
}

function isAutoFulfillEnabled(storeId) {
  const sId = parseInt(storeId, 10);
  const srCfg = shiprocketService.getShiprocketConfig(sId);
  if (!srCfg.enabled || !srCfg.configured) return false;
  if (sId === 1) {
    return String(process.env.CHIPAKK_SHIPROCKET_AUTO_FULFILL_ON_RTS || 'false').toLowerCase() === 'true';
  }
  return String(process.env.MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS || 'false').toLowerCase() === 'true';
}

async function checkTableExists(tableName, dbConn = pool) {
  try {
    const [rows] = await dbConn.execute(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
      [tableName]
    );
    const target = String(tableName || '').toLowerCase();
    return Array.isArray(rows) && rows.some((r) => String(r?.TABLE_NAME || '').toLowerCase() === target);
  } catch (_) {
    return false;
  }
}

async function tableHasColumns(tableName, cols = []) {
  const result = {};
  for (const c of cols) result[c] = false;
  try {
    const [rows] = await pool.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    );
    const present = new Set((rows || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
    for (const c of cols) {
      result[c] = present.has(String(c).toLowerCase());
    }
  } catch (err) {
    const rootCode = err?.causeCode || err?.code || err?.errors?.[0]?.code || '';
    const dbMissingInUnitTest = process.env.NODE_ENV !== 'production' &&
      ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(rootCode);
    if (!dbMissingInUnitTest) {
      throw err;
    }
  }
  return result;
}

/**
 * Resolves rupee values safely:
 * Store 1 retail orders store amounts in whole rupees (except normalized fields ending _paise),
 * whereas Store 2 retail orders & Custom Forge orders store integer paise.
 */
function toRupeesAndPaise(rawAmount, storeId, isCustomForge = false) {
  const num = Number(rawAmount || 0);
  if (!Number.isFinite(num) || num <= 0) return { rupees: 0, paise: 0 };
  if (parseInt(storeId, 10) === 1 && !isCustomForge) {
    return { rupees: Math.round(num), paise: Math.round(num * 100) };
  }
  return { rupees: Math.round(num / 100), paise: Math.round(num) };
}

function validateAddressForDispatch(rawAddr, fallbackPhone = '') {
  const addr = safeJsonParse(rawAddr, null);
  if (!addr) {
    return { valid: false, code: 'INVALID_SHIPPING_ADDRESS', reason: 'Shipping address is missing or unparseable.', addr: null };
  }
  const pincode = String(addr.pincode || addr.postal_code || addr.pin || '').trim();
  const street1 = String(addr.address_line1 || addr.addressLine1 || addr.address || '').trim();
  const city = String(addr.city || '').trim();
  const phoneDigits = String(addr.phone || fallbackPhone || '').replace(/\D/g, '').slice(-10);
  if (!/^\d{6}$/.test(pincode) || !street1 || !city || phoneDigits.length !== 10) {
    return {
      valid: false,
      code: 'INVALID_SHIPPING_ADDRESS',
      reason: 'Complete delivery address (street, city, 6-digit PIN code, and 10-digit phone) is required.',
      addr: null
    };
  }
  return {
    valid: true,
    addr: {
      ...addr,
      pincode,
      address_line1: street1,
      address_line2: String(addr.address_line2 || addr.addressLine2 || '').trim(),
      city,
      state: String(addr.state || '').trim(),
      country: String(addr.country || 'India').trim() || 'India',
      phone: phoneDigits,
      name: String(addr.name || addr.full_name || '').trim()
    }
  };
}

function validateOrderReadinessStrict(ord, { storeId, isCustomForge = false, requireReadyToShipApproval = true } = {}) {
  const sId = normalizeStoreId(storeId);
  if (!ord) {
    return { eligible: false, code: 'ORDER_NOT_FOUND', reason: 'Order not found.' };
  }
  if (parseInt(ord.store_id, 10) !== sId) {
    return { eligible: false, code: 'STORE_MISMATCH', reason: `Order does not belong to Store ID ${sId}.` };
  }

  const payStatus = String(ord.payment_status || '').trim().toLowerCase();
  const payMethod = String(ord.payment_method || '').trim().toUpperCase();
  const isCod = payMethod === 'COD' || payMethod === 'CASH_ON_DELIVERY';
  const refundStatus = String(ord.refund_status || '').trim().toLowerCase();
  const stageUpper = String(isCustomForge ? (ord.production_status || '') : (ord.fulfillment_status || '')).trim().toUpperCase();
  const srStatusUpper = String(ord.shiprocket_status || '').trim().toUpperCase();

  if (['CANCELLED', 'CANCELED'].includes(stageUpper) || srStatusUpper === 'CANCELLED') {
    return { eligible: false, code: 'ORDER_CANCELLED_OR_INELIGIBLE', reason: 'Cancelled orders cannot be shipped.' };
  }
  if (payStatus === 'refunded' || refundStatus === 'processed' || refundStatus === 'partial' || ord.refund_id) {
    return { eligible: false, code: 'ORDER_REFUNDED', reason: 'Refunded orders cannot be shipped.' };
  }
  if (payStatus === 'failed') {
    return { eligible: false, code: 'PAYMENT_FAILED', reason: 'Orders with failed payment cannot be shipped.' };
  }
  if (payStatus !== 'paid' && !isCod) {
    return { eligible: false, code: 'PAYMENT_PENDING', reason: 'Prepaid payment must be verified before fulfillment.' };
  }
  if (['DELIVERED', 'RETURNED', 'REFUNDED', 'RTO_DELIVERED'].includes(stageUpper) || ['DELIVERED', 'RTO_DELIVERED'].includes(srStatusUpper)) {
    return { eligible: false, code: 'ORDER_ALREADY_TERMINAL', reason: `Order already at terminal stage (${stageUpper || srStatusUpper}).` };
  }

  if (isCustomForge && !['READY_TO_SHIP', 'SHIPPED'].includes(stageUpper)) {
    return {
      eligible: false,
      deferred: stageUpper !== 'DELIVERED',
      code: stageUpper === 'DELIVERED' ? 'ALREADY_DELIVERED' : 'CUSTOM_FORGE_NOT_READY',
      reason: `Custom Forge order is at '${stageUpper}'. Production & QC must reach ready_to_ship first.`
    };
  }

  const addrCheck = validateAddressForDispatch(ord.shipping_address, ord.customer_phone);
  if (!addrCheck.valid) {
    return { eligible: false, code: addrCheck.code, reason: addrCheck.reason };
  }

  if (requireReadyToShipApproval) {
    const approved = Number(ord.ready_to_ship_approved) === 1 || ord.ready_to_ship_approved === true;
    const qcPassed = Number(ord.qc_passed) === 1 || ord.qc_passed === true;
    const packed = Number(ord.physically_packed) === 1 || ord.physically_packed === true;
    const mSource = String(ord.measurement_source || '').trim().toLowerCase();
    const weightG = parseInt(ord.verified_weight_grams, 10);
    const dims = safeJsonParse(ord.verified_dimensions_cm, null);

    if (!approved || !String(ord.ready_to_ship_approved_by || '').trim()) {
      return {
        eligible: false,
        deferred: true,
        code: 'READY_TO_SHIP_APPROVAL_REQUIRED',
        reason: 'Authorized staff must approve Ready to Ship after QC and physical packing before shipment creation.'
      };
    }
    if (!qcPassed || !packed) {
      return {
        eligible: false,
        deferred: true,
        code: 'QC_AND_PACKING_REQUIRED',
        reason: 'Both QC completion and physical packing confirmation are required.'
      };
    }
    if (mSource !== 'verified_physical') {
      return {
        eligible: false,
        deferred: true,
        code: 'VERIFIED_PHYSICAL_MEASUREMENTS_REQUIRED',
        reason: 'Estimated packaging profiles cannot authorize dispatch; enter verified physical weight and dimensions.'
      };
    }
    if (!Number.isFinite(weightG) || weightG < 10 || weightG > 100000 || !dims || !(Number(dims.length) > 0 && Number(dims.breadth) > 0 && Number(dims.height) > 0)) {
      return {
        eligible: false,
        deferred: true,
        code: 'INVALID_VERIFIED_MEASUREMENTS',
        reason: 'Valid positive verified physical weight (grams) and L x B x H (cm) dimensions are required.'
      };
    }
  }

  return { eligible: true, isCod, addr: addrCheck.addr };
}

/**
 * Store Logistics Settings (per-store isolated settings; insurance & Smart Orders locked OFF)
 */
const SHIPMENT_MONOTONIC_CASE_SQL = `(CASE UPPER(COALESCE(shipment_status, ''))
  WHEN 'NEW' THEN 1
  WHEN 'AWB_ASSIGNED' THEN 2
  WHEN 'LABEL_GENERATED' THEN 2
  WHEN 'PICKUP_SCHEDULED' THEN 3
  WHEN 'SHIPPED' THEN 4
  WHEN 'IN_TRANSIT' THEN 4
  WHEN 'DELIVERY_FAILED' THEN 5
  WHEN 'OUT_FOR_DELIVERY' THEN 5
  WHEN 'DELIVERED' THEN 6
  WHEN 'RTO_INITIATED' THEN 6
  WHEN 'RTO_DELIVERED' THEN 7
  WHEN 'CANCELLED' THEN 7
  ELSE 0
END)`;

const normalizeAddrForCompare = (val) => String(val || '')
  .toLowerCase()
  .replace(/\bpin\s*code\b/g, ' ')
  .replace(/\bpincode\b/g, ' ')
  .replace(/\bpin\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const getEffectiveStoreLogisticsSettings = async (storeId, { strict = false } = {}) => {
  const sId = normalizeStoreId(storeId);
  const srCfg = shiprocketService.getShiprocketConfig(sId);
  const prefix = sId === 1 ? 'CHIPAKK_SHIPROCKET' : 'MARSHANS_SHIPROCKET';
  const envApiOnlyRaw = process.env[`${prefix}_API_ONLY_PICKUP_ALLOWED`];
  const envApiOnlyExplicit = envApiOnlyRaw !== undefined && String(envApiOnlyRaw).trim() !== '';
  const envApiOnlyVal = envApiOnlyExplicit ? shiprocketService.parseStrictBoolean(envApiOnlyRaw) : null;

  const defaults = {
    store_id: sId,
    primary_provider: 'shiprocket',
    pickup_location_name: srCfg.pickupLocation || 'Primary',
    pickup_location_id: srCfg.pickupLocationId || null,
    pickup_address: srCfg.pickupAddress || null,
    pickup_pincode: srCfg.pickupPincode || '500090',
    api_only_pickup_allowed: shiprocketService.parseStrictBoolean(srCfg.apiOnlyPickupAllowed),
    shiprocket_company_id: srCfg.companyId || null,
    shiprocket_channel_id: srCfg.channelId || null,
    brand_name: srCfg.brandName || (sId === 1 ? 'CHIPAKK' : 'THE MARSHANS'),
    pickup_cutoff_ist: '14:00:00',
    same_day_pickup_assumed: 0,
    courier_selection_mode: 'cheapest_eligible',
    preferred_courier_ids: [],
    blocked_courier_ids: [],
    sculpture_insurance_enabled: 0,
    smart_orders_whatsapp_enabled: 0,
    shiprocket_enabled: srCfg.enabled,
    shiprocket_configured: srCfg.configured,
    shiprocket_missing: srCfg.missing,
    auto_fulfill_on_rts: isAutoFulfillEnabled(sId),
    settings_conflicts: [],
    settings_conflict: null,
    db_row_present: false,
    table_available: false
  };

  let tableExists = false;
  try {
    const [tRows] = await pool.execute(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_logistics_settings' LIMIT 1`
    );
    tableExists = Array.isArray(tRows) && tRows.some((t) => String(t?.TABLE_NAME || '').toLowerCase() === 'store_logistics_settings');
  } catch (tblErr) {
    if (strict) {
      const err = new Error(`Failed reading store_logistics_settings metadata for Store ${sId}: ${tblErr.message || tblErr.code || 'unknown error'}`);
      err.statusCode = 503;
      err.code = 'LOGISTICS_SETTINGS_UNAVAILABLE';
      err.causeCode = tblErr?.code || tblErr?.errors?.[0]?.code || null;
      throw err;
    }
    return defaults;
  }

  if (!tableExists) {
    return defaults;
  }

  let rows = [];
  try {
    [rows] = await pool.execute(
      'SELECT * FROM store_logistics_settings WHERE store_id = ? LIMIT 1',
      [sId]
    );
  } catch (rowErr) {
    if (strict) {
      const err = new Error(`Failed querying store_logistics_settings for Store ${sId}: ${rowErr.message || rowErr.code || 'unknown error'}`);
      err.statusCode = 503;
      err.code = 'LOGISTICS_SETTINGS_UNAVAILABLE';
      err.causeCode = rowErr?.code || rowErr?.errors?.[0]?.code || null;
      throw err;
    }
    return { ...defaults, table_available: true };
  }

  if (!rows || !rows[0]) {
    return { ...defaults, table_available: true };
  }

  const r = rows[0];
  const conflicts = [];

  const envChanExplicit = process.env[`${prefix}_CHANNEL_ID`] !== undefined && String(process.env[`${prefix}_CHANNEL_ID`]).trim() !== '';
  const dbChan = r.shiprocket_channel_id !== undefined && r.shiprocket_channel_id !== null && String(r.shiprocket_channel_id).trim() !== ''
    ? Number(r.shiprocket_channel_id)
    : null;
  if (dbChan !== null && envChanExplicit && srCfg.channelId && dbChan !== Number(srCfg.channelId)) {
    conflicts.push({
      code: 'SHIPROCKET_CHANNEL_ID_CONFLICT',
      field: 'shiprocket_channel_id',
      message: `Store ${sId} DB shiprocket_channel_id (${dbChan}) disagrees with env ${prefix}_CHANNEL_ID (${srCfg.channelId}).`
    });
  }

  const envCompExplicit = process.env[`${prefix}_COMPANY_ID`] !== undefined && String(process.env[`${prefix}_COMPANY_ID`]).trim() !== '';
  const dbComp = r.shiprocket_company_id !== undefined && r.shiprocket_company_id !== null && String(r.shiprocket_company_id).trim() !== ''
    ? Number(r.shiprocket_company_id)
    : null;
  if (dbComp !== null && envCompExplicit && srCfg.companyId && dbComp !== Number(srCfg.companyId)) {
    conflicts.push({
      code: 'SHIPROCKET_COMPANY_ID_CONFLICT',
      field: 'shiprocket_company_id',
      message: `Store ${sId} DB shiprocket_company_id (${dbComp}) disagrees with env ${prefix}_COMPANY_ID (${srCfg.companyId}).`
    });
  }

  const envPickupIdExplicit = process.env[`${prefix}_PICKUP_ID`] !== undefined && String(process.env[`${prefix}_PICKUP_ID`]).trim() !== '';
  const dbPickupId = r.pickup_location_id !== undefined && r.pickup_location_id !== null && String(r.pickup_location_id).trim() !== ''
    ? Number(r.pickup_location_id)
    : null;
  if (dbPickupId !== null && envPickupIdExplicit && srCfg.pickupLocationId && dbPickupId !== Number(srCfg.pickupLocationId)) {
    conflicts.push({
      code: 'PICKUP_LOCATION_ID_CONFLICT',
      field: 'pickup_location_id',
      message: `Store ${sId} DB pickup_location_id (${dbPickupId}) disagrees with env ${prefix}_PICKUP_ID (${srCfg.pickupLocationId}).`
    });
  }

  const envPickupAddrExplicit = Boolean(srCfg.pickupAddress);
  const dbPickupAddr = r.pickup_address !== undefined && r.pickup_address !== null && String(r.pickup_address).trim() !== ''
    ? String(r.pickup_address).trim()
    : null;
  if (dbPickupAddr && envPickupAddrExplicit && normalizeAddrForCompare(dbPickupAddr) !== normalizeAddrForCompare(srCfg.pickupAddress)) {
    conflicts.push({
      code: 'PICKUP_ADDRESS_CONFLICT',
      field: 'pickup_address',
      message: `Store ${sId} DB pickup_address disagrees with env ${prefix}_PICKUP_ADDRESS.`
    });
  }

  const envPickupPinExplicit = Boolean(srCfg.pickupPincode);
  const dbPickupPin = r.pickup_pincode !== undefined && r.pickup_pincode !== null && String(r.pickup_pincode).trim() !== ''
    ? String(r.pickup_pincode).trim()
    : null;
  if (dbPickupPin && envPickupPinExplicit && dbPickupPin !== srCfg.pickupPincode) {
    conflicts.push({
      code: 'PICKUP_PINCODE_CONFLICT',
      field: 'pickup_pincode',
      message: `Store ${sId} DB pickup_pincode (${dbPickupPin}) disagrees with env ${prefix}_PICKUP_PINCODE (${srCfg.pickupPincode}).`
    });
  }

  // Never OR DB false (0) with env true: explicit per-store opt-in + fail closed on disagreement
  const dbHasApiOnly = r.api_only_pickup_allowed !== undefined && r.api_only_pickup_allowed !== null;
  let resolvedApiOnly = defaults.api_only_pickup_allowed;
  if (dbHasApiOnly) {
    const dbApiOnlyVal = shiprocketService.parseStrictBoolean(r.api_only_pickup_allowed);
    if (envApiOnlyExplicit && envApiOnlyVal !== dbApiOnlyVal) {
      conflicts.push({
        code: 'API_ONLY_PICKUP_SETTING_CONFLICT',
        field: 'api_only_pickup_allowed',
        message: `Store ${sId} DB api_only_pickup_allowed (${dbApiOnlyVal}) disagrees with env ${prefix}_API_ONLY_PICKUP_ALLOWED (${envApiOnlyVal}).`
      });
      resolvedApiOnly = false;
    } else {
      resolvedApiOnly = dbApiOnlyVal;
    }
  }

  const resolvedProvider = (r.primary_provider && String(r.primary_provider).toLowerCase() !== 'velocity')
    ? String(r.primary_provider).toLowerCase()
    : defaults.primary_provider;
  return {
    ...defaults,
    primary_provider: resolvedProvider,
    pickup_location_name: r.pickup_location_name || defaults.pickup_location_name,
    pickup_location_id: dbPickupId !== null ? dbPickupId : defaults.pickup_location_id,
    pickup_address: dbPickupAddr || defaults.pickup_address,
    pickup_pincode: dbPickupPin || defaults.pickup_pincode,
    api_only_pickup_allowed: resolvedApiOnly,
    shiprocket_company_id: dbComp !== null ? dbComp : defaults.shiprocket_company_id,
    shiprocket_channel_id: dbChan !== null ? dbChan : defaults.shiprocket_channel_id,
    brand_name: r.brand_name || defaults.brand_name,
    pickup_cutoff_ist: String(r.pickup_cutoff_ist || '14:00:00'),
    same_day_pickup_assumed: 0,
    courier_selection_mode: r.courier_selection_mode || 'cheapest_eligible',
    preferred_courier_ids: safeJsonParse(r.preferred_courier_ids, []) || [],
    blocked_courier_ids: safeJsonParse(r.blocked_courier_ids, []) || [],
    sculpture_insurance_enabled: 0,
    smart_orders_whatsapp_enabled: 0,
    updated_by: r.updated_by || null,
    updated_at: r.updated_at || null,
    settings_conflicts: conflicts,
    settings_conflict: conflicts[0] || null,
    db_row_present: true,
    table_available: true
  };
};

const getStoreLogisticsSettings = async (storeId) => getEffectiveStoreLogisticsSettings(storeId, { strict: false });

const updateStoreLogisticsSettings = async (storeId, updates = {}, adminUser = {}) => {
  const sId = normalizeStoreId(storeId);
  if (!(await checkTableExists('store_logistics_settings'))) {
    const err = new Error('Migration 027 table store_logistics_settings is not installed.');
    err.statusCode = 503;
    throw err;
  }

  const allowedProviders = ['shiprocket', 'manual'];
  const existing = await getStoreLogisticsSettings(sId);
  const requestedProvider = updates.primary_provider ? String(updates.primary_provider).toLowerCase() : null;
  if (requestedProvider === 'velocity') {
    const err = new Error('Velocity shipping is retired; choose Shiprocket or Manual dispatch.');
    err.statusCode = 400;
    throw err;
  }
  const provider = requestedProvider && allowedProviders.includes(requestedProvider)
    ? requestedProvider
    : existing.primary_provider;

  const mode = ['cheapest_eligible', 'fastest', 'preferred_first'].includes(updates.courier_selection_mode)
    ? updates.courier_selection_mode
    : existing.courier_selection_mode;
  const pickupLoc = String(updates.pickup_location_name || existing.pickup_location_name || 'Primary').trim().slice(0, 120);
  const pickupLocId = updates.pickup_location_id !== undefined
    ? (parseInt(updates.pickup_location_id, 10) || null)
    : existing.pickup_location_id;
  const pickupAddr = updates.pickup_address !== undefined
    ? (updates.pickup_address ? String(updates.pickup_address).trim().slice(0, 500) : null)
    : existing.pickup_address;
  const apiOnlyAllowed = updates.api_only_pickup_allowed !== undefined
    ? shiprocketService.parseStrictBoolean(updates.api_only_pickup_allowed)
    : shiprocketService.parseStrictBoolean(existing.api_only_pickup_allowed);
  const companyId = updates.shiprocket_company_id !== undefined
    ? (parseInt(updates.shiprocket_company_id, 10) || null)
    : existing.shiprocket_company_id;
  const channelId = updates.shiprocket_channel_id !== undefined
    ? (parseInt(updates.shiprocket_channel_id, 10) || null)
    : existing.shiprocket_channel_id;
  const brandName = String(updates.brand_name || existing.brand_name || (sId === 1 ? 'CHIPAKK' : 'THE MARSHANS')).trim().slice(0, 120);
  const pickupPin = /^\d{6}$/.test(String(updates.pickup_pincode || '').trim())
    ? String(updates.pickup_pincode).trim()
    : existing.pickup_pincode;
  const cutoff = /^\d{2}:\d{2}(:\d{2})?$/.test(String(updates.pickup_cutoff_ist || '').trim())
    ? (String(updates.pickup_cutoff_ist).trim().length === 5 ? `${String(updates.pickup_cutoff_ist).trim()}:00` : String(updates.pickup_cutoff_ist).trim())
    : existing.pickup_cutoff_ist;
  const prefIds = Array.isArray(updates.preferred_courier_ids)
    ? updates.preferred_courier_ids.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0)
    : existing.preferred_courier_ids;
  const blkIds = Array.isArray(updates.blocked_courier_ids)
    ? updates.blocked_courier_ids.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0)
    : existing.blocked_courier_ids;
  const actor = String(adminUser?.email || adminUser?.uid || 'Admin').slice(0, 255);

  const extCols = await tableHasColumns('store_logistics_settings', [
    'pickup_location_id', 'pickup_address', 'api_only_pickup_allowed',
    'shiprocket_company_id', 'shiprocket_channel_id', 'brand_name'
  ]);
  const extraColNames = [];
  const extraColPlaceholders = [];
  const extraColUpdates = [];
  const extraColValues = [];
  if (extCols.pickup_location_id) {
    extraColNames.push('pickup_location_id'); extraColPlaceholders.push('?');
    extraColUpdates.push('pickup_location_id = VALUES(pickup_location_id)'); extraColValues.push(pickupLocId);
  }
  if (extCols.pickup_address) {
    extraColNames.push('pickup_address'); extraColPlaceholders.push('?');
    extraColUpdates.push('pickup_address = VALUES(pickup_address)'); extraColValues.push(pickupAddr);
  }
  if (extCols.api_only_pickup_allowed) {
    extraColNames.push('api_only_pickup_allowed'); extraColPlaceholders.push('?');
    extraColUpdates.push('api_only_pickup_allowed = VALUES(api_only_pickup_allowed)'); extraColValues.push(apiOnlyAllowed ? 1 : 0);
  }
  if (extCols.shiprocket_company_id) {
    extraColNames.push('shiprocket_company_id'); extraColPlaceholders.push('?');
    extraColUpdates.push('shiprocket_company_id = VALUES(shiprocket_company_id)'); extraColValues.push(companyId);
  }
  if (extCols.shiprocket_channel_id) {
    extraColNames.push('shiprocket_channel_id'); extraColPlaceholders.push('?');
    extraColUpdates.push('shiprocket_channel_id = VALUES(shiprocket_channel_id)'); extraColValues.push(channelId);
  }
  if (extCols.brand_name) {
    extraColNames.push('brand_name'); extraColPlaceholders.push('?');
    extraColUpdates.push('brand_name = VALUES(brand_name)'); extraColValues.push(brandName);
  }

  await pool.execute(
    `INSERT INTO store_logistics_settings (
       store_id, primary_provider, pickup_location_name, pickup_pincode, pickup_cutoff_ist,
       same_day_pickup_assumed, courier_selection_mode, preferred_courier_ids, blocked_courier_ids,
       sculpture_insurance_enabled, smart_orders_whatsapp_enabled, updated_by${extraColNames.length ? ', ' + extraColNames.join(', ') : ''}
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 0, ?${extraColPlaceholders.length ? ', ' + extraColPlaceholders.join(', ') : ''})
     ON DUPLICATE KEY UPDATE
       primary_provider = VALUES(primary_provider),
       pickup_location_name = VALUES(pickup_location_name),
       pickup_pincode = VALUES(pickup_pincode),
       pickup_cutoff_ist = VALUES(pickup_cutoff_ist),
       same_day_pickup_assumed = 0,
       courier_selection_mode = VALUES(courier_selection_mode),
       preferred_courier_ids = VALUES(preferred_courier_ids),
       blocked_courier_ids = VALUES(blocked_courier_ids),
       sculpture_insurance_enabled = 0,
       smart_orders_whatsapp_enabled = 0,
       updated_by = VALUES(updated_by),
       updated_at = NOW()${extraColUpdates.length ? ', ' + extraColUpdates.join(', ') : ''}`,
    [sId, provider, pickupLoc, pickupPin, cutoff, mode, JSON.stringify(prefIds), JSON.stringify(blkIds), actor, ...extraColValues]
  );

  return getStoreLogisticsSettings(sId);
};

const getPackagingProfiles = async (storeId) => {
  const sId = normalizeStoreId(storeId);
  if (!(await checkTableExists('packaging_profiles'))) {
    return [];
  }
  const [rows] = await pool.execute(
    `SELECT id, store_id, code, name, length_cm, breadth_cm, height_cm,
            empty_box_weight_grams, default_total_weight_grams, max_weight_grams,
            is_estimated, is_default, is_active, updated_at
     FROM packaging_profiles
     WHERE store_id = ? AND is_active = 1
     ORDER BY is_default DESC, id ASC`,
    [sId]
  );
  return (rows || []).map((r) => ({ ...r, is_estimated: true }));
};

/**
 * Loads Retail or Custom Forge order scoped STRICTLY by storeId.
 */
async function loadOrderForFulfillment({ storeId, orderId, isCustomForge = false }) {
  const sId = normalizeStoreId(storeId);
  if (isCustomForge && sId !== 2) {
    return { order: null, table: 'custom_forge_orders', isCustomForge: true };
  }
  const table = isCustomForge ? 'custom_forge_orders' : 'orders';
  const isNum = /^\d+$/.test(String(orderId || '').trim());
  const where = isNum ? 'id = ? AND store_id = ?' : 'order_number = ? AND store_id = ?';
  const param = isNum ? parseInt(orderId, 10) : String(orderId || '').trim();
  const [rows] = await pool.execute(`SELECT * FROM ${table} WHERE ${where} LIMIT 1`, [param, sId]);
  return { order: rows?.[0] || null, table, isCustomForge: Boolean(isCustomForge) };
}

/**
 * Selects optimal Shiprocket courier using store preferences, preferred/blocked lists, and live rates.
 */
async function selectCourierForShipment({ storeId, pickupPincode, pickupLocation, deliveryPincode, weightGrams, weightKg, lengthCm, breadthCm, heightCm, declaredValueRupees, isCod, settings, approvedCourierId = null }) {
  const grams = Number(weightGrams ?? Number(weightKg) * 1000);
  const dims = [Number(lengthCm), Number(breadthCm), Number(heightCm)];
  if (!Number.isFinite(grams) || grams < 10 || grams > 100000 || dims.some(d => !Number.isFinite(d) || d <= 0) || !/^\d{6}$/.test(String(pickupPincode || ''))) {
    return { ok: false, error: 'Verified physical measurements and pickup PIN required.' };
  }
  const srRes = await shiprocketService.checkServiceabilityAndRate({
    storeId, pickupPincode, pickupLocation, deliveryPincode, weightGrams: grams,
    dimensionsCm: { length: dims[0], breadth: dims[1], height: dims[2] },
    declaredValueRupees, cod: Boolean(isCod), includeCourierCandidates: true, forceRefresh: true
  });
  if (!srRes.available || !srRes.serviceable || !Array.isArray(srRes.couriers) || String(srRes.pickup_pincode) !== String(pickupPincode)) {
    return { ok: false, error: srRes.error || srRes.reason || 'No serviceable courier available' };
  }
  const blocked = new Set((settings?.blocked_courier_ids || []).map(Number));
  const preferred = new Set((settings?.preferred_courier_ids || []).map(Number));
  const mode = settings?.courier_selection_mode || 'cheapest_eligible';
  const money = v => v === null || v === undefined || String(v).trim() === '' ? NaN : Number(v);
  const candidates = srRes.couriers.map(c => ({
    courier: c, courier_id: Number(c.courier_company_id), courier_name: c.courier_name,
    freight_paise: Math.round(money(c.freight_charge ?? c.rate) * 100),
    cod_paise: isCod ? Math.round(money(c.cod_charges) * 100) : 0
  })).filter(c => Number.isSafeInteger(c.courier_id) && c.courier_id > 0 && c.courier_name &&
    !blocked.has(c.courier_id) && (!approvedCourierId || c.courier_id === approvedCourierId) &&
    (!isCod || Number(c.courier.cod) === 1) && Number.isSafeInteger(c.freight_paise) && c.freight_paise > 0 &&
    Number.isSafeInteger(c.cod_paise) && (isCod ? c.cod_paise > 0 : c.cod_paise === 0));
  if (new Set(candidates.map(c => c.courier_id)).size !== candidates.length) return { ok: false, error: 'Ambiguous courier quotes' };
  if (!candidates.length) return { ok: false, error: 'No eligible courier with valid positive quoted charge' };
  candidates.sort((a,b) => {
    if (mode === 'preferred_first') {
      const difference = Number(preferred.has(b.courier_id)) - Number(preferred.has(a.courier_id));
      if (difference) return difference;
    }
    if (mode === 'fastest') {
      const difference = (parseInt(a.courier.estimated_delivery_days,10)||99) - (parseInt(b.courier.estimated_delivery_days,10)||99);
      if (difference) return difference;
    }
    return (a.freight_paise + a.cod_paise) - (b.freight_paise + b.cod_paise);
  });
  const best = candidates[0];
  return { ok: true, ...best, pickup_dates: best.courier.available_pickup_dates || null };
}

/**
 * Authorized Staff Action: Unified "Ready to Ship" Approval for Store 1 & Store 2 (Retail + Custom Forge)
 */
const approveReadyToShip = async ({
  storeId,
  orderId,
  isCustomForge = false,
  qcPassed = false,
  physicallyPacked = false,
  weightGrams,
  lengthCm,
  breadthCm,
  heightCm,
  measurementSource,
  packagingProfileId = null,
  parcelCount = 1,
  parcels = null,
  providerOverride = null,
  notes = '',
  adminUser = {}
} = {}) => {
  const sId = normalizeStoreId(storeId);
  if (!(await checkTableExists('fulfillment_approvals')) || !(await checkTableExists('fulfillment_shipments')) || !(await checkTableExists('fulfillment_jobs'))) {
    const err = new Error('Migration 027 fulfillment tables are required before Ready to Ship approval.');
    err.statusCode = 503;
    throw err;
  }

  const staffUid = String(adminUser?.uid || adminUser?.firebase_uid || '').trim();
  const staffEmail = String(adminUser?.email || '').trim();
  if (!staffUid && !staffEmail) {
    const err = new Error('Authorized staff identity is required to approve Ready to Ship.');
    err.statusCode = 403;
    throw err;
  }

  if (qcPassed !== true) {
    const err = new Error('QC completion must be confirmed before approving Ready to Ship.');
    err.statusCode = 400;
    throw err;
  }
  if (physicallyPacked !== true) {
    const err = new Error('Physical packing must be confirmed before approving Ready to Ship.');
    err.statusCode = 400;
    throw err;
  }
  if (String(measurementSource || '').trim().toLowerCase() !== 'verified_physical') {
    const err = new Error('Estimated packaging profiles cannot count as verified physical measurements. Set measurement_source="verified_physical" after weighing and measuring.');
    err.statusCode = 400;
    throw err;
  }

  const parcelListInput = Array.isArray(parcels) && parcels.length > 0
    ? parcels
    : Array.from({ length: Math.max(1, Math.min(10, parseInt(parcelCount, 10) || 1)) }, () => ({
      weight_grams: weightGrams,
      length_cm: lengthCm,
      breadth_cm: breadthCm,
      height_cm: heightCm
    }));

  const normalizedParcels = parcelListInput.map((p, idx) => {
    const w = parseInt(p.weight_grams ?? weightGrams, 10);
    const l = Number(p.length_cm ?? lengthCm);
    const b = Number(p.breadth_cm ?? breadthCm);
    const h = Number(p.height_cm ?? heightCm);
    if (!Number.isFinite(w) || w < 10 || w > 100000 || !Number.isFinite(l) || l <= 0 || !Number.isFinite(b) || b <= 0 || !Number.isFinite(h) || h <= 0) {
      const err = new Error(`Parcel #${idx + 1} requires positive verified physical weight (10–100000 g) and L x B x H dimensions (cm).`);
      err.statusCode = 400;
      throw err;
    }
    return { parcel_index: idx + 1, weight_grams: w, length_cm: l, breadth_cm: b, height_cm: h };
  });

  const totalWeightGrams = normalizedParcels.reduce((sum, p) => sum + p.weight_grams, 0);
  const primaryDims = normalizedParcels[0];
  const isCf = Boolean(isCustomForge) || String(orderId).trim().toUpperCase().startsWith('CF-');
  const table = isCf ? 'custom_forge_orders' : 'orders';
  const cleanLookup = String(orderId).trim();
  const numericLookup = parseInt(cleanLookup, 10);
  const settings = await getStoreLogisticsSettings(sId);
  let chosenProvider = (settings.primary_provider && settings.primary_provider !== 'velocity')
    ? settings.primary_provider
    : 'shiprocket';
  if (providerOverride) {
    const requested = String(providerOverride).toLowerCase();
    if (requested === 'velocity') {
      const err = new Error('Velocity shipping is retired; use Shiprocket or Manual dispatch.');
      err.statusCode = 400;
      throw err;
    }
    if (['shiprocket', 'manual'].includes(requested)) {
      chosenProvider = requested;
    }
  }

  const approverLabel = staffEmail || staffUid;
  const dimsJson = JSON.stringify({
    length: primaryDims.length_cm,
    breadth: primaryDims.breadth_cm,
    height: primaryDims.height_cm,
    parcel_count: normalizedParcels.length
  });

  const conn = await pool.getConnection();
  const shipmentRows = [];
  const jobRows = [];
  let approvalId = null;
  let ord = null;
  let baseCheck = null;

  try {
    await conn.beginTransaction();

    // Lock parent order row exclusively so concurrent Ready-to-Ship approvals and cancel/refund races serialize atomically
    const [lockedRows] = await conn.execute(
      `SELECT * FROM ${table} WHERE (id = ? OR order_number = ?) AND store_id = ? LIMIT 1 FOR UPDATE`,
      [!Number.isNaN(numericLookup) ? numericLookup : 0, cleanLookup, sId]
    );
    ord = lockedRows?.[0] || null;
    if (!ord) {
      const err = new Error(`Store ${sId} order '${orderId}' not found.`);
      err.statusCode = 404;
      throw err;
    }

    baseCheck = validateOrderReadinessStrict(ord, { storeId: sId, isCustomForge: isCf, requireReadyToShipApproval: false });
    if (!baseCheck.eligible) {
      const err = new Error(baseCheck.reason);
      err.statusCode = 400;
      err.code = baseCheck.code;
      throw err;
    }

    const [appRes] = await conn.execute(
      `INSERT INTO fulfillment_approvals (
         store_id, order_id, is_custom_forge, order_number,
         qc_passed, physically_packed, payment_verified,
         verified_weight_grams, verified_length_cm, verified_breadth_cm, verified_height_cm,
         measurement_source, packaging_profile_id, parcel_count,
         approved_by_uid, approved_by_email, approval_note
       ) VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?, 'verified_physical', ?, ?, ?, ?, ?)`,
      [
        sId,
        ord.id,
        isCf ? 1 : 0,
        ord.order_number,
        totalWeightGrams,
        primaryDims.length_cm,
        primaryDims.breadth_cm,
        primaryDims.height_cm,
        packagingProfileId ? parseInt(packagingProfileId, 10) : null,
        normalizedParcels.length,
        staffUid || approverLabel,
        staffEmail || null,
        String(notes || '').slice(0, 500) || null
      ]
    );
    approvalId = appRes.insertId;

    const colCheck = await tableHasColumns(table, [
      'ready_to_ship_approved', 'ready_to_ship_approved_by', 'ready_to_ship_approved_at',
      'qc_passed', 'physically_packed', 'verified_weight_grams', 'verified_dimensions_cm',
      'measurement_source', 'packaging_profile_id', 'carrier_provider'
    ]);
    const sets = [];
    const params = [];
    if (colCheck.ready_to_ship_approved) sets.push('ready_to_ship_approved = 1');
    if (colCheck.ready_to_ship_approved_by) { sets.push('ready_to_ship_approved_by = ?'); params.push(approverLabel); }
    if (colCheck.ready_to_ship_approved_at) sets.push('ready_to_ship_approved_at = NOW()');
    if (colCheck.qc_passed) sets.push('qc_passed = 1');
    if (colCheck.physically_packed) sets.push('physically_packed = 1');
    if (colCheck.verified_weight_grams) { sets.push('verified_weight_grams = ?'); params.push(totalWeightGrams); }
    if (colCheck.verified_dimensions_cm) { sets.push('verified_dimensions_cm = ?'); params.push(dimsJson); }
    if (colCheck.measurement_source) sets.push("measurement_source = 'verified_physical'");
    if (colCheck.packaging_profile_id) { sets.push('packaging_profile_id = ?'); params.push(packagingProfileId ? parseInt(packagingProfileId, 10) : null); }
    if (colCheck.carrier_provider) { sets.push('carrier_provider = ?'); params.push(chosenProvider); }

    const statusCol = isCf ? 'production_status' : 'fulfillment_status';
    const targetReadyVal = isCf ? 'ready_to_ship' : 'READY_TO_SHIP';
    const currentStage = String(ord[statusCol] || '').toLowerCase();
    if (!['shipped', 'delivered', 'out_for_delivery'].includes(currentStage)) {
      sets.push(`${statusCol} = '${targetReadyVal}'`);
    }
    await conn.execute(
      `UPDATE ${table} SET ${sets.join(', ')} WHERE id = ? AND store_id = ?`,
      [...params, ord.id, sId]
    );

    if (isCf) {
      await conn.execute(
        'INSERT INTO custom_forge_order_status_history (order_id, new_status, note, changed_by, created_at) VALUES (?, ?, ?, ?, NOW())',
        [ord.id, 'ready_to_ship', `Ready to Ship approved (${normalizedParcels.length} parcel(s), ${totalWeightGrams}g verified physical)`, approverLabel]
      );
    } else {
      await conn.execute(
        'INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, ?, ?, ?, NOW())',
        [ord.id, 'READY_TO_SHIP', approverLabel, `Ready to Ship approved (${normalizedParcels.length} parcel(s), ${totalWeightGrams}g verified physical)`]
      );
    }

    for (const p of normalizedParcels) {
      const shipmentKey = `${sId}:${isCf ? 'cf' : 'retail'}:${ord.id}:${p.parcel_index}`;
      const channelOrderId = p.parcel_index === 1 ? ord.order_number : `${ord.order_number}-P${p.parcel_index}`;
      await conn.execute(
        `INSERT IGNORE INTO fulfillment_shipments (
           store_id, order_id, is_custom_forge, order_number, parcel_index,
           shipment_key, channel_order_id, carrier_provider,
           weight_grams, length_cm, breadth_cm, height_cm,
           measurement_source, shipment_status, insurance_active
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified_physical', 'APPROVED_PENDING_CREATE', 0)`,
        [
          sId, ord.id, isCf ? 1 : 0, ord.order_number, p.parcel_index,
          shipmentKey, channelOrderId, chosenProvider,
          p.weight_grams, p.length_cm, p.breadth_cm, p.height_cm
        ]
      );
      const [sRows] = await conn.execute('SELECT * FROM fulfillment_shipments WHERE shipment_key = ? LIMIT 1', [shipmentKey]);
      const shipment = sRows[0];
      shipmentRows.push(shipment);

      const jobKey = `job:${shipmentKey}`;
      await conn.execute(
        `INSERT IGNORE INTO fulfillment_jobs (
           store_id, shipment_id, order_id, is_custom_forge, parcel_index,
           job_key, current_step, status
         ) VALUES (?, ?, ?, ?, ?, ?, 'create_order', 'queued')`,
        [sId, shipment.id, ord.id, isCf ? 1 : 0, p.parcel_index, jobKey]
      );
      const [jRows] = await conn.execute('SELECT * FROM fulfillment_jobs WHERE job_key = ? LIMIT 1', [jobKey]);
      jobRows.push(jRows[0]);
    }

    if (await checkTableExists('shipping_financial_ledger')) {
      const shipMoney = toRupeesAndPaise(ord.shipping_charge, sId, isCf);
      const codMoney = toRupeesAndPaise(ord.cod_fee || 0, sId, isCf);
      await conn.execute(
        `INSERT IGNORE INTO shipping_financial_ledger (
           store_id, shipment_id, order_id, is_custom_forge, order_number, carrier_provider, payment_method,
           customer_shipping_paise, customer_cod_fee_paise,
           estimated_freight_paise, estimated_cod_paise,
           cod_remittance_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sId,
          shipmentRows[0]?.id || null,
          ord.id,
          isCf ? 1 : 0,
          ord.order_number,
          chosenProvider,
          baseCheck.isCod ? 'COD' : 'PREPAID',
          shipMoney.paise,
          baseCheck.isCod ? codMoney.paise : 0,
          parseInt(ord.actual_shipping_cost || 0, 10) || 0,
          baseCheck.isCod ? (parseInt(ord.actual_cod_cost || 0, 10) || 0) : 0,
          baseCheck.isCod ? 'pending_remittance' : 'not_applicable'
        ]
      );
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  let executionResults = [];
  const autoRun = chosenProvider === 'shiprocket' && isAutoFulfillEnabled(sId);
  if (autoRun) {
    for (const job of jobRows) {
      if (job.status === 'queued' || job.status === 'retry_wait') {
        const res = await processFulfillmentJob({ storeId: sId, jobId: job.id, workerOwner: `rts:${approverLabel}` });
        executionResults.push(res);
      }
    }
  }

  return {
    approved: true,
    approval_id: approvalId,
    store_id: sId,
    order_id: ord.id,
    order_number: ord.order_number,
    is_custom_forge: isCf,
    carrier_provider: chosenProvider,
    measurement_source: 'verified_physical',
    parcel_count: shipmentRows.length,
    shipments: shipmentRows,
    jobs: jobRows,
    auto_fulfill_executed: autoRun,
    execution_results: executionResults
  };
};

async function recordException({ storeId, shipmentId = null, orderId, isCustomForge = false, orderNumber, awbCode = null, exceptionType, severity = 'warning', summary, metadata = null, txConn = null }) {
  const db = txConn || pool;
  if (!(await checkTableExists('fulfillment_exceptions', db))) {
    if (txConn) {
      const err = new Error('fulfillment_exceptions table is required inside transactional exception recording.');
      err.statusCode = 503;
      err.code = 'FULFILLMENT_EXCEPTIONS_TABLE_MISSING';
      throw err;
    }
    return null;
  }
  const [res] = await db.execute(
    `INSERT INTO fulfillment_exceptions (
       store_id, shipment_id, order_id, is_custom_forge, order_number, awb_code,
       exception_type, severity, status, summary, metadata_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    [storeId, shipmentId, orderId, isCustomForge ? 1 : 0, orderNumber, awbCode, exceptionType, severity, String(summary || '').slice(0, 500), metadata ? JSON.stringify(metadata) : null]
  );
  return res.insertId;
}

/**
 * Crash Recovery: promotes expired running leases on external mutating steps to 'uncertain'.
 * Non-mutating steps (generate_label, generate_manifest) return safely to 'retry_wait'.
 */
const recoverExpiredLeases = async (storeId = null) => {
  if (!(await checkTableExists('fulfillment_jobs'))) return { recovered: 0, flagged_uncertain: 0 };
  const storeClause = storeId ? 'AND fj.store_id = ?' : '';
  const params = storeId ? [normalizeStoreId(storeId)] : [];

  const [expired] = await pool.execute(
    `SELECT fj.*, fs.order_number, fs.awb_code
     FROM fulfillment_jobs fj
     JOIN fulfillment_shipments fs ON fs.id = fj.shipment_id
     WHERE fj.status = 'running' AND fj.lease_expires_at IS NOT NULL AND fj.lease_expires_at < NOW() ${storeClause}`,
    params
  );

  let flaggedUncertain = 0;
  let returnedToRetry = 0;

  for (const job of expired || []) {
    if (MUTATING_STEPS.has(job.current_step)) {
      const [upd] = await pool.execute(
        `UPDATE fulfillment_jobs
         SET status = 'uncertain', uncertain_step = current_step, lease_token = NULL, lease_expires_at = NULL,
             last_error = 'Worker lease expired during external mutation; remote reconciliation required before retry.'
         WHERE id = ? AND status = 'running'`,
        [job.id]
      );
      if (Number(upd?.affectedRows || 0) > 0) {
        flaggedUncertain += 1;
        await pool.execute(
          "UPDATE fulfillment_shipments SET shipment_status = 'SYNC_UNCERTAIN', last_error = ? WHERE id = ?",
          [`Lease expired during ${job.current_step}`, job.shipment_id]
        ).catch(() => {});
        await recordException({
          storeId: job.store_id,
          shipmentId: job.shipment_id,
          orderId: job.order_id,
          isCustomForge: Boolean(job.is_custom_forge),
          orderNumber: job.order_number,
          awbCode: job.awb_code || null,
          exceptionType: 'SYNC_UNCERTAIN',
          severity: 'high',
          summary: `Worker crashed/timed out during '${job.current_step}'. Reconcile with Shiprocket before retrying.`
        }).catch(() => {});
      }
    } else {
      const [upd] = await pool.execute(
        `UPDATE fulfillment_jobs
         SET status = 'retry_wait', lease_token = NULL, lease_expires_at = NULL,
             next_retry_at = NOW(), last_error = 'Worker lease expired during non-mutating step; queued for retry.'
         WHERE id = ? AND status = 'running'`,
        [job.id]
      );
      if (Number(upd?.affectedRows || 0) > 0) returnedToRetry += 1;
    }
  }

  return { recovered: expired?.length || 0, flagged_uncertain: flaggedUncertain, returned_to_retry: returnedToRetry };
};

/**
 * Shared fail-closed validator for Shiprocket remote order reconciliation (worker + legacy paths).
 * Requires unique order & shipment match, exact authenticated seller & channel ownership,
 * strict agreement with any already-bound IDs/AWB, and rejects dummy AWBs or unapproved default 13324889.
 */
const validateAndExtractRemoteOrderMatch = ({
  storeId,
  remoteOrders = null,
  remoteOrder = null,
  expectedChannelOrderId,
  expectedSellerId,
  expectedChannelId,
  peerChannelId = null,
  boundSrOrderId = null,
  boundSrShipmentId = null,
  boundAwb = null,
  persistedChannelId = null,
  persistedCompanyId = null,
  authenticatedSellerId = null
}) => {
  const sId = normalizeStoreId(storeId);
  if (!expectedSellerId) {
    return { ok: false, found: false, ambiguous: false, code: 'SELLER_COMPANY_ID_REQUIRED', reason: `Store ${sId} requires configured seller company_id before reconciliation.` };
  }
  if (!authenticatedSellerId) {
    return { ok: false, found: false, ambiguous: false, code: 'SELLER_IDENTITY_UNAVAILABLE', reason: 'Authenticated Shiprocket seller company_id unavailable during reconciliation.' };
  }
  if (Number(authenticatedSellerId) !== Number(expectedSellerId)) {
    return { ok: false, found: false, ambiguous: false, code: 'RECONCILE_SELLER_COMPANY_MISMATCH', reason: `Authenticated seller ${authenticatedSellerId} mismatches Store ${sId} expected seller ${expectedSellerId}.` };
  }
  if (persistedCompanyId && Number(persistedCompanyId) !== Number(expectedSellerId)) {
    return { ok: false, found: false, ambiguous: false, code: 'RECONCILE_SELLER_COMPANY_MISMATCH', reason: `Persisted company_id ${persistedCompanyId} disagrees with Store ${sId} expected seller ${expectedSellerId}.` };
  }
  if (!expectedChannelId) {
    return { ok: false, found: false, ambiguous: false, code: 'SHIPROCKET_CHANNEL_ID_REQUIRED', reason: `Store ${sId} requires explicit configured channel_id before reconciliation.` };
  }

  const targetNum = String(expectedChannelOrderId || '').trim();
  let match = remoteOrder || null;
  if (Array.isArray(remoteOrders)) {
    const exactMatches = remoteOrders.filter(
      (r) => String(r?.channel_order_id || '').trim() === targetNum
    );
    if (exactMatches.length === 0) {
      return { ok: true, found: false, ambiguous: false };
    }
    if (exactMatches.length > 1) {
      return {
        ok: false,
        found: false,
        ambiguous: true,
        code: 'RECONCILE_AMBIGUOUS_REMOTE_ORDERS',
        reason: `Shiprocket search returned ${exactMatches.length} orders for ${targetNum}; refusing ambiguous reconciliation.`
      };
    }
    match = exactMatches[0];
  } else if (match) {
    const matchOrderNum = String(match.channel_order_id || '').trim();
    if (matchOrderNum && matchOrderNum !== targetNum) {
      return {
        ok: false,
        found: false,
        ambiguous: false,
        code: 'RECONCILE_CONFLICTING_IDENTIFIERS',
        reason: `Remote channel_order_id '${matchOrderNum}' mismatches expected '${targetNum}'.`
      };
    }
  } else {
    return { ok: true, found: false, ambiguous: false };
  }

  const remCompCheck = shiprocketService.parseStrictPositiveInt(match.company_id);
  if (remCompCheck.provided) {
    if (!remCompCheck.valid || remCompCheck.value !== Number(expectedSellerId)) {
      return {
        ok: false,
        found: false,
        ambiguous: false,
        code: 'RECONCILE_SELLER_COMPANY_MISMATCH',
        reason: `Remote Shiprocket company_id '${match.company_id}' does not match seller ${expectedSellerId}.`
      };
    }
  }

  const remChanCheck = shiprocketService.parseStrictPositiveInt(match.channel_id);
  if (!remChanCheck.provided || !remChanCheck.valid) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CHANNEL_UNVERIFIED',
      reason: `Remote Shiprocket order lacks valid channel_id ('${match.channel_id ?? ''}'); refusing cross-channel adoption.`
    };
  }
  const remChanId = remChanCheck.value;
  if (peerChannelId && remChanId === Number(peerChannelId)) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CROSS_STORE_CHANNEL',
      reason: `Remote channel_id ${remChanId} belongs to the other store.`
    };
  }
  if (remChanId === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID) {
    if (!(sId === 2 && persistedChannelId && Number(persistedChannelId) === shiprocketService.HISTORICAL_DEFAULT_CHANNEL_ID && boundSrOrderId)) {
      return {
        ok: false,
        found: false,
        ambiguous: false,
        code: 'RECONCILE_LEGACY_DEFAULT_CHANNEL_FORBIDDEN',
        reason: `Historical default channel ${remChanId} is rejected without exact pre-existing persisted linkage.`
      };
    }
  } else if (remChanId !== Number(expectedChannelId)) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CHANNEL_MISMATCH',
      reason: `Remote channel_id ${remChanId} mismatches Store ${sId} channel ${expectedChannelId}.`
    };
  }
  if (persistedChannelId && remChanId !== Number(persistedChannelId)) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CHANNEL_MISMATCH',
      reason: `Remote channel_id ${remChanId} mismatches persisted shipment channel ${persistedChannelId}.`
    };
  }

  const srOrderCheck = shiprocketService.parseStrictPositiveInt(match.id !== undefined ? match.id : match.order_id);
  if (!srOrderCheck.provided || !srOrderCheck.valid) {
    return {
      ok: false,
      found: false,
      ambiguous: true,
      code: 'RECONCILE_INVALID_ORDER_ID',
      reason: 'Remote Shiprocket order returned invalid or missing order_id.'
    };
  }
  const remSrOrderId = srOrderCheck.value;
  if (boundSrOrderId && Number(boundSrOrderId) !== remSrOrderId) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CONFLICTING_IDENTIFIERS',
      reason: `Remote Shiprocket order_id ${remSrOrderId} conflicts with bound order_id ${boundSrOrderId}.`
    };
  }

  let selectedShip = match.shipment && typeof match.shipment === 'object' ? match.shipment : null;
  if (Array.isArray(match.shipments)) {
    if (match.shipments.length > 1) {
      if (boundSrShipmentId) {
        const matchedShips = match.shipments.filter((sh) => sh && Number(sh.id) === Number(boundSrShipmentId));
        if (matchedShips.length !== 1) {
          return {
            ok: false,
            found: false,
            ambiguous: true,
            code: 'RECONCILE_AMBIGUOUS_REMOTE_SHIPMENTS',
            reason: `Remote order ${remSrOrderId} returned ${match.shipments.length} shipments and did not match bound shipment ${boundSrShipmentId}.`
          };
        }
        selectedShip = matchedShips[0];
      } else {
        return {
          ok: false,
          found: false,
          ambiguous: true,
          code: 'RECONCILE_AMBIGUOUS_REMOTE_SHIPMENTS',
          reason: `Remote order ${remSrOrderId} returned ${match.shipments.length} shipments for single parcel ${targetNum}.`
        };
      }
    } else if (match.shipments.length === 1) {
      selectedShip = match.shipments[0];
    }
  }

  const rawShipId = selectedShip?.id !== undefined ? selectedShip.id : match.shipment_id;
  const srShipCheck = shiprocketService.parseStrictPositiveInt(rawShipId);
  if (srShipCheck.provided && !srShipCheck.valid) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_INVALID_SHIPMENT_ID',
      reason: `Remote Shiprocket shipment_id '${rawShipId}' is malformed.`
    };
  }
  const remSrShipId = srShipCheck.value;
  if (boundSrShipmentId && remSrShipId && Number(boundSrShipmentId) !== remSrShipId) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CONFLICTING_IDENTIFIERS',
      reason: `Remote Shiprocket shipment_id ${remSrShipId} conflicts with bound shipment_id ${boundSrShipmentId}.`
    };
  }

  const rawRemoteAwb = String(selectedShip?.awb || match.awb_code || '').trim();
  if (rawRemoteAwb && shiprocketService.isDummyOrInvalidAwb(rawRemoteAwb)) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_DUMMY_AWB_REJECTED',
      reason: `Remote Shiprocket order returned dummy/invalid AWB '${rawRemoteAwb}'.`
    };
  }
  const remAwb = shiprocketService.sanitizeAwbCode(rawRemoteAwb) || null;
  if (boundAwb && remAwb && String(boundAwb).trim() !== remAwb) {
    return {
      ok: false,
      found: false,
      ambiguous: false,
      code: 'RECONCILE_CONFLICTING_IDENTIFIERS',
      reason: `Remote AWB ${remAwb} conflicts with bound AWB ${boundAwb}.`
    };
  }

  const courier = String(selectedShip?.courier || match.courier_name || '').trim() || null;
  const pickupTok = String(selectedShip?.pickup_token_number || match.pickup_token_number || '').trim() || null;
  const remoteStatusRaw = String(selectedShip?.status || match.current_status || match.status || '').trim();

  return {
    ok: true,
    found: true,
    ambiguous: false,
    srOrderId: remSrOrderId,
    srShipmentId: remSrShipId,
    awbCode: remAwb,
    courierName: courier,
    courierId: shiprocketService.parseStrictPositiveInt(selectedShip?.courier_company_id ?? selectedShip?.courier_id ?? match.courier_company_id ?? match.courier_id).value,
    pickupToken: pickupTok,
    remoteStatusRaw,
    channelId: remChanId,
    companyId: remCompCheck.value || Number(expectedSellerId)
  };
};

/**
 * Reconciles an 'uncertain' fulfillment job safely using read-only Shiprocket queries.
 * NEVER blindly retries an unverified external creation/AWB/pickup call, never regresses
 * status, and persists verified identity atomically inside a fenced FOR UPDATE transaction.
 */
const reconcileUncertainJob = async ({ storeId, jobId, confirmRetryIfAbsent = false } = {}) => {
  const sId = normalizeStoreId(storeId);
  const peerId = sId === 1 ? 2 : 1;
  const [settings, peerSettings] = await Promise.all([
    getEffectiveStoreLogisticsSettings(sId, { strict: true }),
    getEffectiveStoreLogisticsSettings(peerId, { strict: true })
  ]);
  if (settings.settings_conflict) {
    return {
      reconciled: false,
      uncertain: true,
      code: settings.settings_conflict.code || 'SETTINGS_CONFLICT',
      reason: settings.settings_conflict.message || 'Conflicting logistics configuration blocked reconciliation.'
    };
  }

  const [jRows] = await pool.execute('SELECT * FROM fulfillment_jobs WHERE id = ? AND store_id = ? LIMIT 1', [jobId, sId]);
  const job = jRows?.[0];
  if (!job) {
    const err = new Error('Fulfillment job not found.');
    err.statusCode = 404;
    throw err;
  }
  if (String(job.last_error || '').startsWith('UNVERIFIED_AUTO_ASSIGNED_COURIER:')) {
    return { reconciled: false, found: null, blocked: true, code: 'UNVERIFIED_AUTO_ASSIGNED_COURIER', reason: 'Manual provider investigation required; no automatic reconciliation or pickup.' };
  }
  const [sRows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1', [job.shipment_id, sId]);
  const shipment = sRows?.[0];
  if (!shipment) {
    const err = new Error('Shipment record not found.');
    err.statusCode = 404;
    throw err;
  }

  const expectedSellerId = settings.shiprocket_company_id || null;
  const expectedChannelId = settings.shiprocket_channel_id || null;
  const peerChannelId = peerSettings.shiprocket_channel_id || null;
  const snapshot = {
    jobStatus: String(job.status || '').toLowerCase(),
    attempts: Number(job.attempts || 0),
    currentStep: job.current_step || null,
    uncertainStep: job.uncertain_step || null,
    srOrderId: shipment.shiprocket_order_id ? String(shipment.shiprocket_order_id) : null,
    srShipmentId: shipment.shiprocket_shipment_id ? String(shipment.shiprocket_shipment_id) : null,
    awbCode: shipment.awb_code ? String(shipment.awb_code).trim() : null,
    pickupToken: shipment.pickup_token_number ? String(shipment.pickup_token_number).trim() : null,
    labelUrl: shipment.label_url ? String(shipment.label_url).trim() : null,
    shipmentStatus: String(shipment.shipment_status || '').toUpperCase(),
    channelId: shipment.shiprocket_channel_id ? Number(shipment.shiprocket_channel_id) : null,
    companyId: shipment.shiprocket_company_id ? Number(shipment.shiprocket_company_id) : null
  };

  let lookupPayload = null;
  if (shipment.shiprocket_order_id) {
    const byId = await shiprocketService.getShiprocketOrderById({ shiprocketOrderId: shipment.shiprocket_order_id, storeId: sId });
    if (byId.ambiguous || !byId.ok) {
      return { reconciled: false, uncertain: true, code: 'RECONCILE_LOOKUP_FAILED', reason: byId.error || 'Shiprocket order lookup failed.' };
    }
    lookupPayload = validateAndExtractRemoteOrderMatch({
      storeId: sId,
      remoteOrder: byId.order,
      expectedChannelOrderId: shipment.channel_order_id,
      expectedSellerId,
      expectedChannelId,
      peerChannelId,
      boundSrOrderId: shipment.shiprocket_order_id,
      boundSrShipmentId: shipment.shiprocket_shipment_id,
      boundAwb: shipment.awb_code,
      persistedChannelId: shipment.shiprocket_channel_id,
      persistedCompanyId: shipment.shiprocket_company_id,
      authenticatedSellerId: byId.sellerCompanyId
    });
  } else {
    const search = await shiprocketService.lookupOrdersBySearch({ searchQuery: shipment.channel_order_id, storeId: sId });
    if (search.ambiguous || !search.ok) {
      return { reconciled: false, uncertain: true, code: 'RECONCILE_LOOKUP_FAILED', reason: search.error || 'Shiprocket search lookup failed.' };
    }
    lookupPayload = validateAndExtractRemoteOrderMatch({
      storeId: sId,
      remoteOrders: search.orders || [],
      expectedChannelOrderId: shipment.channel_order_id,
      expectedSellerId,
      expectedChannelId,
      peerChannelId,
      boundSrOrderId: shipment.shiprocket_order_id,
      boundSrShipmentId: shipment.shiprocket_shipment_id,
      boundAwb: shipment.awb_code,
      persistedChannelId: shipment.shiprocket_channel_id,
      persistedCompanyId: shipment.shiprocket_company_id,
      authenticatedSellerId: search.sellerCompanyId
    });
  }

  if (!lookupPayload.ok) {
    return {
      reconciled: false,
      uncertain: true,
      code: lookupPayload.code || 'RECONCILE_VALIDATION_FAILED',
      reason: lookupPayload.reason || 'Shiprocket reconciliation validation failed.'
    };
  }

  const assertLockedSnapshotUnchanged = (lockedJob, lockedShip) => {
    if (!lockedJob || String(lockedJob.status || '').toLowerCase() !== 'uncertain') {
      throw Object.assign(new Error('Reconciliation fence lost: fulfillment job is no longer in uncertain state.'), {
        statusCode: 409,
        code: 'RECONCILE_FENCE_LOST'
      });
    }
    if (
      Number(lockedJob.attempts || 0) !== snapshot.attempts ||
      (lockedJob.current_step || null) !== snapshot.currentStep ||
      (lockedJob.uncertain_step || null) !== snapshot.uncertainStep
    ) {
      throw Object.assign(new Error('Reconciliation aborted: job state or attempts changed concurrently before lock.'), {
        statusCode: 409,
        code: 'RECONCILE_CONCURRENT_STATE_CHANGED'
      });
    }
    if (!lockedShip) {
      throw Object.assign(new Error('Reconciliation aborted: shipment record vanished under lock.'), {
        statusCode: 409,
        code: 'TARGET_SHIPMENT_VANISHED'
      });
    }
    const curSrOrderId = lockedShip.shiprocket_order_id ? String(lockedShip.shiprocket_order_id) : null;
    const curSrShipId = lockedShip.shiprocket_shipment_id ? String(lockedShip.shiprocket_shipment_id) : null;
    const curAwb = lockedShip.awb_code ? String(lockedShip.awb_code).trim() : null;
    const curPickup = lockedShip.pickup_token_number ? String(lockedShip.pickup_token_number).trim() : null;
    const curLabel = lockedShip.label_url ? String(lockedShip.label_url).trim() : null;
    const curStatus = String(lockedShip.shipment_status || '').toUpperCase();
    const curChan = lockedShip.shiprocket_channel_id ? Number(lockedShip.shiprocket_channel_id) : null;
    const curComp = lockedShip.shiprocket_company_id ? Number(lockedShip.shiprocket_company_id) : null;
    if (
      curSrOrderId !== snapshot.srOrderId ||
      curSrShipId !== snapshot.srShipmentId ||
      curAwb !== snapshot.awbCode ||
      curPickup !== snapshot.pickupToken ||
      curLabel !== snapshot.labelUrl ||
      curStatus !== snapshot.shipmentStatus ||
      curChan !== snapshot.channelId ||
      curComp !== snapshot.companyId
    ) {
      throw Object.assign(
        new Error('Reconciliation aborted: concurrent shipment state or identity mutation detected under lock.'),
        { statusCode: 409, code: 'RECONCILE_CONCURRENT_STATE_CHANGED' }
      );
    }
  };

  if (lookupPayload.found) {
    const shipMetaCols = await tableHasColumns('fulfillment_shipments', ['shiprocket_channel_id', 'shiprocket_company_id', 'brand_name']);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [lockedJRows] = await connection.execute(
        'SELECT id, status, attempts, current_step, uncertain_step FROM fulfillment_jobs WHERE id = ? AND store_id = ? LIMIT 1 FOR UPDATE',
        [job.id, sId]
      );
      const [lockedSRows] = await connection.execute(
        'SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1 FOR UPDATE',
        [shipment.id, sId]
      );
      const lockedJ = lockedJRows?.[0] || null;
      const lockedS = lockedSRows?.[0] || null;
      assertLockedSnapshotUnchanged(lockedJ, lockedS);

      // Recheck remote lookup against locked row identity & ownership before recomputing state
      if (
        (lockedS.shiprocket_order_id && String(lockedS.shiprocket_order_id) !== String(lookupPayload.srOrderId)) ||
        (lockedS.shiprocket_shipment_id && lookupPayload.srShipmentId && String(lockedS.shiprocket_shipment_id) !== String(lookupPayload.srShipmentId)) ||
        (lockedS.awb_code && lookupPayload.awbCode && String(lockedS.awb_code).trim() !== String(lookupPayload.awbCode).trim()) ||
        (lockedS.shiprocket_channel_id && lookupPayload.channelId && Number(lockedS.shiprocket_channel_id) !== Number(lookupPayload.channelId)) ||
        (lockedS.shiprocket_company_id && lookupPayload.companyId && Number(lockedS.shiprocket_company_id) !== Number(lookupPayload.companyId))
      ) {
        throw Object.assign(new Error('Reconciliation aborted: locked shipment identity conflicts with remote match.'), {
          statusCode: 409,
          code: 'RECONCILE_CONCURRENT_STATE_CHANGED'
        });
      }

      // A controlled job with a persisted approved quote must not adopt a recovered AWB
      // unless the carrier supplies the exact approved courier identity.
      if ((lookupPayload.awbCode || lockedS.awb_code) && Number(lockedS.courier_id)>0 && Number(lockedS.freight_charge_paise)>0 &&
          Number(lookupPayload.courierId)!==Number(lockedS.courier_id)) {
        throw Object.assign(new Error('Recovered AWB courier ID missing or differs from approved courier; manual investigation required.'), {code:'UNVERIFIED_AUTO_ASSIGNED_COURIER',statusCode:409});
      }
      const finalSrOrderId = String(lookupPayload.srOrderId);
      const finalSrShipId = lookupPayload.srShipmentId
        ? String(lookupPayload.srShipmentId)
        : (lockedS.shiprocket_shipment_id ? String(lockedS.shiprocket_shipment_id) : null);
      const finalAwb = lookupPayload.awbCode || lockedS.awb_code || null;
      const finalCourier = lookupPayload.courierName || lockedS.courier_name || null;
      const finalPickupTok = lookupPayload.pickupToken || lockedS.pickup_token_number || null;

      const existingStatusUpper = String(lockedS.shipment_status || '').toUpperCase();
      const existingRank = SHIPMENT_STAGE_RANK[existingStatusUpper] || 0;
      const remoteNorm = lookupPayload.remoteStatusRaw
        ? shiprocketService.normalizeShiprocketTrackingStatus(lookupPayload.remoteStatusRaw)
        : null;
      const remoteStateUpper = remoteNorm?.shippingState ? remoteNorm.shippingState.toUpperCase() : null;
      const remoteRank = remoteStateUpper ? (SHIPMENT_STAGE_RANK[remoteStateUpper] || 0) : 0;

      let candidateStatus = 'NEW';
      if (finalAwb && finalPickupTok) candidateStatus = 'PICKUP_SCHEDULED';
      else if (finalAwb && lockedS.label_url) candidateStatus = 'LABEL_GENERATED';
      else if (finalAwb) candidateStatus = 'AWB_ASSIGNED';
      if (remoteRank >= (SHIPMENT_STAGE_RANK[candidateStatus] || 0) && remoteStateUpper && SHIPMENT_STAGE_RANK[remoteStateUpper]) {
        candidateStatus = remoteStateUpper;
      }
      const candidateRank = SHIPMENT_STAGE_RANK[candidateStatus] || 0;
      const effectiveStatus = (existingRank > candidateRank && existingRank > 0) ? existingStatusUpper : candidateStatus;
      const effectiveRank = Math.max(existingRank, candidateRank);

      // Recompute monotonic next step from locked rows without repeating paid/mutating AWB or pickup
      let nextStep = 'assign_awb';
      let nextJobStatus = 'queued';
      if (effectiveRank >= 4) {
        nextStep = 'generate_manifest';
        nextJobStatus = 'completed';
      } else if (finalAwb && finalPickupTok) {
        nextStep = 'generate_manifest';
      } else if (finalAwb) {
        nextStep = (lockedS.label_url || lockedJ.uncertain_step === 'request_pickup') ? 'request_pickup' : 'generate_label';
      }

      const shipSets = [
        "shiprocket_order_id = COALESCE(NULLIF(?, ''), shiprocket_order_id)",
        "shiprocket_shipment_id = COALESCE(NULLIF(?, ''), shiprocket_shipment_id)",
        "awb_code = COALESCE(NULLIF(?, ''), awb_code)",
        "courier_name = COALESCE(NULLIF(?, ''), courier_name)",
        "pickup_token_number = COALESCE(NULLIF(?, ''), pickup_token_number)",
        'shipment_status = ?',
        'last_error = NULL'
      ];
      const shipParams = [finalSrOrderId, finalSrShipId || '', finalAwb || '', finalCourier || '', finalPickupTok || '', effectiveStatus];
      if (shipMetaCols.shiprocket_company_id) {
        shipSets.push('shiprocket_company_id = COALESCE(shiprocket_company_id, ?)');
        shipParams.push(lookupPayload.companyId);
      }
      if (shipMetaCols.shiprocket_channel_id) {
        shipSets.push('shiprocket_channel_id = COALESCE(shiprocket_channel_id, ?)');
        shipParams.push(lookupPayload.channelId);
      }
      shipParams.push(shipment.id, sId);

      const [sUpd] = await connection.execute(
        `UPDATE fulfillment_shipments SET ${shipSets.join(', ')} WHERE id = ? AND store_id = ?`,
        shipParams
      );
      if (Number(sUpd?.affectedRows || 0) !== 1) {
        throw Object.assign(new Error('Failed updating fulfillment_shipments during reconciliation.'), { code: 'RECONCILE_PERSISTENCE_FAILED', statusCode: 500 });
      }

      const [jUpd] = await connection.execute(
        `UPDATE fulfillment_jobs
         SET status = ?, current_step = ?, uncertain_step = NULL, lease_token = NULL, lease_expires_at = NULL, last_error = NULL
         WHERE id = ? AND store_id = ? AND status = 'uncertain'`,
        [nextJobStatus, nextStep, job.id, sId]
      );
      if (Number(jUpd?.affectedRows || 0) !== 1) {
        throw Object.assign(new Error('Failed updating fulfillment_jobs during fenced reconciliation.'), { code: 'RECONCILE_PERSISTENCE_FAILED', statusCode: 500 });
      }

      if (await checkTableExists('fulfillment_exceptions', connection)) {
        await connection.execute(
          "UPDATE fulfillment_exceptions SET status = 'resolved', resolution_action = 'reconciled_remote_found', resolved_at = NOW() WHERE shipment_id = ? AND status = 'open'",
          [shipment.id]
        );
      }

      await connection.commit();
      return {
        reconciled: true,
        found: true,
        job_status: nextJobStatus,
        next_step: nextStep,
        shipment_status: effectiveStatus,
        shiprocket_order_id: finalSrOrderId,
        shiprocket_shipment_id: finalSrShipId,
        awb_code: finalAwb,
        channel_id: lookupPayload.channelId,
        company_id: lookupPayload.companyId
      };
    } catch (txErr) {
      await connection.rollback().catch(() => {});
      throw txErr;
    } finally {
      if (connection) connection.release();
    }
  }

  // Absent remotely
  if (!confirmRetryIfAbsent) {
    return {
      reconciled: true,
      found: false,
      ready_to_retry: false,
      reason: 'Confirmed absent in Shiprocket; call reconcile with confirmRetryIfAbsent=true to re-queue safely.'
    };
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [lockedJRows] = await connection.execute(
      'SELECT id, status, attempts, current_step, uncertain_step FROM fulfillment_jobs WHERE id = ? AND store_id = ? LIMIT 1 FOR UPDATE',
      [job.id, sId]
    );
    const [lockedSRows] = await connection.execute(
      'SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1 FOR UPDATE',
      [shipment.id, sId]
    );
    const lockedJ = lockedJRows?.[0] || null;
    const lockedS = lockedSRows?.[0] || null;
    assertLockedSnapshotUnchanged(lockedJ, lockedS);

    const existingStatusUpper = String(lockedS.shipment_status || '').toUpperCase();
    const existingRank = SHIPMENT_STAGE_RANK[existingStatusUpper] || 0;
    if (
      existingRank > 0 ||
      lockedS.shiprocket_order_id ||
      lockedS.shiprocket_shipment_id ||
      lockedS.awb_code ||
      lockedS.pickup_token_number
    ) {
      throw Object.assign(
        new Error('Reconciliation aborted: cannot re-queue absent job because locked shipment already has bound identifiers or advanced stage.'),
        { statusCode: 409, code: 'RECONCILE_CONCURRENT_STATE_CHANGED' }
      );
    }

    const nextAbsentStep = lockedJ.uncertain_step || lockedJ.current_step;
    const [jUpd] = await connection.execute(
      `UPDATE fulfillment_jobs
       SET status = 'queued', current_step = COALESCE(uncertain_step, current_step), uncertain_step = NULL,
           lease_token = NULL, lease_expires_at = NULL, last_error = 'Confirmed absent remotely; re-queued safely.'
       WHERE id = ? AND store_id = ? AND status = 'uncertain'`,
      [job.id, sId]
    );
    if (Number(jUpd?.affectedRows || 0) !== 1) {
      throw Object.assign(new Error('Reconciliation fence lost while re-queuing absent job.'), { code: 'RECONCILE_FENCE_LOST', statusCode: 409 });
    }
    if (existingRank === 0 || existingStatusUpper === 'SYNC_UNCERTAIN') {
      await connection.execute(
        "UPDATE fulfillment_shipments SET shipment_status = 'APPROVED_PENDING_CREATE', last_error = NULL WHERE id = ? AND store_id = ?",
        [shipment.id, sId]
      );
    }
    if (await checkTableExists('fulfillment_exceptions', connection)) {
      await connection.execute(
        "UPDATE fulfillment_exceptions SET status = 'resolved', resolution_action = 'reconciled_absent_requeued', resolved_at = NOW() WHERE shipment_id = ? AND status = 'open'",
        [shipment.id]
      );
    }
    await connection.commit();
    return { reconciled: true, found: false, ready_to_retry: true, next_step: nextAbsentStep };
  } catch (txErr) {
    await connection.rollback().catch(() => {});
    throw txErr;
  } finally {
    if (connection) connection.release();
  }
};

/**
 * Executes a durable Ready-to-Ship fulfillment pipeline job under an exclusive DB lease.
 */
const processFulfillmentJob = async ({ storeId, jobId, workerOwner = 'worker', approvedCourierId = null, approvedMaxChargePaise = null } = {}) => {
  const sId = normalizeStoreId(storeId);
  const leaseToken = crypto.randomBytes(16).toString('hex');

  const [claim] = await pool.execute(
    `UPDATE fulfillment_jobs
     SET status = 'running',
         lease_token = ?,
         lease_owner = ?,
         lease_expires_at = DATE_ADD(NOW(), INTERVAL ${LEASE_SECONDS} SECOND),
         attempts = attempts + 1
     WHERE id = ? AND store_id = ?
       AND status IN ('queued', 'retry_wait')`,
    [leaseToken, String(workerOwner).slice(0, 120), jobId, sId]
  );

  if (Number(claim?.affectedRows || 0) === 0) {
    const [cur] = await pool.execute('SELECT id, status, current_step, uncertain_step FROM fulfillment_jobs WHERE id = ? AND store_id = ?', [jobId, sId]);
    return { processed: false, skipped: true, job: cur?.[0] || null, reason: `Job status is '${cur?.[0]?.status || 'missing'}' and cannot start.` };
  }

  const assertLeaseHeld = async () => {
    const [rows] = await pool.execute("SELECT * FROM fulfillment_jobs WHERE id = ? AND store_id = ? AND lease_token = ? AND status = 'running' AND lease_expires_at > NOW() LIMIT 1", [jobId, sId, leaseToken]);
    return rows?.[0] || null;
  };

  try {
    let job = await assertLeaseHeld();
    if (!job) return { processed: false, lost_lease: true };

    const [sRows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1', [job.shipment_id, sId]);
    let shipment = sRows?.[0];
    if (!shipment) throw new Error('Shipment record disappeared for job');

    const isCf = Boolean(shipment.is_custom_forge);
    const { order: ord, table } = await loadOrderForFulfillment({ storeId: sId, orderId: shipment.order_id, isCustomForge: isCf });
    const strictGate = validateOrderReadinessStrict(ord, { storeId: sId, isCustomForge: isCf, requireReadyToShipApproval: true });
    if (!strictGate.eligible) {
      await pool.execute(
        "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
        [strictGate.reason, jobId, leaseToken]
      );
      return { processed: false, blocked: true, code: strictGate.code, reason: strictGate.reason };
    }

    const srCfg = shiprocketService.getShiprocketConfig(sId);
    if (!srCfg.enabled || !srCfg.configured) {
      await pool.execute(
        "UPDATE fulfillment_jobs SET status = 'retry_wait', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
        [`Shiprocket disabled or unconfigured for Store ${sId}`, jobId, leaseToken]
      );
      return { processed: false, code: 'SHIPROCKET_DISABLED_OR_UNCONFIGURED', reason: `Shiprocket disabled or unconfigured for Store ${sId}` };
    }

    const settings = await getEffectiveStoreLogisticsSettings(sId, { strict: true });
    if (settings.settings_conflict) {
      await pool.execute(
        "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
        [settings.settings_conflict.message || settings.settings_conflict.code, jobId, leaseToken]
      );
      return {
        processed: false,
        blocked: true,
        code: settings.settings_conflict.code || 'SETTINGS_CONFLICT',
        reason: settings.settings_conflict.message || 'Conflicting logistics configuration between DB and environment.'
      };
    }
    const peerSettings = await getEffectiveStoreLogisticsSettings(sId === 1 ? 2 : 1, { strict: false });
    const strictPositiveInteger = v => (typeof v === 'number' || typeof v === 'string') && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
    const approvedCourier = strictPositiveInteger(approvedCourierId);
    const approvedLimit = strictPositiveInteger(approvedMaxChargePaise);
    const holdForApproval = async (code, reason) => {
      await pool.execute("UPDATE fulfillment_jobs SET status = 'retry_wait', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?", [reason, jobId, leaseToken]);
      return { processed: false, blocked: true, code, reason };
    };
    const getApprovedQuote = async (parcel, addr, isCod, declaredValueRupees) => {
      if (!Number.isSafeInteger(approvedCourier) || approvedCourier <= 0 || !Number.isSafeInteger(approvedLimit) || approvedLimit <= 0) {
        return { ok: false, code: 'EXPLICIT_COURIER_APPROVAL_REQUIRED', error: 'Approve exact courier ID and maximum charge in paise for this job.' };
      }
      const q = await selectCourierForShipment({
        storeId: sId, pickupPincode: settings.pickup_pincode, pickupLocation: settings.pickup_location_name,
        deliveryPincode: addr.pincode, weightGrams: parcel.weight_grams, lengthCm: parcel.length_cm,
        breadthCm: parcel.breadth_cm, heightCm: parcel.height_cm, declaredValueRupees, isCod, settings, approvedCourierId: approvedCourier
      });
      if (!q.ok) return { ...q, code: 'COURIER_QUOTE_UNAVAILABLE' };
      if (q.courier_id !== approvedCourier || (q.freight_paise + q.cod_paise) > approvedLimit) return { ok: false, code: 'COURIER_QUOTE_EXCEEDS_APPROVAL', error: 'Fresh quote exceeds approved charge or courier ID.' };
      const [saved] = await pool.execute(
        `UPDATE fulfillment_shipments fs JOIN fulfillment_jobs fj ON fj.shipment_id = fs.id AND fj.store_id = fs.store_id
         SET fs.courier_id = ?, fs.courier_name = ?, fs.freight_charge_paise = ?, fs.cod_fee_paise = ?
         WHERE fs.id = ? AND fs.store_id = ? AND fj.id = ? AND fj.lease_token = ? AND fj.status = 'running' AND fj.lease_expires_at > NOW()`,
        [q.courier_id, q.courier_name, q.freight_paise, q.cod_paise, parcel.id, sId, jobId, leaseToken]
      );
      if (Number(saved?.affectedRows || 0) !== 1 || !(await assertLeaseHeld())) throw new Error('Could not persist approved quote under held lease');
      Object.assign(parcel,{courier_id:q.courier_id,courier_name:q.courier_name,freight_charge_paise:q.freight_paise,cod_fee_paise:q.cod_paise});
      return q;
    };
    const shipmentIdentity = row => JSON.stringify([row.id, row.store_id, row.order_id, row.is_custom_forge, row.parcel_index, row.channel_order_id, row.shiprocket_order_id, row.shiprocket_shipment_id, row.awb_code, row.shipment_status, row.weight_grams, row.length_cm, row.breadth_cm, row.height_cm, row.label_url, row.pickup_status, row.pickup_scheduled_date, row.manifest_url, Number(row.courier_id||0),String(row.courier_name||''),Number(row.freight_charge_paise||0),Number(row.cod_fee_paise||0)]);
    const assertSnapshotBeforeTransport = async (expectedOrder, parcel, step) => {
      const { order: latestOrder } = await loadOrderForFulfillment({ storeId: sId, orderId: parcel.order_id, isCustomForge: isCf });
      const [[latestParcel]] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ?', [parcel.id,sId]);
      const active = await assertLeaseHeld();
      const latestGate = validateOrderReadinessStrict(latestOrder,{storeId:sId,isCustomForge:isCf,requireReadyToShipApproval:true});
      if (!active || active.current_step !== step || !latestGate.eligible || !latestParcel || shipmentIdentity(latestParcel) !== shipmentIdentity(parcel) ||
        JSON.stringify(latestOrder) !== JSON.stringify(expectedOrder)) throw new Error('Fulfillment snapshot or lease changed before carrier mutation');
    };
    const withResultFence = async (parcel, step, work) => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [[parent]] = await conn.execute(`SELECT * FROM ${table} WHERE id=? AND store_id=? FOR UPDATE`,[parcel.order_id,sId]);
        const [[locked]] = await conn.execute('SELECT * FROM fulfillment_shipments WHERE id=? AND store_id=? FOR UPDATE',[parcel.id,sId]);
        const [[active]] = await conn.execute("SELECT * FROM fulfillment_jobs WHERE id=? AND shipment_id=? AND store_id=? AND lease_token=? AND status='running' AND lease_expires_at>NOW() FOR UPDATE",[jobId,parcel.id,sId,leaseToken]);
        if (!parent || !locked || !active || active.current_step !== step || shipmentIdentity(locked)!==shipmentIdentity(parcel)) throw new Error('Remote result not persisted: shipment or active lease changed; reconcile before retry');
        const updateJob = async (sql, params) => {
          const [r]=await conn.execute(sql+" AND store_id = ? AND status = 'running' AND lease_expires_at > NOW()",[...params,sId]);
          if (Number(r?.affectedRows||0)!==1) throw new Error('Lost lease during remote result persistence');
        };
        await work(conn,updateJob,parent);
        await conn.commit();
      } catch(err) { await conn.rollback().catch(()=>{}); throw err; }
      finally { conn.release(); }
    };
    const holdUncertain = async (conn,updateJob,step,reason) => updateJob("UPDATE fulfillment_jobs SET status='uncertain', uncertain_step=?, lease_token=NULL, lease_expires_at=NULL, last_error=? WHERE id=? AND lease_token=?",[step,reason,jobId,leaseToken]);
    const startIdx = Math.max(0, STEP_ORDER.indexOf(job.current_step));

    for (let i = startIdx; i < STEP_ORDER.length; i++) {
      const step = STEP_ORDER[i];
      job = await assertLeaseHeld();
      if (!job) return { processed: false, lost_lease: true };

      // Re-verify parent order eligibility (blocks mid-pipeline cancellations/refunds before every step)
      const { order: freshOrd } = await loadOrderForFulfillment({ storeId: sId, orderId: shipment.order_id, isCustomForge: isCf });
      const stepGate = validateOrderReadinessStrict(freshOrd, { storeId: sId, isCustomForge: isCf, requireReadyToShipApproval: true });
      if (!stepGate.eligible) {
        await pool.execute(
          "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
          [`Aborted before ${step}: ${stepGate.reason}`, jobId, leaseToken]
        );
        return { processed: false, blocked: true, step, code: stepGate.code, reason: stepGate.reason };
      }

      // Reload latest shipment state before step
      const [latestSRows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? LIMIT 1', [shipment.id]);
      shipment = latestSRows[0];
      if (!shipment || Number(shipment.store_id)!==sId || Number(shipment.id)!==Number(job.shipment_id)) throw new Error('Shipment ownership changed');
      if (!approvedCourier || !approvedLimit) return holdForApproval('EXPLICIT_COURIER_APPROVAL_REQUIRED','Approve exact courier ID and maximum charge in paise for this job.');
      if (step !== 'create_order' && (Number(shipment.courier_id)!==approvedCourier || !Number.isSafeInteger(Number(shipment.freight_charge_paise)) || Number(shipment.freight_charge_paise)<=0 ||
          Number(shipment.freight_charge_paise)+Number(shipment.cod_fee_paise||0)>approvedLimit)) return holdForApproval('COURIER_APPROVAL_MISMATCH','Resumed job requires persisted approved courier and positive charge within current approval.');

      if (step === 'create_order') {
        if (shipment.shiprocket_order_id) {
          await withResultFence(shipment,step,async(conn,updateJob)=>updateJob("UPDATE fulfillment_jobs SET current_step='assign_awb' WHERE id=? AND lease_token=?",[jobId,leaseToken]));
          continue;
        }

        const prereq = await shiprocketService.verifyDispatchPrerequisites({
          storeId: sId,
          pickupLocation: settings.pickup_location_name,
          pickupLocationId: settings.pickup_location_id || null,
          pickupAddress: settings.pickup_address || null,
          pickupPincode: settings.pickup_pincode || null,
          apiOnlyPickupAllowed: settings.api_only_pickup_allowed,
          sellerCompanyId: settings.shiprocket_company_id || null,
          channelId: settings.shiprocket_channel_id || null,
          brandName: settings.brand_name || null,
          storeConfig: {
            ...srCfg,
            pickupLocation: settings.pickup_location_name,
            pickupLocationId: settings.pickup_location_id,
            pickupAddress: settings.pickup_address,
            pickupPincode: settings.pickup_pincode,
            companyId: settings.shiprocket_company_id,
            channelId: settings.shiprocket_channel_id,
            brandName: settings.brand_name,
            apiOnlyPickupAllowed: settings.api_only_pickup_allowed,
            settings_conflict: settings.settings_conflict
          },
          peerConfig: {
            ...shiprocketService.getShiprocketConfig(sId === 1 ? 2 : 1),
            pickupLocation: peerSettings.pickup_location_name,
            pickupLocationId: peerSettings.pickup_location_id,
            pickupAddress: peerSettings.pickup_address,
            pickupPincode: peerSettings.pickup_pincode,
            companyId: peerSettings.shiprocket_company_id,
            channelId: peerSettings.shiprocket_channel_id,
            brandName: peerSettings.brand_name,
            apiOnlyPickupAllowed: peerSettings.api_only_pickup_allowed,
            settings_conflict: peerSettings.settings_conflict
          },
          forceRefresh: true
        });
        const pickupCheck = prereq.pickupCheck || { status: 'unverified', verified: false, reason: prereq.reason };
        if (!prereq.verified) {
          await pool.execute(
            "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
            [prereq.reason || 'SHIPROCKET_PREREQUISITES_NOT_VERIFIED', jobId, leaseToken]
          );
          await recordException({
            storeId: sId,
            shipmentId: shipment.id,
            orderId: ord.id,
            isCustomForge: isCf,
            orderNumber: ord.order_number,
            exceptionType: 'PICKUP_FAILED',
            severity: 'high',
            summary: prereq.error || `Dispatch prerequisite check blocked (${prereq.reason || pickupCheck.status}).`
          }).catch(() => {});
          return {
            processed: false,
            code: prereq.reason || 'PICKUP_LOCATION_INVALID',
            pickup_status: pickupCheck.status || 'unverified',
            phone_verified: Boolean(pickupCheck.phone_verified),
            api_eligible: Boolean(pickupCheck.api_eligible),
            error: prereq.error || null
          };
        }

        // Load items cleanly
        let orderItems = [];
        if (isCf) {
          const [cfItems] = await pool.execute(
            'SELECT product_name_snapshot, size_label_snapshot, variant_sku_snapshot, quantity, unit_price FROM custom_forge_order_items WHERE order_id = ?',
            [freshOrd.id]
          );
          orderItems = (cfItems || []).map((it) => ({
            name: `${it.product_name_snapshot} (${it.size_label_snapshot || 'Custom'})`.slice(0, 120),
            sku: String(it.variant_sku_snapshot || 'CF-ITEM').slice(0, 50),
            units: parseInt(it.quantity, 10) || 1,
            selling_price: toRupeesAndPaise(it.unit_price, sId, true).rupees
          }));
        } else {
          const [retItems] = await pool.execute(
            'SELECT product_name, sku, quantity, unit_price FROM order_items WHERE order_id = ?',
            [freshOrd.id]
          );
          orderItems = (retItems || []).map((it) => ({
            name: String(it.product_name || 'Item').slice(0, 120),
            sku: String(it.sku || 'ITEM').slice(0, 50),
            units: parseInt(it.quantity, 10) || 1,
            selling_price: toRupeesAndPaise(it.unit_price, sId, false).rupees
          }));
        }
        if (orderItems.length === 0) {
          orderItems = [{ name: `Order ${freshOrd.order_number}`, sku: shipment.channel_order_id, units: 1, selling_price: toRupeesAndPaise(freshOrd.subtotal, sId, isCf).rupees }];
        }

        const totalMoney = toRupeesAndPaise(freshOrd.total_price, sId, isCf);
        const parcelCount = Number(safeJsonParse(freshOrd.verified_dimensions_cm, {})?.parcel_count || 1);
        const subRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(freshOrd.subtotal, sId, isCf).rupees : Math.max(1, Math.round(toRupeesAndPaise(freshOrd.subtotal, sId, isCf).rupees / parcelCount));
        const shipRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(freshOrd.shipping_charge, sId, isCf).rupees : 0;
        const codRupees = (shipment.parcel_index === 1 && stepGate.isCod) ? toRupeesAndPaise(freshOrd.cod_fee || 0, sId, isCf).rupees : 0;
        const discRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(freshOrd.discount_total || 0, sId, isCf).rupees : 0;

        // Fresh quote using actual packed measurements; never create a remote order on quote failure.
        const ratePick = await getApprovedQuote(shipment, stepGate.addr, stepGate.isCod, totalMoney.rupees);
        if (!ratePick.ok) return holdForApproval(ratePick.code, ratePick.error || 'Fresh approved courier quote unavailable');

        const buyerParts = String(freshOrd.customer_name || stepGate.addr.name || 'Customer').trim().split(/\s+/);
        const shipParts = String(stepGate.addr.name || freshOrd.customer_name || 'Customer').trim().split(/\s+/);

        await assertSnapshotBeforeTransport(freshOrd, shipment, step);
        const srCreate = await shiprocketService.createAdhocOrder({
          order_number: shipment.channel_order_id,
          pickup_location: pickupCheck.pickupLocation || settings.pickup_location_name,
          pickup_location_id: settings.pickup_location_id || null,
          pickup_address: settings.pickup_address || null,
          pickup_pincode: settings.pickup_pincode || null,
          seller_company_id: settings.shiprocket_company_id || null,
          api_only_pickup_allowed: settings.api_only_pickup_allowed,
          channel_id: prereq.channelCheck?.channelId || settings.shiprocket_channel_id || null,
          brand_name: settings.brand_name || null,
          billing_customer_name: buyerParts[0] || 'Customer',
          billing_last_name: buyerParts.slice(1).join(' '),
          billing_address: stepGate.addr.address_line1,
          billing_address_2: stepGate.addr.address_line2,
          billing_city: stepGate.addr.city,
          billing_pincode: stepGate.addr.pincode,
          billing_state: stepGate.addr.state,
          billing_country: stepGate.addr.country,
          billing_email: freshOrd.customer_email || stepGate.addr.email || '',
          billing_phone: freshOrd.customer_phone || stepGate.addr.phone || '',
          shipping_is_billing: false,
          shipping_customer_name: shipParts[0] || 'Customer',
          shipping_last_name: shipParts.slice(1).join(' '),
          shipping_address: stepGate.addr.address_line1,
          shipping_address_2: stepGate.addr.address_line2,
          shipping_city: stepGate.addr.city,
          shipping_pincode: stepGate.addr.pincode,
          shipping_state: stepGate.addr.state,
          shipping_country: stepGate.addr.country,
          shipping_phone: stepGate.addr.phone || freshOrd.customer_phone || '',
          order_items: orderItems,
          payment_method: stepGate.isCod ? 'COD' : 'Prepaid',
          sub_total_rupees: subRupees,
          shipping_charges_rupees: shipRupees,
          cod_fee_rupees: codRupees,
          total_discount_rupees: discRupees,
          length_cm: Number(shipment.length_cm),
          breadth_cm: Number(shipment.breadth_cm),
          height_cm: Number(shipment.height_cm),
          weight_kg: Math.max(0.1, Number(shipment.weight_grams) / 1000)
        }, { storeId: sId, verificationEvidence: prereq, authoritativeSettings: settings });

        if (!srCreate.created) {
          await withResultFence(shipment,step,async(conn,updateJob)=>{
            if (srCreate.ambiguous) {
              await conn.execute("UPDATE fulfillment_shipments SET shipment_status = 'SYNC_UNCERTAIN', last_error=? WHERE id=? AND store_id=?",[srCreate.error||'Ambiguous timeout',shipment.id,sId]);
              await holdUncertain(conn,updateJob,step,srCreate.error||'Ambiguous create response');
            } else await updateJob("UPDATE fulfillment_jobs SET status='failed', lease_token=NULL, lease_expires_at=NULL,last_error=? WHERE id=? AND lease_token=?",[srCreate.error||'Create rejected',jobId,leaseToken]);
          });
          return {processed:false,...(srCreate.ambiguous?{uncertain:true}:{code:srCreate.reason||'CREATE_ORDER_REJECTED'}),step,error:srCreate.error};
        }
        const createdAwbClean = shiprocketService.sanitizeAwbCode(srCreate.awb_code || '') || null;
        const badCourier = Boolean(createdAwbClean && Number(srCreate.raw?.courier_company_id || srCreate.raw?.courier_id || 0)!==approvedCourier);
        const mismatchReason='UNVERIFIED_AUTO_ASSIGNED_COURIER: provider auto-assigned AWB without verifiable approved courier identity; do not dispatch.';
        let quarantined = false;
        await withResultFence(shipment,step,async(conn,updateJob,parent)=>{
          const changedOrder=JSON.stringify(parent)!==JSON.stringify(freshOrd);
          quarantined=badCourier||changedOrder;
          const shipStatus=quarantined?'SYNC_UNCERTAIN':(createdAwbClean?'AWB_ASSIGNED':'NEW');
          const resolvedCompanyId=srCreate.seller_company_id||pickupCheck.sellerCompanyId||settings.shiprocket_company_id||null;
          const resolvedChannelId=srCreate.channel_id||prereq.channelCheck?.channelId||settings.shiprocket_channel_id||null;
          const [r]=await conn.execute(`UPDATE fulfillment_shipments SET shiprocket_order_id=?, shiprocket_shipment_id=?, awb_code=COALESCE(?,awb_code), courier_name=COALESCE(?,courier_name), shipment_status=?, shiprocket_company_id=?, shiprocket_channel_id=?, brand_name=? WHERE id=? AND store_id=?`,[srCreate.shiprocket_order_id,srCreate.shiprocket_shipment_id,createdAwbClean,srCreate.courier_name||null,shipStatus,resolvedCompanyId,resolvedChannelId,srCreate.brand_name||settings.brand_name||null,shipment.id,sId]);
          if(Number(r?.affectedRows||0)!==1)throw new Error('Shipment result write failed');
          if(quarantined){
            await holdUncertain(conn,updateJob,badCourier?'assign_awb':'create_order',badCourier?mismatchReason:'UNVERIFIED_AUTO_ASSIGNED_COURIER: order changed during remote create; manual reconciliation required.');
            return;
          }
          if(shipment.parcel_index===1){
            const cols=await tableHasColumns(table,['shiprocket_order_id','shiprocket_shipment_id','awb_code','courier_name','shiprocket_status'],conn);
            if(cols.shiprocket_order_id){
              const [p]=await conn.execute(`UPDATE ${table} SET shiprocket_order_id=?,shiprocket_shipment_id=?,awb_code=COALESCE(?,awb_code),courier_name=COALESCE(?,courier_name)${cols.shiprocket_status?',shiprocket_status=?':''} WHERE id=? AND store_id=?`,[srCreate.shiprocket_order_id,srCreate.shiprocket_shipment_id,createdAwbClean,srCreate.courier_name||null,...(cols.shiprocket_status?[shipStatus]:[]),freshOrd.id,sId]);
              if(Number(p?.affectedRows||0)!==1)throw new Error('Parent result write failed');
            }
          }
          await updateJob("UPDATE fulfillment_jobs SET current_step=? WHERE id=? AND lease_token=?",[createdAwbClean?'generate_label':'assign_awb',jobId,leaseToken]);
        });
        if(quarantined)return {processed:false,uncertain:true,step:'assign_awb',code:'UNVERIFIED_AUTO_ASSIGNED_COURIER'};
      } else if (step === 'assign_awb') {
        if (shipment.awb_code) {
          if(job.current_step===step)await withResultFence(shipment,step,async(conn,updateJob)=>updateJob("UPDATE fulfillment_jobs SET current_step='generate_label' WHERE id=? AND lease_token=?",[jobId,leaseToken]));
          else if(job.current_step!=='generate_label')return {processed:false,lost_lease:true};
          continue;
        }
        if (Number(shipment.courier_id) !== approvedCourier) return holdForApproval('COURIER_APPROVAL_MISMATCH', 'Approved courier must match the persisted courier for the remote order.');
        const awbQuote = await getApprovedQuote(shipment, stepGate.addr, stepGate.isCod, toRupeesAndPaise(freshOrd.total_price, sId, isCf).rupees);
        if (!awbQuote.ok) return holdForApproval(awbQuote.code, awbQuote.error || 'Fresh approved courier quote unavailable');
        await assertSnapshotBeforeTransport(freshOrd,shipment,step);
        const awbRes=await shiprocketService.assignAwb({shipmentId:shipment.shiprocket_shipment_id,courierId:awbQuote.courier_id,storeId:sId});
        if(!awbRes.assigned){
          await withResultFence(shipment,step,async(conn,updateJob)=>{
            if(awbRes.ambiguous) await holdUncertain(conn,updateJob,step,awbRes.error||'Ambiguous assignAwb response');
            else await updateJob("UPDATE fulfillment_jobs SET status='failed', lease_token=NULL,lease_expires_at=NULL,last_error=? WHERE id=? AND lease_token=?",[awbRes.error||'AWB rejected',jobId,leaseToken]);
          });
          return {processed:false,uncertain:!!awbRes.ambiguous,step,error:awbRes.error};
        }
        const d=awbRes.data?.response?.data||{};
        const awbCode=shiprocketService.sanitizeAwbCode(d.awb_code||awbRes.data?.awb_code||'');
        const responseCourierId=d.courier_company_id??d.courier_id??awbRes.data?.courier_company_id??awbRes.data?.courier_id;
        const badCourier=Boolean(!awbCode||(responseCourierId!=null&&Number(responseCourierId)!==approvedCourier));
        let quarantined=false;
        await withResultFence(shipment,step,async(conn,updateJob,parent)=>{
          quarantined=badCourier||JSON.stringify(parent)!==JSON.stringify(freshOrd);
          const cName=d.courier_name||awbRes.data?.courier_name||shipment.courier_name||null;
          const [r]=await conn.execute("UPDATE fulfillment_shipments SET awb_code=COALESCE(?,awb_code),courier_name=COALESCE(?,courier_name),shipment_status=? WHERE id=? AND store_id=?",[awbCode||null,cName,quarantined?'SYNC_UNCERTAIN':'AWB_ASSIGNED',shipment.id,sId]);
          if(Number(r?.affectedRows||0)!==1)throw new Error('AWB result write failed');
          if(quarantined){await holdUncertain(conn,updateJob,step,'UNVERIFIED_AUTO_ASSIGNED_COURIER: AWB or order identity mismatch; manual reconciliation required.');return;}
          if(shipment.parcel_index===1){
            const cols=await tableHasColumns(table,['awb_code','courier_name','courier','tracking_no','shiprocket_status'],conn);
            const sets=[],vals=[];
            if(cols.awb_code){sets.push('awb_code=COALESCE(?,awb_code)');vals.push(awbCode);}
            if(cols.tracking_no){sets.push('tracking_no=COALESCE(?,tracking_no)');vals.push(awbCode);}
            if(cols.courier_name){sets.push('courier_name=COALESCE(?,courier_name)');vals.push(cName);}
            if(cols.courier){sets.push('courier=COALESCE(?,courier)');vals.push(cName);}
            if(cols.shiprocket_status)sets.push("shiprocket_status='AWB_ASSIGNED'");
            if(sets.length){
              const [p]=await conn.execute(`UPDATE ${table} SET ${sets.join(',')} WHERE id=? AND store_id=?`,[...vals,freshOrd.id,sId]);
              if(Number(p?.affectedRows||0)!==1)throw new Error('Parent AWB write failed');
            }
          }
          await updateJob("UPDATE fulfillment_jobs SET current_step='generate_label' WHERE id=? AND lease_token=?",[jobId,leaseToken]);
        });
        if(quarantined)return {processed:false,uncertain:true,step,code:'UNVERIFIED_AUTO_ASSIGNED_COURIER'};
      } else if (step === 'generate_label') {
        let lbl=null;
        if (!shipment.label_url && shipment.shiprocket_shipment_id) {
          await assertSnapshotBeforeTransport(freshOrd,shipment,step);
          lbl=await shiprocketService.generateLabel({shipmentIds:[shipment.shiprocket_shipment_id],storeId:sId});
          if(!lbl.generated||!lbl.label_url)throw new Error('Provider label not confirmed');
        }
        await withResultFence(shipment,step,async(conn,updateJob,parent)=>{
          if(JSON.stringify(parent)!==JSON.stringify(freshOrd))throw new Error('Parent changed during label generation');
          if(lbl)await conn.execute('UPDATE fulfillment_shipments SET label_url=? WHERE id=? AND store_id=?',[lbl.label_url,shipment.id,sId]);
          await updateJob("UPDATE fulfillment_jobs SET current_step='request_pickup' WHERE id=? AND lease_token=?",[jobId,leaseToken]);
        });
      } else if (step === 'request_pickup') {
        let pk=null,slot=null, quarantined=false;
        if (shipment.pickup_status !== 'scheduled' || !shipment.pickup_scheduled_date) {
          await assertSnapshotBeforeTransport(freshOrd,shipment,step);
          slot=shiprocketService.computeEligiblePickupDate({cutoffIst:settings.pickup_cutoff_ist});
          pk=await shiprocketService.requestPickup({shipmentId:shipment.shiprocket_shipment_id,pickupDate:slot.pickupDate,storeId:sId});
        }
        await withResultFence(shipment,step,async(conn,updateJob,parent)=>{
          if(pk&&!pk.scheduled){
            if(pk.ambiguous)await holdUncertain(conn,updateJob,step,pk.error||'Ambiguous pickup');
            else await updateJob("UPDATE fulfillment_jobs SET status='failed',lease_token=NULL,lease_expires_at=NULL,last_error=? WHERE id=? AND lease_token=?",[pk.error||'Pickup rejected',jobId,leaseToken]);
            return;
          }
          if(pk){
            await conn.execute("UPDATE fulfillment_shipments SET pickup_status='scheduled',pickup_scheduled_date=?,pickup_token_number=?,shipment_status='PICKUP_SCHEDULED' WHERE id=? AND store_id=?",[pk.pickup_scheduled_date||slot.pickupDate,pk.pickup_token_number||null,shipment.id,sId]);
          }
          if(JSON.stringify(parent)!==JSON.stringify(freshOrd)){
            quarantined=true;await holdUncertain(conn,updateJob,step,'UNVERIFIED_AUTO_ASSIGNED_COURIER: order changed during pickup; manual investigation required.');return;
          }
          await updateJob("UPDATE fulfillment_jobs SET current_step='generate_manifest' WHERE id=? AND lease_token=?",[jobId,leaseToken]);
        });
        if(quarantined||(pk&&!pk.scheduled))return {processed:false,uncertain:quarantined||!!pk?.ambiguous,step,error:pk?.error};
      } else if(step==='generate_manifest'){
        let mf=null;
        if (!shipment.manifest_url && shipment.shiprocket_shipment_id) {
          await assertSnapshotBeforeTransport(freshOrd,shipment,step);
          mf=await shiprocketService.generateManifest({shipmentIds:[shipment.shiprocket_shipment_id],storeId:sId});
          if(!mf.generated||!mf.manifest_url)throw new Error('Provider manifest not confirmed');
        }
        await withResultFence(shipment,step,async(conn,updateJob,parent)=>{
          if(JSON.stringify(parent)!==JSON.stringify(freshOrd))throw new Error('Parent changed during manifest generation');
          if(mf) await conn.execute("UPDATE fulfillment_shipments SET manifest_url=?,shipment_status='MANIFEST_GENERATED' WHERE id=? AND store_id=?",[mf.manifest_url,shipment.id,sId]);
          await updateJob("UPDATE fulfillment_jobs SET current_step='completed',status='completed',lease_token=NULL,lease_expires_at=NULL WHERE id=? AND lease_token=?",[jobId,leaseToken]);
        });
      }
    }

    const [finalShipRows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? LIMIT 1', [shipment.id]);
    return { processed: true, completed: true, shipment: finalShipRows?.[0] || shipment };
  } catch (err) {
    await pool.execute(
      `UPDATE fulfillment_jobs
       SET status = CASE WHEN current_step IN ('create_order','assign_awb','request_pickup') THEN 'uncertain' ELSE 'retry_wait' END,
           uncertain_step = CASE WHEN current_step IN ('create_order','assign_awb','request_pickup') THEN current_step ELSE NULL END,
           lease_token = NULL, lease_expires_at = NULL, last_error = ?
       WHERE id = ? AND lease_token = ?`,
      [String(err.message || 'Fulfillment execution error').slice(0, 500), jobId, leaseToken]
    ).catch(() => {});
    throw err;
  }
};

/**
 * Persistent Restart-Safe Shiprocket Webhook Deduplication + Routing
 */
const recordPersistentWebhookEvent = async ({ storeId, channelId = null, companyId = null, payload }) => {
  const sId = parseInt(storeId, 10) || 0;
  const srOrderId = String(payload?.order_id || payload?.sr_order_id || '').trim();
  const srShipmentId = String(payload?.shipment_id || payload?.sr_shipment_id || '').trim();
  const channelOrderId = String(payload?.channel_order_id || payload?.order_number || '').trim();
  const rawAwb = String(payload?.awb || payload?.awb_code || '').trim();
  const awbCode = shiprocketService.sanitizeAwbCode(rawAwb);
  const currentStatus = String(payload?.current_status || payload?.shipment_status || '').trim().toUpperCase();
  const eventTs = String(payload?.current_timestamp || payload?.timestamp || payload?.etd || '').trim();
  const resolvedChan = channelId || (payload?.channel_id ? parseInt(payload.channel_id, 10) : null) || null;
  const resolvedComp = companyId || (payload?.company_id ? parseInt(payload.company_id, 10) : null) || null;
  const claimToken = crypto.randomBytes(16).toString('hex');
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${sId}|${resolvedComp || ''}|${resolvedChan || ''}|${srOrderId}|${srShipmentId}|${channelOrderId}|${awbCode || rawAwb}|${currentStatus}|${eventTs}`)
    .digest('hex');

  if (!(await checkTableExists('shiprocket_webhook_events'))) {
    if (process.env.NODE_ENV === 'production') {
      const err = new Error('Persistent logistics webhook storage (shiprocket_webhook_events) is required in production.');
      err.statusCode = 503;
      throw err;
    }
    return { persistent: false, duplicate: false, fingerprint, claimToken };
  }

  const whCols = await tableHasColumns('shiprocket_webhook_events', [
    'channel_id',
    'shiprocket_company_id',
    'claim_token',
    'lease_expires_at'
  ]);
  if (!whCols.claim_token || !whCols.lease_expires_at) {
    const err = new Error('Migration 028 columns claim_token and lease_expires_at are required on shiprocket_webhook_events.');
    err.statusCode = 503;
    err.code = 'MIGRATION_028_REQUIRED';
    throw err;
  }

  const insertCols = [
    'store_id', 'event_fingerprint', 'shiprocket_order_id', 'channel_order_id',
    'awb_code', 'current_status', 'event_timestamp', 'payload_json',
    'processing_outcome', 'claim_token', 'lease_expires_at'
  ];
  const insertExprs = ['?', '?', '?', '?', '?', '?', '?', '?', '\'processing\'', '?', 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL 60 SECOND)'];
  const insertParams = [
    sId || 2, fingerprint, srOrderId || null, channelOrderId || null,
    awbCode || null, currentStatus || null, eventTs || null, JSON.stringify(payload || {}),
    claimToken
  ];
  if (whCols.channel_id) {
    insertCols.push('channel_id');
    insertExprs.push('?');
    insertParams.push(resolvedChan);
  }
  if (whCols.shiprocket_company_id) {
    insertCols.push('shiprocket_company_id');
    insertExprs.push('?');
    insertParams.push(resolvedComp);
  }

  const [ins] = await pool.execute(
    `INSERT IGNORE INTO shiprocket_webhook_events (${insertCols.join(', ')}) VALUES (${insertExprs.join(', ')})`,
    insertParams
  );

  if (ins && typeof ins.affectedRows === 'number' && ins.affectedRows === 0) {
    const [existingRows] = await pool.execute(
      'SELECT id, processing_outcome, received_at, lease_expires_at FROM shiprocket_webhook_events WHERE store_id = ? AND event_fingerprint = ? LIMIT 1',
      [sId || 2, fingerprint]
    );
    const existing = existingRows?.[0];
    if (!existing) {
      const err = new Error('Persistent webhook claim failed: existing journal row missing after INSERT IGNORE.');
      err.statusCode = 503;
      err.code = 'WEBHOOK_JOURNAL_MISSING_AFTER_IGNORE';
      throw err;
    }
    const outcome = String(existing.processing_outcome || '').toLowerCase();
    if (outcome === 'failed' || outcome === 'processing') {
      const [reclaim] = await pool.execute(
        `UPDATE shiprocket_webhook_events
         SET processing_outcome = 'processing',
             processed_at = NULL,
             received_at = UTC_TIMESTAMP(),
             claim_token = ?,
             lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 60 SECOND)
         WHERE id = ?
           AND (processing_outcome = 'failed'
                OR (processing_outcome = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= UTC_TIMESTAMP()))`,
        [claimToken, existing.id]
      );
      if (Number(reclaim?.affectedRows || 0) > 0) {
        return { persistent: true, duplicate: false, recovered: true, eventId: existing.id, claimToken, fingerprint };
      }
      // Re-check latest outcome: active in-progress processing MUST NOT be acknowledged as 200 duplicate!
      const [reRows] = await pool.execute(
        'SELECT processing_outcome FROM shiprocket_webhook_events WHERE id = ? LIMIT 1',
        [existing.id]
      );
      const latestOutcome = String(reRows?.[0]?.processing_outcome || outcome || '').toLowerCase();
      if (!latestOutcome || latestOutcome === 'processing' || latestOutcome === 'failed') {
        const err = new Error('Identical webhook event is currently processing under an active worker lease.');
        err.statusCode = 409;
        err.code = 'WEBHOOK_EVENT_IN_PROGRESS';
        err.outcome = 'in_progress';
        throw err;
      }
      if (latestOutcome === 'quarantined_unknown_ownership') {
        const err = new Error('Previously quarantined webhook event has unresolved ownership and cannot be acknowledged.');
        err.statusCode = 422;
        err.code = 'UNKNOWN_WEBHOOK_OWNERSHIP';
        err.quarantined = true;
        err.outcome = latestOutcome;
        throw err;
      }
      if (latestOutcome === 'conflicting_identifiers' || latestOutcome === 'dummy_awb_rejected') {
        const err = new Error(`Previously recorded webhook event outcome '${latestOutcome}' cannot be accepted as valid.`);
        err.statusCode = 409;
        err.code = 'WEBHOOK_PREVIOUSLY_REJECTED';
        err.outcome = latestOutcome;
        throw err;
      }
      return { persistent: true, duplicate: true, outcome: latestOutcome, fingerprint };
    }
    if (outcome === 'quarantined_unknown_ownership') {
      const err = new Error('Previously quarantined webhook event has unresolved ownership and cannot be acknowledged.');
      err.statusCode = 422;
      err.code = 'UNKNOWN_WEBHOOK_OWNERSHIP';
      err.quarantined = true;
      err.outcome = outcome;
      throw err;
    }
    if (outcome === 'conflicting_identifiers' || outcome === 'dummy_awb_rejected') {
      const err = new Error(`Previously recorded webhook event outcome '${outcome}' cannot be accepted as valid.`);
      err.statusCode = 409;
      err.code = 'WEBHOOK_PREVIOUSLY_REJECTED';
      err.outcome = outcome;
      throw err;
    }
    return { persistent: true, duplicate: true, outcome, fingerprint };
  }
  if (!ins || typeof ins.affectedRows !== 'number') {
    const err = new Error('Persistent logistics webhook claim returned invalid DB response.');
    err.statusCode = 503;
    throw err;
  }

  return { persistent: true, duplicate: false, eventId: ins.insertId, claimToken, fingerprint };
};

const finalizePersistentWebhookEvent = async ({ eventId, claimToken = null, outcome, txConn = null }) => {
  if (!eventId) return { finalized: false };
  const db = txConn || pool;
  const whCols = await tableHasColumns('shiprocket_webhook_events', ['claim_token', 'lease_expires_at']);
  if (!whCols.claim_token || !whCols.lease_expires_at) {
    const err = new Error('Migration 028 columns claim_token and lease_expires_at are required on shiprocket_webhook_events.');
    err.statusCode = 503;
    err.code = 'MIGRATION_028_REQUIRED';
    throw err;
  }
  if (!claimToken) {
    const err = new Error('Webhook finalization requires a valid claimToken.');
    err.statusCode = 409;
    err.code = 'WEBHOOK_CLAIM_TOKEN_REQUIRED';
    throw err;
  }
  const [res] = await db.execute(
    `UPDATE shiprocket_webhook_events
     SET processing_outcome = ?, processed_at = UTC_TIMESTAMP(), claim_token = NULL, lease_expires_at = NULL
     WHERE id = ? AND claim_token = ?`,
    [String(outcome || 'processed').slice(0, 60), eventId, claimToken]
  );
  const finalized = Number(res?.affectedRows || 0) > 0;
  if (!finalized) {
    const err = new Error('Webhook event claim lease lost or missing during finalization.');
    err.statusCode = 409;
    err.code = 'WEBHOOK_FINALIZE_LEASE_LOST';
    throw err;
  }
  return { finalized: true };
};

const SHIPMENT_STAGE_RANK = Object.freeze({
  NEW: 1,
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
  CANCELLED: 7
});

/**
 * Syncs live Shiprocket webhook status onto single-parcel fulfillment_shipments row
 * inside a transactional row lock (`FOR UPDATE`) and monotonic SQL CAS guard.
 */
const syncWebhookStatusToShipments = async ({
  storeId,
  payload,
  isStaleDowngrade = false,
  targetShipmentId = null,
  txConn = null
}) => {
  const sId = normalizeStoreId(storeId);
  if (!(await checkTableExists('fulfillment_shipments'))) return { synced: false };

  const rawAwb = String(payload?.awb || payload?.awb_code || '').trim();
  if (rawAwb && shiprocketService.isDummyOrInvalidAwb(rawAwb)) {
    return { synced: false, dummy_awb_rejected: true };
  }

  const srOrderId = String(payload?.order_id || payload?.sr_order_id || '').trim();
  const srShipmentId = String(payload?.shipment_id || payload?.sr_shipment_id || '').trim();
  const channelOrderId = String(payload?.channel_order_id || payload?.order_number || '').trim();
  const awbCode = shiprocketService.sanitizeAwbCode(rawAwb);
  const courierName = String(payload?.courier_name || '').trim();
  const chanCheck = shiprocketService.parseStrictPositiveInt(payload?.channel_id);
  const compCheck = shiprocketService.parseStrictPositiveInt(payload?.company_id);
  if ((chanCheck.provided && !chanCheck.valid) || (compCheck.provided && !compCheck.valid)) {
    return { synced: false, conflicting_identifiers: true, reason: 'Malformed channel_id or company_id during shipment sync.' };
  }
  const rawChan = chanCheck.value;
  const rawComp = compCheck.value;
  const rawStatus = String(payload?.current_status || payload?.shipment_status || '').trim().toUpperCase();
  const norm = shiprocketService.normalizeShiprocketTrackingStatus(rawStatus);

  const shipMetaCols = await tableHasColumns('fulfillment_shipments', ['shiprocket_channel_id', 'shiprocket_company_id']);

  const runWithinLock = async (dbConn, inRealTx) => {
    const lockSuffix = inRealTx ? ' FOR UPDATE' : '';
    let list = [];
    if (targetShipmentId) {
      const [rows] = await dbConn.execute(
        `SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1${lockSuffix}`,
        [targetShipmentId, sId]
      );
      list = Array.isArray(rows) ? rows : [];
      if (list.length === 0) return { synced: false, target_vanished: true };
    } else {
      const [rows] = await dbConn.execute(
        `SELECT * FROM fulfillment_shipments
         WHERE store_id = ?
           AND (channel_order_id = ? OR awb_code = ? OR shiprocket_order_id = ? OR shiprocket_shipment_id = ?)
         LIMIT 5${lockSuffix}`,
        [
          sId,
          channelOrderId || '__NONE__',
          awbCode || '__NONE__',
          srOrderId || '__NONE__',
          srShipmentId || '__NONE__'
        ]
      );
      list = Array.isArray(rows) ? rows : [];
      if (list.length === 0) return { synced: false };
    }
    if (list.length > 1) {
      return { synced: false, ambiguous_parcel: true, conflicting_identifiers: true };
    }
    const ship = list[0];

    if (channelOrderId && ship.channel_order_id && String(ship.channel_order_id).trim() !== channelOrderId) {
      if (!(!/-P\d+$/i.test(channelOrderId) && ship.parcel_index === 1 && String(ship.order_number || '').trim() === channelOrderId)) {
        return { synced: false, conflicting_identifiers: true, reason: `Webhook channel_order_id ${channelOrderId} does not match parcel ${ship.channel_order_id}.` };
      }
    }
    if (srOrderId && ship.shiprocket_order_id && String(ship.shiprocket_order_id).trim() !== srOrderId) {
      return { synced: false, conflicting_identifiers: true };
    }
    if (srShipmentId && ship.shiprocket_shipment_id && String(ship.shiprocket_shipment_id).trim() !== srShipmentId) {
      return { synced: false, conflicting_identifiers: true };
    }
    if (awbCode && ship.awb_code && String(ship.awb_code).trim() !== awbCode) {
      return { synced: false, conflicting_identifiers: true };
    }
    if (shipMetaCols.shiprocket_channel_id && rawChan && ship.shiprocket_channel_id && Number(ship.shiprocket_channel_id) !== Number(rawChan)) {
      return { synced: false, conflicting_identifiers: true };
    }
    if (shipMetaCols.shiprocket_company_id && rawComp && ship.shiprocket_company_id && Number(ship.shiprocket_company_id) !== Number(rawComp)) {
      return { synced: false, conflicting_identifiers: true };
    }

    const incomingStatus = norm.shippingState ? norm.shippingState.toUpperCase() : null;
    const existingStatusUpper = String(ship.shipment_status || '').toUpperCase();
    const existingRank = SHIPMENT_STAGE_RANK[existingStatusUpper] || 0;
    const incomingRank = incomingStatus ? (SHIPMENT_STAGE_RANK[incomingStatus] || 0) : 0;
    const terminalLock = ['DELIVERED', 'CANCELLED', 'RTO_DELIVERED'].includes(existingStatusUpper);
    const blockDowngrade = Boolean(isStaleDowngrade)
      || (terminalLock && incomingStatus && incomingStatus !== existingStatusUpper && incomingRank <= existingRank)
      || (existingRank > 0 && incomingRank > 0 && incomingRank < existingRank);

    if (blockDowngrade) {
      return { synced: false, stale_downgrade_blocked: true, shipment: ship, norm };
    }

    const isIncomingTerminal = ['DELIVERED', 'CANCELLED', 'RTO_DELIVERED'].includes(incomingStatus || '');
    const rankGuardSql = incomingRank > 0
      ? ` AND ${SHIPMENT_MONOTONIC_CASE_SQL} <= ?`
      : '';
    const updParams = [srOrderId, srShipmentId, awbCode, courierName, incomingStatus, ship.id];
    if (incomingRank > 0) updParams.push(incomingRank);

    const [updRes] = await dbConn.execute(
      `UPDATE fulfillment_shipments
       SET shiprocket_order_id = COALESCE(NULLIF(shiprocket_order_id, ''), NULLIF(?, '')),
           shiprocket_shipment_id = COALESCE(NULLIF(shiprocket_shipment_id, ''), NULLIF(?, '')),
           awb_code = COALESCE(NULLIF(awb_code, ''), NULLIF(?, '')),
           courier_name = COALESCE(NULLIF(?, ''), courier_name),
           shipment_status = COALESCE(?, shipment_status)
       WHERE id = ?${!isIncomingTerminal ? " AND UPPER(COALESCE(shipment_status, '')) NOT IN ('DELIVERED', 'CANCELLED', 'RTO_DELIVERED')" : ''}${rankGuardSql}`,
      updParams
    );
    if (!updRes || Number(updRes.affectedRows || 0) === 0) {
      return { synced: false, stale_downgrade_blocked: true, shipment: ship, norm };
    }

    if (norm.shippingState === 'delivery_failed' || norm.shippingState === 'rto_initiated') {
      await recordException({
        storeId: sId,
        shipmentId: ship.id,
        orderId: ship.order_id,
        isCustomForge: Boolean(ship.is_custom_forge),
        orderNumber: ship.order_number,
        awbCode: awbCode || ship.awb_code || null,
        exceptionType: norm.shippingState === 'rto_initiated' ? 'RTO' : 'NDR',
        severity: 'high',
        summary: `Courier reported '${rawStatus || norm.shippingState}' for ${ship.channel_order_id}`,
        txConn: inRealTx ? dbConn : null
      });
    }

    return {
      synced: true,
      shipment: { ...ship, shipment_status: incomingStatus || ship.shipment_status },
      updatedShipmentStatus: incomingStatus || existingStatusUpper,
      norm
    };
  };

  if (txConn) {
    return runWithinLock(txConn, true);
  }

  let connection = null;
  try {
    connection = await pool.getConnection();
  } catch (connErr) {
    const connRootCode = connErr?.code || connErr?.errors?.[0]?.code || '';
    if (process.env.NODE_ENV === 'production' || !['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(connRootCode)) {
      throw connErr;
    }
    return runWithinLock(pool, false);
  }

  try {
    await connection.beginTransaction();
    const out = await runWithinLock(connection, true);
    if (out.synced) {
      await connection.commit();
    } else {
      await connection.rollback();
    }
    return out;
  } catch (txErr) {
    await connection.rollback().catch(() => {});
    throw txErr;
  } finally {
    if (connection) connection.release();
  }
};

/**
 * Customer Storefront Unified Order Tracking (Store 1 & Store 2, Multi-parcel + historical Velocity read compat)
 */
const getUnifiedOrderTracking = async ({ storeId, order, isCustomForge = false }) => {
  const sId = normalizeStoreId(storeId);
  let shipments = [];
  if (await checkTableExists('fulfillment_shipments')) {
    const [sRows] = await pool.execute(
      `SELECT id, parcel_index, channel_order_id, carrier_provider, shiprocket_order_id,
              shiprocket_shipment_id, velocity_shipment_id, awb_code, courier_name,
              shipment_status, pickup_status, pickup_scheduled_date, label_url, invoice_url
       FROM fulfillment_shipments
       WHERE store_id = ? AND is_custom_forge = ? AND order_id = ?
       ORDER BY parcel_index ASC`,
      [sId, isCustomForge ? 1 : 0, order.id]
    ).catch(() => [[]]);
    shipments = sRows || [];
  }

  const primaryShip = shipments[0] || null;
  const awb = primaryShip?.awb_code || order.awb_code || order.tracking_no || order.tracking_number || null;
  const courierName = primaryShip?.courier_name || order.courier_name || order.courier || null;
  const isHistoricalVelocity = !order.shiprocket_order_id && !primaryShip?.shiprocket_order_id && (
    String(primaryShip?.carrier_provider || '').toLowerCase() === 'velocity' ||
    String(order.carrier_provider || '').toLowerCase() === 'velocity' ||
    Boolean(primaryShip?.velocity_shipment_id) ||
    /\bvelocity\b/i.test(String(courierName || '')) ||
    /^VEL[A-Z0-9_-]{3,}$/i.test(String(awb || '').trim())
  );
  const provider = isHistoricalVelocity
    ? 'velocity'
    : (primaryShip?.carrier_provider || order.carrier_provider || 'shiprocket');

  let liveActivities = [];
  let currentStatusText = primaryShip?.shipment_status || order.shiprocket_status || order.fulfillment_status || order.production_status || 'pending';
  let etd = null;
  let trackUrl = (awb && provider === 'shiprocket') ? `https://shiprocket.co/tracking/${encodeURIComponent(awb)}` : null;

  const srCfg = shiprocketService.getShiprocketConfig(sId);
  if (provider === 'shiprocket' && awb && srCfg.enabled && srCfg.configured) {
    const srTrack = await shiprocketService.trackByAwb(awb, sId).catch(() => null);
    if (srTrack?.tracked && srTrack.data?.tracking_data) {
      const td = srTrack.data.tracking_data;
      const st = td.shipment_track?.[0] || {};
      currentStatusText = st.current_status || td.shipment_status || currentStatusText;
      etd = td.etd || st.edd || null;
      trackUrl = td.track_url || trackUrl;
      liveActivities = Array.isArray(td.shipment_track_activities)
        ? td.shipment_track_activities.map((a) => ({
            date: a.date || null,
            activity: a.activity || a['sr-status-label'] || a.status || '',
            location: a.location || ''
          }))
        : [];
    }
  }

  return {
    order_id: order.id,
    store_id: sId,
    order_number: order.order_number,
    is_custom_forge: Boolean(isCustomForge),
    carrier_provider: provider,
    ready_to_ship_approved: Boolean(Number(order.ready_to_ship_approved) === 1),
    courier: courierName,
    tracking_no: awb,
    awb_code: awb,
    track_url: trackUrl,
    current_status: currentStatusText,
    etd,
    pickup_scheduled_date: primaryShip?.pickup_scheduled_date || null,
    activities: liveActivities,
    parcels: shipments.map((s) => ({
      parcel_index: s.parcel_index,
      channel_order_id: s.channel_order_id,
      carrier_provider: s.carrier_provider,
      awb_code: s.awb_code,
      courier_name: s.courier_name,
      shipment_status: s.shipment_status,
      pickup_status: s.pickup_status,
      pickup_scheduled_date: s.pickup_scheduled_date,
      track_url: (s.awb_code && String(s.carrier_provider || 'shiprocket').toLowerCase() === 'shiprocket')
        ? `https://shiprocket.co/tracking/${encodeURIComponent(s.awb_code)}`
        : null
    }))
  };
};

/**
 * Admin Logistics Overview, Queue, Batches, NDR & Returns & Financial Reconciliation
 */
const getLogisticsOverview = async (storeId) => {
  const sId = normalizeStoreId(storeId);
  const settings = await getStoreLogisticsSettings(sId);
  const profiles = await getPackagingProfiles(sId);

  const [hasShipments, hasJobs, hasExceptions, hasBatches, hasLedger] = await Promise.all([
    checkTableExists('fulfillment_shipments'),
    checkTableExists('fulfillment_jobs'),
    checkTableExists('fulfillment_exceptions'),
    checkTableExists('fulfillment_pickup_batches'),
    checkTableExists('shipping_financial_ledger')
  ]);

  let pendingRtsOrders = [];
  const [retRows] = await pool.execute(
    `SELECT id, order_number, customer_name, customer_phone, payment_method, payment_status,
            fulfillment_status, subtotal, shipping_charge, total_price, shipping_address, created_at,
            ${await checkTableExists('fulfillment_approvals') ? 'COALESCE(ready_to_ship_approved, 0) AS ready_to_ship_approved' : '0 AS ready_to_ship_approved'}
     FROM orders
     WHERE store_id = ?
       AND payment_status != 'failed'
       AND payment_status != 'refunded'
       AND LOWER(COALESCE(fulfillment_status, '')) IN ('new', 'confirmed', 'pending', 'processing', 'ready_to_ship', '')
     ORDER BY created_at DESC LIMIT 40`,
    [sId]
  ).catch(() => [[]]);
  pendingRtsOrders = (retRows || []).map((r) => ({ ...r, is_custom_forge: false }));

  if (sId === 2) {
    const [cfRows] = await pool.execute(
      `SELECT id, order_number, customer_name, customer_phone, payment_method, payment_status,
              production_status AS fulfillment_status, subtotal, shipping_charge, total_price, shipping_address, created_at
       FROM custom_forge_orders
       WHERE store_id = 2
         AND payment_status != 'failed'
         AND payment_status != 'refunded'
         AND production_status NOT IN ('shipped', 'delivered', 'cancelled')
       ORDER BY created_at DESC LIMIT 40`
    ).catch(() => [[]]);
    pendingRtsOrders = [...pendingRtsOrders, ...(cfRows || []).map((r) => ({ ...r, is_custom_forge: true }))];
  }

  const shipments = hasShipments
    ? (await pool.execute('SELECT * FROM fulfillment_shipments WHERE store_id = ? ORDER BY updated_at DESC LIMIT 60', [sId]).catch(() => [[]]))[0]
    : [];
  const jobs = hasJobs
    ? (await pool.execute('SELECT * FROM fulfillment_jobs WHERE store_id = ? ORDER BY updated_at DESC LIMIT 60', [sId]).catch(() => [[]]))[0]
    : [];
  const exceptions = hasExceptions
    ? (await pool.execute("SELECT * FROM fulfillment_exceptions WHERE store_id = ? ORDER BY status = 'open' DESC, updated_at DESC LIMIT 40", [sId]).catch(() => [[]]))[0]
    : [];
  const batches = hasBatches
    ? (await pool.execute('SELECT * FROM fulfillment_pickup_batches WHERE store_id = ? ORDER BY id DESC LIMIT 20', [sId]).catch(() => [[]]))[0]
    : [];
  const ledger = hasLedger
    ? (await pool.execute('SELECT * FROM shipping_financial_ledger WHERE store_id = ? ORDER BY id DESC LIMIT 50', [sId]).catch(() => [[]]))[0]
    : [];

  let wallet = { ok: false, balance_rupees: null, configured: shiprocketService.getShiprocketConfig(sId).configured };
  if (shiprocketService.getShiprocketConfig(sId).configured && (sId === 2 || shiprocketService.getShiprocketConfig(sId).enabled)) {
    wallet = await shiprocketService.getWalletBalance({ storeId: sId }).catch(() => wallet);
  }

  return {
    store_id: sId,
    store_name: sId === 1 ? 'CHIPAKK' : 'THE MARSHANS',
    settings,
    packaging_profiles: profiles,
    pending_queue: pendingRtsOrders,
    shipments,
    jobs,
    exceptions,
    pickup_batches: batches,
    financial_ledger: ledger,
    wallet
  };
};

let fulfillmentWorkerTimer = null;
let fulfillmentWorkerBusy = false;

/**
 * Single durable background worker tick:
 *   1. Recovers expired job leases across Store 1 & Store 2 (safely marking mutating expirations 'uncertain').
 *   2. Automatically processes eligible 'queued' / 'retry_wait' jobs for any store with auto-fulfill enabled.
 */
const runFulfillmentWorkerTick = async ({ workerOwner = `pid-${process.pid}`, limit = 10 } = {}) => {
  if (fulfillmentWorkerBusy) {
    return { skipped: true, reason: 'tick_in_progress' };
  }
  fulfillmentWorkerBusy = true;
  const summary = {
    recovered: { 1: 0, 2: 0 },
    processed: { 1: 0, 2: 0 },
    errors: []
  };
  try {
    const hasTable = await checkTableExists('fulfillment_jobs');
    if (!hasTable) {
      return { skipped: true, reason: 'fulfillment_jobs_table_missing' };
    }

    const rowLimit = Math.max(1, Math.min(50, parseInt(limit, 10) || 10));
    for (const sId of [1, 2]) {
      try {
        const rec = await recoverExpiredLeases(sId);
        summary.recovered[sId] = rec?.recovered || 0;
      } catch (recErr) {
        summary.errors.push(`Store ${sId} lease recovery: ${recErr.message}`);
      }

      if (!isAutoFulfillEnabled(sId)) continue;

      try {
        const [dueJobs] = await pool.execute(
          `SELECT id FROM fulfillment_jobs
           WHERE store_id = ?
             AND status IN ('queued', 'retry_wait')
             AND (next_retry_at IS NULL OR next_retry_at <= NOW())
           ORDER BY updated_at ASC
           LIMIT ${rowLimit}`,
          [sId]
        );
        for (const row of dueJobs || []) {
          try {
            const out = await processFulfillmentJob({
              storeId: sId,
              jobId: row.id,
              workerOwner: `${workerOwner}:s${sId}`
            });
            if (out?.processed) summary.processed[sId] += 1;
          } catch (jobErr) {
            summary.errors.push(`Job ${row.id}: ${jobErr.message}`);
          }
        }
      } catch (qErr) {
        summary.errors.push(`Store ${sId} job poll: ${qErr.message}`);
      }
    }
    return summary;
  } finally {
    fulfillmentWorkerBusy = false;
  }
};

const startFulfillmentWorker = ({ intervalMs = 15000 } = {}) => {
  if (fulfillmentWorkerTimer) return;
  const ms = Math.max(500, parseInt(intervalMs, 10) || 15000);
  fulfillmentWorkerTimer = setInterval(() => {
    runFulfillmentWorkerTick().catch((err) => {
      console.warn('[FulfillmentWorker Tick Warning]', err.message);
    });
  }, ms);
  if (typeof fulfillmentWorkerTimer.unref === 'function') {
    fulfillmentWorkerTimer.unref();
  }
};

const stopFulfillmentWorker = () => {
  if (fulfillmentWorkerTimer) {
    clearInterval(fulfillmentWorkerTimer);
    fulfillmentWorkerTimer = null;
  }
};

module.exports = {
  STEP_ORDER,
  MUTATING_STEPS,
  SHIPMENT_STAGE_RANK,
  normalizeStoreId,
  validateAndExtractRemoteOrderMatch,
  isAutoFulfillEnabled,
  toRupeesAndPaise,
  validateAddressForDispatch,
  validateOrderReadinessStrict,
  getStoreLogisticsSettings,
  getEffectiveStoreLogisticsSettings,
  updateStoreLogisticsSettings,
  getPackagingProfiles,
  selectCourierForShipment,
  approveReadyToShip,
  recoverExpiredLeases,
  reconcileUncertainJob,
  processFulfillmentJob,
  runFulfillmentWorkerTick,
  startFulfillmentWorker,
  stopFulfillmentWorker,
  recordPersistentWebhookEvent,
  finalizePersistentWebhookEvent,
  syncWebhookStatusToShipments,
  getUnifiedOrderTracking,
  getLogisticsOverview,
  recordException
};
