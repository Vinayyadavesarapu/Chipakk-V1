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

async function checkTableExists(tableName) {
  try {
    const [rows] = await pool.execute(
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
  } catch (_) {
    // Fail closed with false flags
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
const getStoreLogisticsSettings = async (storeId) => {
  const sId = normalizeStoreId(storeId);
  const srCfg = shiprocketService.getShiprocketConfig(sId);
  const defaults = {
    store_id: sId,
    primary_provider: 'shiprocket',
    pickup_location_name: srCfg.pickupLocation || 'Primary',
    pickup_pincode: srCfg.pickupPincode || '500090',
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
    auto_fulfill_on_rts: isAutoFulfillEnabled(sId)
  };

  if (!(await checkTableExists('store_logistics_settings'))) {
    return defaults;
  }

  const [rows] = await pool.execute(
    'SELECT * FROM store_logistics_settings WHERE store_id = ? LIMIT 1',
    [sId]
  ).catch(() => [[]]);
  if (!rows || !rows[0]) return defaults;
  const r = rows[0];
  const resolvedProvider = (r.primary_provider && String(r.primary_provider).toLowerCase() !== 'velocity')
    ? String(r.primary_provider).toLowerCase()
    : defaults.primary_provider;
  return {
    ...defaults,
    primary_provider: resolvedProvider,
    pickup_location_name: r.pickup_location_name || defaults.pickup_location_name,
    pickup_pincode: r.pickup_pincode || defaults.pickup_pincode,
    pickup_cutoff_ist: String(r.pickup_cutoff_ist || '14:00:00'),
    same_day_pickup_assumed: 0,
    courier_selection_mode: r.courier_selection_mode || 'cheapest_eligible',
    preferred_courier_ids: safeJsonParse(r.preferred_courier_ids, []) || [],
    blocked_courier_ids: safeJsonParse(r.blocked_courier_ids, []) || [],
    sculpture_insurance_enabled: 0,
    smart_orders_whatsapp_enabled: 0,
    updated_by: r.updated_by || null,
    updated_at: r.updated_at || null
  };
};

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

  await pool.execute(
    `INSERT INTO store_logistics_settings (
       store_id, primary_provider, pickup_location_name, pickup_pincode, pickup_cutoff_ist,
       same_day_pickup_assumed, courier_selection_mode, preferred_courier_ids, blocked_courier_ids,
       sculpture_insurance_enabled, smart_orders_whatsapp_enabled, updated_by
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 0, ?)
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
       updated_at = NOW()`,
    [sId, provider, pickupLoc, pickupPin, cutoff, mode, JSON.stringify(prefIds), JSON.stringify(blkIds), actor]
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
async function selectCourierForShipment({ storeId, pickupPincode, pickupLocation, deliveryPincode, weightKg, lengthCm, breadthCm, heightCm, declaredValueRupees, isCod, settings }) {
  const srRes = await shiprocketService.checkServiceabilityAndRate({
    storeId,
    pickupPincode,
    pickupLocation,
    deliveryPincode,
    weightKg,
    lengthCm,
    breadthCm,
    heightCm,
    declaredValueRupees,
    cod: Boolean(isCod)
  });

  if (!srRes.ok || !srRes.serviceable || !Array.isArray(srRes.couriers) || srRes.couriers.length === 0) {
    return { ok: false, error: srRes.error || 'No serviceable courier available', couriers: [] };
  }

  const blocked = new Set((settings?.blocked_courier_ids || []).map((n) => Number(n)));
  const preferred = new Set((settings?.preferred_courier_ids || []).map((n) => Number(n)));
  const mode = settings?.courier_selection_mode || 'cheapest_eligible';

  let candidates = srRes.couriers.filter((c) => {
    const cid = Number(c.courier_company_id);
    if (blocked.has(cid)) return false;
    if (isCod && Number(c.cod) !== 1 && Number(c.cod_charges || 0) < 0) return false;
    return true;
  });
  if (candidates.length === 0) {
    candidates = srRes.couriers.filter((c) => !blocked.has(Number(c.courier_company_id)));
  }
  if (candidates.length === 0) {
    return { ok: false, error: 'All serviceable couriers are blocked by store courier rules', couriers: [] };
  }

  const totalCost = (c) => (Number(c.freight_charge || c.rate || 0) + (isCod ? Number(c.cod_charges || 0) : 0));
  const etdDays = (c) => parseInt(c.estimated_delivery_days, 10) || 99;

  candidates.sort((a, b) => {
    if (mode === 'preferred_first') {
      const aPref = preferred.has(Number(a.courier_company_id)) ? 0 : 1;
      const bPref = preferred.has(Number(b.courier_company_id)) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }
    if (mode === 'fastest') {
      const dDiff = etdDays(a) - etdDays(b);
      if (dDiff !== 0) return dDiff;
    }
    return totalCost(a) - totalCost(b);
  });

  const best = candidates[0];
  return {
    ok: true,
    courier: best,
    courier_id: Number(best.courier_company_id),
    courier_name: best.courier_name || 'Courier Partner',
    freight_paise: Math.round(Number(best.freight_charge || best.rate || 0) * 100),
    cod_paise: isCod ? Math.round(Number(best.cod_charges || 0) * 100) : 0,
    pickup_dates: Array.isArray(best.available_pickup_dates) ? best.available_pickup_dates : null,
    raw_couriers: candidates
  };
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

async function recordException({ storeId, shipmentId = null, orderId, isCustomForge = false, orderNumber, awbCode = null, exceptionType, severity = 'warning', summary, metadata = null }) {
  if (!(await checkTableExists('fulfillment_exceptions'))) return null;
  const [res] = await pool.execute(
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
 * Reconciles an 'uncertain' fulfillment job safely using read-only Shiprocket queries.
 * NEVER blindly retries an unverified external creation/AWB/pickup call.
 */
const reconcileUncertainJob = async ({ storeId, jobId, confirmRetryIfAbsent = false } = {}) => {
  const sId = normalizeStoreId(storeId);
  const [jRows] = await pool.execute('SELECT * FROM fulfillment_jobs WHERE id = ? AND store_id = ? LIMIT 1', [jobId, sId]);
  const job = jRows?.[0];
  if (!job) {
    const err = new Error('Fulfillment job not found.');
    err.statusCode = 404;
    throw err;
  }
  const [sRows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1', [job.shipment_id, sId]);
  const shipment = sRows?.[0];
  if (!shipment) {
    const err = new Error('Shipment record not found.');
    err.statusCode = 404;
    throw err;
  }

  // Query external order state
  let remoteMatch = null;
  if (shipment.shiprocket_order_id) {
    const byId = await shiprocketService.getShiprocketOrderById({ shiprocketOrderId: shipment.shiprocket_order_id, storeId: sId });
    if (byId.ambiguous || !byId.ok) {
      return { reconciled: false, uncertain: true, reason: byId.error || 'Shiprocket order lookup failed.' };
    }
    remoteMatch = byId.order;
  } else {
    const search = await shiprocketService.lookupOrdersBySearch({ searchQuery: shipment.channel_order_id, storeId: sId });
    if (search.ambiguous || !search.ok) {
      return { reconciled: false, uncertain: true, reason: search.error || 'Shiprocket search lookup failed.' };
    }
    remoteMatch = (search.orders || []).find(
      (o) => String(o.channel_order_id || '').trim() === String(shipment.channel_order_id).trim()
    ) || null;
  }

  if (remoteMatch) {
    const firstShip = Array.isArray(remoteMatch.shipments) ? remoteMatch.shipments[0] : (remoteMatch.shipment || {});
    const srOrderId = String(remoteMatch.id || remoteMatch.order_id || shipment.shiprocket_order_id || '');
    const srShipId = String(firstShip?.id || remoteMatch.shipment_id || shipment.shiprocket_shipment_id || '');
    const awb = firstShip?.awb || remoteMatch.awb_code || shipment.awb_code || null;
    const courier = firstShip?.courier || remoteMatch.courier_name || shipment.courier_name || null;
    const pickupTok = firstShip?.pickup_token_number || remoteMatch.pickup_token_number || shipment.pickup_token_number || null;

    let nextStep = 'assign_awb';
    let shipStatus = 'NEW';
    if (awb && pickupTok) {
      nextStep = 'generate_manifest';
      shipStatus = 'PICKUP_SCHEDULED';
    } else if (awb) {
      nextStep = 'generate_label';
      shipStatus = 'AWB_ASSIGNED';
    }

    await pool.execute(
      `UPDATE fulfillment_shipments
       SET shiprocket_order_id = COALESCE(NULLIF(?, ''), shiprocket_order_id),
           shiprocket_shipment_id = COALESCE(NULLIF(?, ''), shiprocket_shipment_id),
           awb_code = COALESCE(NULLIF(?, ''), awb_code),
           courier_name = COALESCE(NULLIF(?, ''), courier_name),
           pickup_token_number = COALESCE(NULLIF(?, ''), pickup_token_number),
           shipment_status = ?, last_error = NULL
       WHERE id = ?`,
      [srOrderId, srShipId, awb, courier, pickupTok, shipStatus, shipment.id]
    );
    await pool.execute(
      `UPDATE fulfillment_jobs
       SET status = 'queued', current_step = ?, uncertain_step = NULL, lease_token = NULL, lease_expires_at = NULL, last_error = NULL
       WHERE id = ?`,
      [nextStep, job.id]
    );
    await pool.execute(
      "UPDATE fulfillment_exceptions SET status = 'resolved', resolution_action = 'reconciled_remote_found', resolved_at = NOW() WHERE shipment_id = ? AND status = 'open'",
      [shipment.id]
    ).catch(() => {});

    return { reconciled: true, found: true, next_step: nextStep, shiprocket_order_id: srOrderId, awb_code: awb };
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

  await pool.execute(
    `UPDATE fulfillment_jobs
     SET status = 'queued', current_step = COALESCE(uncertain_step, current_step), uncertain_step = NULL,
         lease_token = NULL, lease_expires_at = NULL, last_error = 'Confirmed absent remotely; re-queued safely.'
     WHERE id = ?`,
    [job.id]
  );
  await pool.execute(
    "UPDATE fulfillment_shipments SET shipment_status = 'APPROVED_PENDING_CREATE', last_error = NULL WHERE id = ?",
    [shipment.id]
  );
  await pool.execute(
    "UPDATE fulfillment_exceptions SET status = 'resolved', resolution_action = 'reconciled_absent_requeued', resolved_at = NOW() WHERE shipment_id = ? AND status = 'open'",
    [shipment.id]
  ).catch(() => {});

  return { reconciled: true, found: false, ready_to_retry: true, next_step: job.uncertain_step || job.current_step };
};

/**
 * Executes a durable Ready-to-Ship fulfillment pipeline job under an exclusive DB lease.
 */
const processFulfillmentJob = async ({ storeId, jobId, workerOwner = 'worker' } = {}) => {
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
    const [rows] = await pool.execute('SELECT * FROM fulfillment_jobs WHERE id = ? AND store_id = ? AND lease_token = ? LIMIT 1', [jobId, sId, leaseToken]);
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

    const settings = await getStoreLogisticsSettings(sId);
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

      if (step === 'create_order') {
        if (shipment.shiprocket_order_id) {
          await pool.execute("UPDATE fulfillment_jobs SET current_step = 'assign_awb' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
          continue;
        }

        const pickupCheck = await shiprocketService.verifyPickupLocation({ storeId: sId, pickupLocation: settings.pickup_location_name });
        const strictPickupEnv = sId === 1
          ? process.env.CHIPAKK_SHIPROCKET_REQUIRE_VERIFIED_PICKUP
          : process.env.MARSHANS_SHIPROCKET_REQUIRE_VERIFIED_PICKUP;
        const strictPickup = String(strictPickupEnv || 'true').toLowerCase() === 'true';
        if (pickupCheck.status === 'missing' || pickupCheck.status === 'unverified' || (strictPickup && !pickupCheck.verified)) {
          await pool.execute(
            "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
            [pickupCheck.reason || 'PICKUP_LOCATION_NOT_VERIFIED', jobId, leaseToken]
          );
          await recordException({
            storeId: sId,
            shipmentId: shipment.id,
            orderId: ord.id,
            isCustomForge: isCf,
            orderNumber: ord.order_number,
            exceptionType: 'PICKUP_FAILED',
            severity: 'high',
            summary: `Pickup verification blocked (${pickupCheck.reason || pickupCheck.status}). Resolve Shiprocket pickup approval before dispatch.`
          }).catch(() => {});
          return { processed: false, code: pickupCheck.reason || 'PICKUP_LOCATION_INVALID', pickup_status: pickupCheck.status };
        }

        // Load items cleanly
        let orderItems = [];
        if (isCf) {
          const [cfItems] = await pool.execute(
            'SELECT product_name_snapshot, size_label_snapshot, variant_sku_snapshot, quantity, unit_price FROM custom_forge_order_items WHERE order_id = ?',
            [ord.id]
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
            [ord.id]
          );
          orderItems = (retItems || []).map((it) => ({
            name: String(it.product_name || 'Item').slice(0, 120),
            sku: String(it.sku || 'ITEM').slice(0, 50),
            units: parseInt(it.quantity, 10) || 1,
            selling_price: toRupeesAndPaise(it.unit_price, sId, false).rupees
          }));
        }
        if (orderItems.length === 0) {
          orderItems = [{ name: `Order ${ord.order_number}`, sku: shipment.channel_order_id, units: 1, selling_price: toRupeesAndPaise(ord.subtotal, sId, isCf).rupees }];
        }

        const totalMoney = toRupeesAndPaise(ord.total_price, sId, isCf);
        const parcelCount = Number(safeJsonParse(ord.verified_dimensions_cm, {})?.parcel_count || 1);
        const subRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(ord.subtotal, sId, isCf).rupees : Math.max(1, Math.round(toRupeesAndPaise(ord.subtotal, sId, isCf).rupees / parcelCount));
        const shipRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(ord.shipping_charge, sId, isCf).rupees : 0;
        const codRupees = (shipment.parcel_index === 1 && strictGate.isCod) ? toRupeesAndPaise(ord.cod_fee || 0, sId, isCf).rupees : 0;
        const discRupees = shipment.parcel_index === 1 ? toRupeesAndPaise(ord.discount_total || 0, sId, isCf).rupees : 0;

        // Courier selection via rate check
        const ratePick = await selectCourierForShipment({
          storeId: sId,
          pickupPincode: settings.pickup_pincode,
          pickupLocation: pickupCheck.pickupLocation || settings.pickup_location_name,
          deliveryPincode: strictGate.addr.pincode,
          weightKg: Math.max(0.1, Number(shipment.weight_grams || 500) / 1000),
          lengthCm: Number(shipment.length_cm || 18),
          breadthCm: Number(shipment.breadth_cm || 15),
          heightCm: Number(shipment.height_cm || 15),
          declaredValueRupees: totalMoney.rupees,
          isCod: strictGate.isCod,
          settings
        }).catch(() => ({ ok: false }));

        if (ratePick.ok && ratePick.courier_id) {
          await pool.execute(
            'UPDATE fulfillment_shipments SET courier_id = ?, courier_name = ?, freight_charge_paise = ?, cod_fee_paise = ? WHERE id = ?',
            [ratePick.courier_id, ratePick.courier_name, ratePick.freight_paise, ratePick.cod_paise, shipment.id]
          ).catch(() => {});
        }

        const buyerParts = String(ord.customer_name || strictGate.addr.name || 'Customer').trim().split(/\s+/);
        const shipParts = String(strictGate.addr.name || ord.customer_name || 'Customer').trim().split(/\s+/);

        const srCreate = await shiprocketService.createAdhocOrder({
          order_number: shipment.channel_order_id,
          pickup_location: pickupCheck.pickupLocation || settings.pickup_location_name,
          billing_customer_name: buyerParts[0] || 'Customer',
          billing_last_name: buyerParts.slice(1).join(' '),
          billing_address: strictGate.addr.address_line1,
          billing_address_2: strictGate.addr.address_line2,
          billing_city: strictGate.addr.city,
          billing_pincode: strictGate.addr.pincode,
          billing_state: strictGate.addr.state,
          billing_country: strictGate.addr.country,
          billing_email: ord.customer_email || strictGate.addr.email || '',
          billing_phone: ord.customer_phone || strictGate.addr.phone || '',
          shipping_is_billing: false,
          shipping_customer_name: shipParts[0] || 'Customer',
          shipping_last_name: shipParts.slice(1).join(' '),
          shipping_address: strictGate.addr.address_line1,
          shipping_address_2: strictGate.addr.address_line2,
          shipping_city: strictGate.addr.city,
          shipping_pincode: strictGate.addr.pincode,
          shipping_state: strictGate.addr.state,
          shipping_country: strictGate.addr.country,
          shipping_phone: strictGate.addr.phone || ord.customer_phone || '',
          order_items: orderItems,
          payment_method: strictGate.isCod ? 'COD' : 'Prepaid',
          sub_total_rupees: subRupees,
          shipping_charges_rupees: shipRupees,
          cod_fee_rupees: codRupees,
          total_discount_rupees: discRupees,
          length_cm: Number(shipment.length_cm),
          breadth_cm: Number(shipment.breadth_cm),
          height_cm: Number(shipment.height_cm),
          weight_kg: Math.max(0.1, Number(shipment.weight_grams) / 1000)
        }, { storeId: sId });

        if (!srCreate.created) {
          if (srCreate.ambiguous) {
            await pool.execute(
              "UPDATE fulfillment_jobs SET status = 'uncertain', uncertain_step = 'create_order', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
              [srCreate.error || 'Ambiguous Shiprocket createOrder response', jobId, leaseToken]
            );
            await pool.execute("UPDATE fulfillment_shipments SET shipment_status = 'SYNC_UNCERTAIN', last_error = ? WHERE id = ?", [srCreate.error || 'Ambiguous timeout', shipment.id]);
            return { processed: false, uncertain: true, step: 'create_order', reason: srCreate.error };
          }
          await pool.execute(
            "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
            [srCreate.error || 'Shiprocket createOrder rejected', jobId, leaseToken]
          );
          return { processed: false, step: 'create_order', error: srCreate.error };
        }

        await pool.execute(
          `UPDATE fulfillment_shipments
           SET shiprocket_order_id = ?, shiprocket_shipment_id = ?,
               awb_code = COALESCE(?, awb_code), courier_name = COALESCE(?, courier_name),
               shipment_status = ?
           WHERE id = ?`,
          [srCreate.shiprocket_order_id, srCreate.shiprocket_shipment_id, srCreate.awb_code || null, srCreate.courier_name || null, srCreate.awb_code ? 'AWB_ASSIGNED' : 'NEW', shipment.id]
        );
        if (shipment.parcel_index === 1) {
          const parentCols = await tableHasColumns(table, ['shiprocket_order_id', 'shiprocket_shipment_id', 'awb_code', 'courier_name', 'shiprocket_status']);
          if (parentCols.shiprocket_order_id) {
            await pool.execute(
              `UPDATE ${table} SET shiprocket_order_id = ?, shiprocket_shipment_id = ?, awb_code = COALESCE(?, awb_code), courier_name = COALESCE(?, courier_name)${parentCols.shiprocket_status ? ', shiprocket_status = ?' : ''} WHERE id = ?`,
              [srCreate.shiprocket_order_id, srCreate.shiprocket_shipment_id, srCreate.awb_code || null, srCreate.courier_name || null, ...(parentCols.shiprocket_status ? [srCreate.awb_code ? 'AWB_ASSIGNED' : 'NEW'] : []), ord.id]
            ).catch(() => {});
          }
        }
        await pool.execute("UPDATE fulfillment_jobs SET current_step = 'assign_awb' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
      } else if (step === 'assign_awb') {
        if (shipment.awb_code) {
          await pool.execute("UPDATE fulfillment_jobs SET current_step = 'generate_label' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
          continue;
        }
        const awbRes = await shiprocketService.assignAwb({
          shipmentId: shipment.shiprocket_shipment_id,
          courierId: shipment.courier_id || null,
          storeId: sId
        });
        if (!awbRes.assigned) {
          if (awbRes.ambiguous) {
            await pool.execute(
              "UPDATE fulfillment_jobs SET status = 'uncertain', uncertain_step = 'assign_awb', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
              [awbRes.error || 'Ambiguous assignAwb response', jobId, leaseToken]
            );
            return { processed: false, uncertain: true, step: 'assign_awb', reason: awbRes.error };
          }
          await pool.execute(
            "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
            [awbRes.error || 'assignAwb failed', jobId, leaseToken]
          );
          return { processed: false, step: 'assign_awb', error: awbRes.error };
        }
        const d = awbRes.data?.response?.data || {};
        const awbCode = d.awb_code || awbRes.data?.awb_code || null;
        const cName = d.courier_name || awbRes.data?.courier_name || shipment.courier_name || null;
        await pool.execute(
          "UPDATE fulfillment_shipments SET awb_code = ?, courier_name = COALESCE(?, courier_name), shipment_status = 'AWB_ASSIGNED' WHERE id = ?",
          [awbCode, cName, shipment.id]
        );
        if (shipment.parcel_index === 1) {
          const parentCols = await tableHasColumns(table, ['awb_code', 'courier_name', 'courier', 'tracking_no', 'shiprocket_status']);
          const pSets = [];
          const pVals = [];
          if (parentCols.awb_code) { pSets.push('awb_code = COALESCE(?, awb_code)'); pVals.push(awbCode); }
          if (parentCols.tracking_no) { pSets.push('tracking_no = COALESCE(?, tracking_no)'); pVals.push(awbCode); }
          if (parentCols.courier_name) { pSets.push('courier_name = COALESCE(?, courier_name)'); pVals.push(cName); }
          if (parentCols.courier) { pSets.push('courier = COALESCE(?, courier)'); pVals.push(cName); }
          if (parentCols.shiprocket_status) pSets.push("shiprocket_status = 'AWB_ASSIGNED'");
          if (pSets.length > 0) {
            await pool.execute(`UPDATE ${table} SET ${pSets.join(', ')} WHERE id = ?`, [...pVals, ord.id]).catch(() => {});
          }
        }
        await pool.execute("UPDATE fulfillment_jobs SET current_step = 'generate_label' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
      } else if (step === 'generate_label') {
        if (!shipment.label_url && shipment.shiprocket_shipment_id) {
          const lbl = await shiprocketService.generateLabel({ shipmentIds: [shipment.shiprocket_shipment_id], storeId: sId });
          if (lbl.generated && lbl.label_url) {
            await pool.execute('UPDATE fulfillment_shipments SET label_url = ? WHERE id = ?', [lbl.label_url, shipment.id]);
          }
        }
        await pool.execute("UPDATE fulfillment_jobs SET current_step = 'request_pickup' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
      } else if (step === 'request_pickup') {
        if (shipment.pickup_status === 'scheduled' && shipment.pickup_scheduled_date) {
          await pool.execute("UPDATE fulfillment_jobs SET current_step = 'generate_manifest' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
          continue;
        }
        const slot = shiprocketService.computeEligiblePickupDate({ cutoffIst: settings.pickup_cutoff_ist });
        const pk = await shiprocketService.requestPickup({ shipmentId: shipment.shiprocket_shipment_id, pickupDate: slot.pickupDate, storeId: sId });
        if (!pk.scheduled) {
          if (pk.ambiguous) {
            await pool.execute(
              "UPDATE fulfillment_jobs SET status = 'uncertain', uncertain_step = 'request_pickup', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
              [pk.error || 'Ambiguous requestPickup response', jobId, leaseToken]
            );
            return { processed: false, uncertain: true, step: 'request_pickup', reason: pk.error };
          }
          await pool.execute(
            "UPDATE fulfillment_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? AND lease_token = ?",
            [pk.error || 'requestPickup failed', jobId, leaseToken]
          );
          return { processed: false, step: 'request_pickup', error: pk.error };
        }
        await pool.execute(
          "UPDATE fulfillment_shipments SET pickup_status = 'scheduled', pickup_scheduled_date = ?, pickup_token_number = ?, shipment_status = 'PICKUP_SCHEDULED' WHERE id = ?",
          [pk.pickup_scheduled_date || slot.pickupDate, pk.pickup_token_number || null, shipment.id]
        );
        await pool.execute("UPDATE fulfillment_jobs SET current_step = 'generate_manifest' WHERE id = ? AND lease_token = ?", [jobId, leaseToken]);
      } else if (step === 'generate_manifest') {
        if (!shipment.manifest_url && shipment.shiprocket_shipment_id) {
          const mf = await shiprocketService.generateManifest({ shipmentIds: [shipment.shiprocket_shipment_id], storeId: sId });
          if (mf.generated && mf.manifest_url) {
            await pool.execute("UPDATE fulfillment_shipments SET manifest_url = ?, shipment_status = 'MANIFEST_GENERATED' WHERE id = ?", [mf.manifest_url, shipment.id]);
          }
        }
        await pool.execute(
          "UPDATE fulfillment_jobs SET current_step = 'completed', status = 'completed', lease_token = NULL, lease_expires_at = NULL WHERE id = ? AND lease_token = ?",
          [jobId, leaseToken]
        );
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
const recordPersistentWebhookEvent = async ({ storeId, payload }) => {
  const sId = normalizeStoreId(storeId);
  const srOrderId = String(payload?.order_id || payload?.sr_order_id || '').trim();
  const channelOrderId = String(payload?.channel_order_id || payload?.order_number || '').trim();
  const awbCode = String(payload?.awb || payload?.awb_code || '').trim();
  const currentStatus = String(payload?.current_status || payload?.shipment_status || '').trim().toUpperCase();
  const eventTs = String(payload?.current_timestamp || payload?.timestamp || payload?.etd || '').trim();
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${sId}|${srOrderId}|${channelOrderId}|${awbCode}|${currentStatus}|${eventTs}`)
    .digest('hex');

  if (!(await checkTableExists('shiprocket_webhook_events'))) {
    return { persistent: false, duplicate: false, fingerprint };
  }

  const [ins] = await pool.execute(
    `INSERT IGNORE INTO shiprocket_webhook_events (
       store_id, event_fingerprint, shiprocket_order_id, channel_order_id,
       awb_code, current_status, event_timestamp, payload_json, processing_outcome
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
    [sId, fingerprint, srOrderId || null, channelOrderId || null, awbCode || null, currentStatus || null, eventTs || null, JSON.stringify(payload || {})]
  );

  if (ins && typeof ins.affectedRows === 'number' && ins.affectedRows === 0) {
    // Inspect existing row: allow atomic recovery if previous attempt failed or crashed mid-processing (>60s)
    const [existingRows] = await pool.execute(
      'SELECT id, processing_outcome, received_at FROM shiprocket_webhook_events WHERE store_id = ? AND event_fingerprint = ? LIMIT 1',
      [sId, fingerprint]
    );
    const existing = existingRows?.[0];
    if (!existing) {
      return { persistent: true, duplicate: true, fingerprint };
    }
    const outcome = String(existing.processing_outcome || '').toLowerCase();
    if (outcome === 'failed' || outcome === 'processing') {
      const [reclaim] = await pool.execute(
        `UPDATE shiprocket_webhook_events
         SET processing_outcome = 'processing', processed_at = NULL, received_at = NOW()
         WHERE id = ?
           AND (processing_outcome = 'failed'
                OR (processing_outcome = 'processing' AND received_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND)))`,
        [existing.id]
      );
      if (Number(reclaim?.affectedRows || 0) > 0) {
        return { persistent: true, duplicate: false, recovered: true, eventId: existing.id, fingerprint };
      }
    }
    return { persistent: true, duplicate: true, fingerprint };
  }
  if (!ins || typeof ins.affectedRows !== 'number') {
    return { persistent: false, duplicate: false, fingerprint };
  }

  return { persistent: true, duplicate: false, eventId: ins.insertId, fingerprint };
};

const finalizePersistentWebhookEvent = async ({ eventId, outcome }) => {
  if (!eventId) return;
  await pool.execute(
    'UPDATE shiprocket_webhook_events SET processing_outcome = ?, processed_at = NOW() WHERE id = ?',
    [String(outcome || 'processed').slice(0, 60), eventId]
  ).catch(() => {});
};

/**
 * Syncs live Shiprocket webhook status onto multi-parcel fulfillment_shipments + exceptions + WhatsApp notifications
 */
const syncWebhookStatusToShipments = async ({ storeId, payload }) => {
  const sId = normalizeStoreId(storeId);
  if (!(await checkTableExists('fulfillment_shipments'))) return { synced: false };

  const srOrderId = String(payload?.order_id || payload?.sr_order_id || '').trim();
  const channelOrderId = String(payload?.channel_order_id || payload?.order_number || '').trim();
  const awbCode = String(payload?.awb || payload?.awb_code || '').trim();
  const courierName = String(payload?.courier_name || '').trim();
  const rawStatus = String(payload?.current_status || payload?.shipment_status || '').trim().toUpperCase();
  const norm = shiprocketService.normalizeShiprocketTrackingStatus(rawStatus);

  const [rows] = await pool.execute(
    `SELECT * FROM fulfillment_shipments
     WHERE store_id = ?
       AND (channel_order_id = ? OR awb_code = ? OR shiprocket_order_id = ?)
     LIMIT 1`,
    [sId, channelOrderId || '__NONE__', awbCode || '__NONE__', srOrderId || '__NONE__']
  );
  const ship = rows?.[0];
  if (!ship) return { synced: false };

  await pool.execute(
    `UPDATE fulfillment_shipments
     SET awb_code = COALESCE(NULLIF(?, ''), awb_code),
         courier_name = COALESCE(NULLIF(?, ''), courier_name),
         shipment_status = COALESCE(?, shipment_status)
     WHERE id = ?`,
    [awbCode, courierName, norm.shippingState ? norm.shippingState.toUpperCase() : null, ship.id]
  );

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
      summary: `Courier reported '${rawStatus || norm.shippingState}' for ${ship.channel_order_id}`
    }).catch(() => {});
  }

  return { synced: true, shipment: ship, norm };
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
  normalizeStoreId,
  isAutoFulfillEnabled,
  toRupeesAndPaise,
  validateAddressForDispatch,
  validateOrderReadinessStrict,
  getStoreLogisticsSettings,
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
