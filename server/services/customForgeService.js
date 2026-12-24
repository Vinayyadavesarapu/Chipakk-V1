const { pool } = require('../config/database');
const couponService = require('./couponService');
const shippingService = require('./shippingService');
const taxProfileService = require('./taxProfileService');
const taxCore = require('../utils/taxCore');
const whatsappConsentService = require('./whatsappConsentService');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');
const { resolveOrCreateCustomer } = require('./customerService');

/**
 * Custom Forge Business Constants
 */
const ALLOWED_NAMEPLATE_MATERIALS = ['Vinyl', 'Plastic', 'MDF'];
const MAX_CUSTOMER_NAME_LENGTH = 35;
const MAX_DESIGNATION_LENGTH = 50;

let cfOpsColsCache = null;
const checkCustomForgeOpsCols = async (conn = pool) => {
  if (cfOpsColsCache) return cfOpsColsCache;
  const wanted = [
    'cod_fee',
    'coupon_code',
    'discount_total',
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
    const [rows] = await conn.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders'"
    );
    for (const r of rows || []) {
      if (Object.prototype.hasOwnProperty.call(map, r.COLUMN_NAME)) {
        map[r.COLUMN_NAME] = true;
      }
    }
    cfOpsColsCache = map;
  } catch (_) {
    return map;
  }
  return map;
};

const buildCfOpsSelectSql = (alias, map) => {
  const cols = [
    ['cod_fee', '0'],
    ['coupon_code', 'NULL'],
    ['discount_total', '0'],
    ['shiprocket_order_id', 'NULL'],
    ['shiprocket_shipment_id', 'NULL'],
    ['awb_code', 'NULL'],
    ['courier_name', 'NULL'],
    ['courier', 'NULL'],
    ['tracking_no', 'NULL'],
    ['ship_date', 'NULL'],
    ['shiprocket_status', 'NULL'],
    ['pickup_status', 'NULL'],
    ['pickup_scheduled_date', 'NULL'],
    ['pickup_token_number', 'NULL'],
    ['label_url', 'NULL'],
    ['manifest_url', 'NULL'],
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
  return cols
    .map(([c, def]) => (map[c] ? `${alias}.${c} AS ${c}` : `${def} AS ${c}`))
    .join(', ');
};

/**
 * Lady Justice Customization Pricing (Authoritative Server-Side Constants)
 * - Name / Designation / Second Person: FREE (0 paise)
 * - Vinyl Sticker: FREE (0 paise)
 * - Precision Polymer (Plastic): +₹29 (2,900 paise)
 * - MFD Engraving (Wooden Board): +₹49 (4,900 paise)
 * Formula: unitPrice = variantPrice + materialCharge
 */
const LADY_JUSTICE_CUSTOMIZATION_PRICING = {
  NAMEPLATE_PAISE: 0,
  VINYL_PAISE: 0,
  PLASTIC_PAISE: 2900,
  WOOD_MDF_PAISE: 4900
};

const VARIANT_SLUG_TO_ID = {
  'cf-lj-6in': 1,
  'cf-lj-1ft': 2,
  'cf-lj-2ft': 3,
  'mrsh-cf-lj-6in': 1,
  'mrsh-cf-lj-1ft': 2,
  'mrsh-cf-lj-2ft': 3,
  '1': 1,
  '2': 2,
  '3': 3
};

function normalizeVariantId(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'number' && Number.isInteger(val) && val > 0) return val;
  const key = String(val).trim().toLowerCase();
  if (VARIANT_SLUG_TO_ID[key]) return VARIANT_SLUG_TO_ID[key];
  const parsed = parseInt(val, 10);
  return (!isNaN(parsed) && parsed > 0) ? parsed : null;
}

const ALLOWED_PRODUCTION_STATUSES = [
  'order_placed',
  '3d_printing',
  'post_processing',
  'nameplate_fabrication',
  'quality_check',
  'ready_to_ship',
  'shipped',
  'delivered',
  'cancelled'
];

const LADY_JUSTICE_6IN_IMAGE = '/assets/products/custom-forge/6 inches front.png';
const LADY_JUSTICE_DEFAULT_IMAGE = '/assets/products/custom-forge/name plate front.png';

/**
 * Resolves a reliable product image URL for Custom Forge items (Store 2).
 * When custom_forge_products.hero_image_url is NULL/missing or points at the broken
 * placeholder path, maps Lady Justice SKUs/titles to authentic storefront assets.
 */
const resolveCustomForgeProductImage = (itemOrSku = {}, heroImageUrl = null) => {
  const candidate = (heroImageUrl && typeof heroImageUrl === 'string' ? heroImageUrl.trim() : '') ||
    (itemOrSku && typeof itemOrSku === 'object'
      ? String(itemOrSku.hero_image_url || itemOrSku.img || itemOrSku.product_image || itemOrSku.image_url || '').trim()
      : '');

  if (candidate && candidate !== '/assets/placeholders/product-placeholder.svg') {
    return candidate;
  }

  const sku = typeof itemOrSku === 'string'
    ? itemOrSku.trim().toUpperCase()
    : String(itemOrSku?.variant_sku_snapshot || itemOrSku?.variant_sku || itemOrSku?.sku || itemOrSku?.slug || '').trim().toUpperCase();
  const sizeLabel = typeof itemOrSku === 'object'
    ? String(itemOrSku?.size_label_snapshot || itemOrSku?.size_label || itemOrSku?.finishing || '').trim().toLowerCase()
    : '';
  const name = typeof itemOrSku === 'object'
    ? String(itemOrSku?.product_name_snapshot || itemOrSku?.product_name || itemOrSku?.name || '').trim().toLowerCase()
    : '';

  if (sku.startsWith('MRSH-CF-LJ') || sku === 'LADY-JUSTICE' || /lady[\s-]*justice/.test(name)) {
    if (sku === 'MRSH-CF-LJ-6IN' || sku.endsWith('-6IN') || /\b6\s*in/.test(sizeLabel)) {
      return LADY_JUSTICE_6IN_IMAGE;
    }
    return LADY_JUSTICE_DEFAULT_IMAGE;
  }

  return '/assets/placeholders/product-placeholder.svg';
};

/**
 * Hardcoded fallback for Lady Justice product & variants if database migration is not yet executed
 */
const FALLBACK_LADY_JUSTICE = {
  id: 1,
  store_id: 2,
  slug: 'lady-justice',
  name: 'Lady Justice',
  tagline: 'Symbol of Impartial Justice — Precision Crafted',
  description: 'Exquisite additive manufacturing sculpture of Lady Justice, featuring precision balance scales and optional personalized legal nameplate.',
  base_model_sku: 'MRSH-CF-LJ',
  hero_image_url: LADY_JUSTICE_DEFAULT_IMAGE,
  active: 1,
  variants: [
    {
      id: 1,
      variant_sku: 'MRSH-CF-LJ-6IN',
      size_label: '6 inches',
      height_mm: 152,
      price: 199900,
      price_rupees: 1999,
      custom_mode_allowed: 0,
      display_order: 1,
      active: 1
    },
    {
      id: 2,
      variant_sku: 'MRSH-CF-LJ-1FT',
      size_label: '1 foot',
      height_mm: 305,
      price: 369900,
      price_rupees: 3699,
      custom_mode_allowed: 1,
      display_order: 2,
      active: 1
    },
    {
      id: 4,
      variant_sku: 'MRSH-CF-LJ-1.5FT',
      size_label: '1.5 feet',
      height_mm: 457,
      price: 499900,
      price_rupees: 4999,
      custom_mode_allowed: 1,
      display_order: 3,
      active: 1
    },
    {
      id: 3,
      variant_sku: 'MRSH-CF-LJ-2FT',
      size_label: '2 feet',
      height_mm: 610,
      price: 599900,
      price_rupees: 5999,
      custom_mode_allowed: 1,
      display_order: 4,
      active: 1
    }
  ]
};

/**
 * Helper to check whether custom_forge_products table exists in MySQL
 */
let hasCustomForgeTablesCached = null;
const checkCustomForgeTablesExist = async (connection = pool) => {
  if (hasCustomForgeTablesCached !== null) return hasCustomForgeTablesCached;
  try {
    const [rows] = await connection.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_products'"
    );
    hasCustomForgeTablesCached = rows && rows.length > 0;
  } catch (_) {
    hasCustomForgeTablesCached = false;
  }
  return hasCustomForgeTablesCached;
};

/**
 * Helper to check whether second_customer_name column exists in custom_forge_order_customizations
 */
let hasSecondPersonColumnsCached = null;
const checkSecondPersonColumnsExist = async (connection = pool) => {
  if (hasSecondPersonColumnsCached !== null) return hasSecondPersonColumnsCached;
  try {
    const [rows] = await connection.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_order_customizations' AND COLUMN_NAME = 'second_customer_name'"
    );
    hasSecondPersonColumnsCached = rows && rows.length > 0;
  } catch (_) {
    hasSecondPersonColumnsCached = false;
  }
  return hasSecondPersonColumnsCached;
};

/**
 * Helper: Find or create customer record in users table linked to Firebase UID & phone
 */
const upsertCustomerUser = async (firebaseUser, connection = pool) => {
  const { uid, email, name, phone } = firebaseUser;
  if (!uid) {
    const err = new Error('Authentication required: Firebase UID is missing.');
    err.statusCode = 401;
    throw err;
  }

  const customerRecord = await resolveOrCreateCustomer(
    { uid },
    { email, full_name: name, name, phone },
    connection
  );
  return customerRecord.id;
};

/**
 * Collision-safe Order Number Generator: CF-MRSH-YYYY-XXXX
 */
const generateUniqueOrderNumber = async (connection) => {
  const year = new Date().getFullYear();
  const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const MAX_RETRIES = 10;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    let suffix = '';
    for (let i = 0; i < 4; i++) {
      suffix += CHARS[Math.floor(Math.random() * CHARS.length)];
    }
    const candidate = `CF-MRSH-${year}-${suffix}`;

    try {
      const [rows] = await connection.execute(
        'SELECT id FROM custom_forge_orders WHERE order_number = ? LIMIT 1',
        [candidate]
      );
      if (!rows || rows.length === 0) {
        return candidate;
      }
    } catch (e) {
      // If table does not exist during tests/pre-migration, return candidate
      return candidate;
    }
  }

  // Fallback timestamp-based suffix if all 10 random attempts collided
  const timeSuffix = Date.now().toString().slice(-4);
  return `CF-MRSH-${year}-${timeSuffix}`;
};

/**
 * Idempotently reconciles legacy initial seed prices to approved Lady Justice prices:
 * 6 Inches: 199900 paise (₹1,999)
 * 1 Foot: 369900 paise (₹3,699)
 * 2 Feet: 599900 paise (₹5,999)
 */
let pricingReconciled = false;
const reconcileLadyJusticeApprovedPricing = async () => {
  if (pricingReconciled) return;
  try {
    const tablesExist = await checkCustomForgeTablesExist();
    if (!tablesExist) return;

    await pool.execute(`
      UPDATE custom_forge_product_variants
      SET price = CASE
        WHEN variant_sku = 'MRSH-CF-LJ-6IN' AND price = 160000 THEN 199900
        WHEN variant_sku = 'MRSH-CF-LJ-1FT' AND price = 350000 THEN 369900
        WHEN variant_sku = 'MRSH-CF-LJ-2FT' AND price = 560000 THEN 599900
        ELSE price
      END
      WHERE variant_sku IN ('MRSH-CF-LJ-6IN', 'MRSH-CF-LJ-1FT', 'MRSH-CF-LJ-2FT')
        AND price IN (160000, 350000, 560000)
    `);

    // Ensure MRSH-CF-LJ-1.5FT variant exists in database
    const [existing15] = await pool.execute(
      "SELECT id FROM custom_forge_product_variants WHERE variant_sku = 'MRSH-CF-LJ-1.5FT' LIMIT 1"
    );
    if (!existing15 || existing15.length === 0) {
      const [prods] = await pool.execute(
        "SELECT id FROM custom_forge_products WHERE slug = 'lady-justice' AND store_id = 2 LIMIT 1"
      );
      if (prods && prods.length > 0) {
        const prodId = prods[0].id;
        // Shift 2FT display_order to 4 if it was 3
        await pool.execute(
          "UPDATE custom_forge_product_variants SET display_order = 4 WHERE product_id = ? AND variant_sku = 'MRSH-CF-LJ-2FT' AND display_order = 3",
          [prodId]
        );
        await pool.execute(
          `INSERT INTO custom_forge_product_variants (
            product_id, variant_sku, size_label, height_mm, price, custom_mode_allowed, display_order, active
          ) VALUES (?, 'MRSH-CF-LJ-1.5FT', '1.5 feet', 457, 499900, 1, 3, 1)`,
          [prodId]
        );
      }
    }

    pricingReconciled = true;
  } catch (err) {
    console.warn('[CustomForgeService] Pricing reconciliation check skipped:', err.message);
  }
};

/**
 * Retrieve Lady Justice Product & Variants
 * GET /api/custom-forge/products/lady-justice
 */
const getLadyJusticeProduct = async () => {
  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    return FALLBACK_LADY_JUSTICE;
  }

  await reconcileLadyJusticeApprovedPricing();

  try {
    const [products] = await pool.execute(
      'SELECT id, store_id, slug, name, tagline, description, base_model_sku, hero_image_url, active FROM custom_forge_products WHERE slug = "lady-justice" AND store_id = 2 AND active = 1 LIMIT 1'
    );

    if (!products || products.length === 0) {
      return FALLBACK_LADY_JUSTICE;
    }

    const product = products[0];
    const [variants] = await pool.execute(
      'SELECT id, variant_sku, size_label, height_mm, price, custom_mode_allowed, display_order, active FROM custom_forge_product_variants WHERE product_id = ? AND active = 1 ORDER BY display_order ASC, id ASC',
      [product.id]
    );

    return {
      ...product,
      hero_image_url: resolveCustomForgeProductImage(product, product.hero_image_url),
      variants: variants.map(v => ({
        ...v,
        price_rupees: Math.round(Number(v.price) / 100)
      }))
    };
  } catch (err) {
    console.warn('[CustomForgeService] DB query failed, using verified fallback:', err.message);
    return FALLBACK_LADY_JUSTICE;
  }
};

/**
 * Update Lady Justice Variant Prices (Store ID 2 only)
 * Persists updated variant prices in custom_forge_product_variants.
 * @param {Array<{ id: number, price: number, variant_sku?: string }>} variantUpdates Array of updates (price in paise)
 * @param {number} storeId Must be 2 (THE MARSHANS)
 * @returns {Promise<Object>} Fresh product record with updated variants
 */
const updateLadyJusticeVariantPrices = async (variantUpdates, storeId = 2) => {
  const activeStoreId = parseInt(storeId, 10);
  if (activeStoreId !== 2) {
    const err = new Error('Lady Justice pricing is exclusively supported on Store 2 (THE MARSHANS).');
    err.statusCode = 403;
    throw err;
  }

  if (!Array.isArray(variantUpdates) || variantUpdates.length === 0) {
    const err = new Error('variantUpdates must be a non-empty array.');
    err.statusCode = 400;
    throw err;
  }

  for (const upd of variantUpdates) {
    const numId = parseInt(upd.id, 10);
    const numPrice = parseInt(upd.price, 10);
    if (isNaN(numId) || numId <= 0) {
      const err = new Error(`Invalid variant ID: ${upd.id}`);
      err.statusCode = 400;
      throw err;
    }
    if (isNaN(numPrice) || numPrice <= 0) {
      const err = new Error(`Invalid price for variant #${numId}: must be a positive integer in paise.`);
      err.statusCode = 400;
      throw err;
    }
  }

  const tablesExist = await checkCustomForgeTablesExist();
  if (tablesExist) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const [prods] = await connection.execute(
        'SELECT id FROM custom_forge_products WHERE slug = "lady-justice" AND store_id = 2 LIMIT 1'
      );
      if (!prods || prods.length === 0) {
        const err = new Error('Lady Justice product not found for Store 2.');
        err.statusCode = 404;
        throw err;
      }
      const prodId = prods[0].id;

      for (const upd of variantUpdates) {
        const numId = parseInt(upd.id, 10);
        const numPrice = parseInt(upd.price, 10);
        await connection.execute(
          'UPDATE custom_forge_product_variants SET price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND product_id = ?',
          [numPrice, numId, prodId]
        );
      }

      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
  } else {
    for (const upd of variantUpdates) {
      const numId = parseInt(upd.id, 10);
      const numPrice = parseInt(upd.price, 10);
      const targetVar = FALLBACK_LADY_JUSTICE.variants.find(v => v.id === numId || v.variant_sku === upd.variant_sku);
      if (targetVar) {
        targetVar.price = numPrice;
        targetVar.price_rupees = Math.round(numPrice / 100);
      }
    }
  }

  return await getLadyJusticeProduct();
};

/**
 * Validate Custom Mode & Personalization Specifications
 * Computes authoritative server-side customization charges:
 * - Personalized Nameplate: +₹29 (2,900 paise)
 * - Organic Wood / MDF: +₹50 (5,000 paise)
 * - Precision Polymer: +₹0
 * Formula: unitPrice = variantPrice + nameplateCharge + materialCharge
 */
const validateCustomization = (variant, customMode, customization) => {
  const isCustomModeEnabled = Boolean(customMode);

  // 1. Variant rule: 6-inch cannot be customized
  if (variant.custom_mode_allowed === 0) {
    if (isCustomModeEnabled) {
      const err = new Error('Customization is not available for the 6-inch variant.');
      err.statusCode = 400;
      throw err;
    }
    return {
      custom_mode_enabled: 0,
      customer_name: null,
      customer_designation: null,
      second_customer_name: null,
      second_customer_designation: null,
      nameplate_material: null,
      nameplateChargePaise: 0,
      materialChargePaise: 0,
      customizationChargePaise: 0
    };
  }

  // 2. Extract inputs for 1-foot or 2-feet variants
  const rawName = customization ? (customization.name !== undefined ? customization.name : customization.customer_name) : null;
  const rawDesignation = customization ? (customization.designation !== undefined ? customization.designation : customization.customer_designation) : null;
  const rawSecondName = customization ? (customization.second_name !== undefined ? customization.second_name : customization.second_customer_name) : null;
  const rawSecondDesignation = customization ? (customization.second_designation !== undefined ? customization.second_designation : customization.second_customer_designation) : null;
  const rawMaterial = customization ? (customization.material !== undefined ? customization.material : customization.nameplate_material) : null;

  // 3. Dependency rule:
  // When Custom Mode is disabled, personalization inputs and material upgrades are rejected
  if (!isCustomModeEnabled) {
    if (rawMaterial !== undefined && rawMaterial !== null && String(rawMaterial).trim() !== '') {
      const matStr = String(rawMaterial).trim();
      if (matStr === 'MDF' || /wood/i.test(matStr) || /mdf/i.test(matStr)) {
        const err = new Error('MFD Engraving (+₹49) is only available when Personalized Nameplate is enabled.');
        err.statusCode = 400;
        throw err;
      }
    }
    return {
      custom_mode_enabled: 0,
      customer_name: null,
      customer_designation: null,
      second_customer_name: null,
      second_customer_designation: null,
      nameplate_material: null,
      nameplateChargePaise: 0,
      materialChargePaise: 0,
      customizationChargePaise: 0
    };
  }

  // 4. When Personalized Nameplate is ON:
  if (!customization || typeof customization !== 'object') {
    const err = new Error('Customization details are required when Custom Mode is enabled.');
    err.statusCode = 400;
    throw err;
  }

  // Name validation: required, non-empty, max 35 chars
  if (!rawName || typeof rawName !== 'string' || !rawName.trim()) {
    const err = new Error('Name on custom nameplate is required.');
    err.statusCode = 400;
    throw err;
  }
  const cleanName = rawName.trim();
  if (cleanName.length > MAX_CUSTOMER_NAME_LENGTH) {
    const err = new Error(`Customer name on nameplate cannot exceed ${MAX_CUSTOMER_NAME_LENGTH} characters.`);
    err.statusCode = 400;
    throw err;
  }

  // Designation validation: required, max 50 chars; literal 'NIL' accepted
  if (rawDesignation === undefined || rawDesignation === null || typeof rawDesignation !== 'string' || !rawDesignation.trim()) {
    const err = new Error('Designation on custom nameplate is required (or enter NIL).');
    err.statusCode = 400;
    throw err;
  }
  const cleanDesignation = rawDesignation.trim();
  if (cleanDesignation.length > MAX_DESIGNATION_LENGTH) {
    const err = new Error(`Designation on nameplate cannot exceed ${MAX_DESIGNATION_LENGTH} characters.`);
    err.statusCode = 400;
    throw err;
  }
  const normalizedDesignation = cleanDesignation.toUpperCase() === 'NIL' ? 'NIL' : cleanDesignation;

  // Optional Second Person Validation:
  let cleanSecondName = null;
  let normalizedSecondDesignation = null;

  const hasSecondName = rawSecondName !== undefined && rawSecondName !== null && String(rawSecondName).trim() !== '';
  const hasSecondDesignation = rawSecondDesignation !== undefined && rawSecondDesignation !== null && String(rawSecondDesignation).trim() !== '';

  if (hasSecondName || hasSecondDesignation) {
    if (!hasSecondName) {
      const err = new Error('Second person name is required when second person details are provided.');
      err.statusCode = 400;
      throw err;
    }
    const trimmedSecondName = String(rawSecondName).trim();
    if (trimmedSecondName.length > MAX_CUSTOMER_NAME_LENGTH) {
      const err = new Error(`Second person name on nameplate cannot exceed ${MAX_CUSTOMER_NAME_LENGTH} characters.`);
      err.statusCode = 400;
      throw err;
    }
    cleanSecondName = trimmedSecondName;

    if (rawSecondDesignation === undefined || rawSecondDesignation === null || typeof rawSecondDesignation !== 'string' || !rawSecondDesignation.trim()) {
      const err = new Error('Second person designation on nameplate is required (or enter NIL).');
      err.statusCode = 400;
      throw err;
    }
    const trimmedSecondDesig = rawSecondDesignation.trim();
    if (trimmedSecondDesig.length > MAX_DESIGNATION_LENGTH) {
      const err = new Error(`Second person designation on nameplate cannot exceed ${MAX_DESIGNATION_LENGTH} characters.`);
      err.statusCode = 400;
      throw err;
    }
    normalizedSecondDesignation = trimmedSecondDesig.toUpperCase() === 'NIL' ? 'NIL' : trimmedSecondDesig;
  }

  // Name, designation, and second person are completely FREE (0 paise)
  const nameplateChargePaise = LADY_JUSTICE_CUSTOMIZATION_PRICING.NAMEPLATE_PAISE; // 0 paise

  // 5. Nameplate Material:
  // - Vinyl Sticker: FREE (0 paise) — Default
  // - Precision Polymer (Plastic): +₹29 (2,900 paise)
  // - MFD Engraving (Wooden Board): +₹49 (4,900 paise)
  let cleanMaterial = 'Vinyl';
  let materialChargePaise = 0;

  if (rawMaterial !== undefined && rawMaterial !== null && String(rawMaterial).trim() !== '') {
    const matStr = String(rawMaterial).trim();
    if (matStr === 'Vinyl' || /vinyl/i.test(matStr) || /sticker/i.test(matStr)) {
      cleanMaterial = 'Vinyl';
      materialChargePaise = LADY_JUSTICE_CUSTOMIZATION_PRICING.VINYL_PAISE; // 0 paise
    } else if (matStr === 'Plastic' || /polymer/i.test(matStr) || /plastic/i.test(matStr)) {
      cleanMaterial = 'Plastic';
      materialChargePaise = LADY_JUSTICE_CUSTOMIZATION_PRICING.PLASTIC_PAISE; // 2900 paise
    } else if (matStr === 'MDF' || /wood/i.test(matStr) || /mdf/i.test(matStr)) {
      cleanMaterial = 'MDF';
      materialChargePaise = LADY_JUSTICE_CUSTOMIZATION_PRICING.WOOD_MDF_PAISE; // 4900 paise
    } else {
      const err = new Error(`Nameplate material must be 'Vinyl', 'Plastic', or 'MDF'. Received: '${rawMaterial}'.`);
      err.statusCode = 400;
      throw err;
    }
  }

  const customizationChargePaise = nameplateChargePaise + materialChargePaise;

  return {
    custom_mode_enabled: 1,
    customer_name: cleanName,
    customer_designation: normalizedDesignation,
    second_customer_name: cleanSecondName,
    second_customer_designation: normalizedSecondDesignation,
    nameplate_material: cleanMaterial,
    nameplateChargePaise,
    materialChargePaise,
    customizationChargePaise
  };
};

/**
 * Create a Custom Forge Order (Atomic Transaction)
 * POST /api/custom-forge/orders
 */
const createCustomForgeOrder = async (orderPayload, firebaseUser, requestStoreId = 2) => {
  // 1. Mandatory authenticated customer identity (Guest checkout strictly prohibited)
  if (!firebaseUser || !firebaseUser.uid) {
    const err = new Error('Authentication required: Guest checkout is not permitted for Custom Forge orders.');
    err.statusCode = 401;
    throw err;
  }

  // 2. Strict Store 2 isolation check
  const activeStoreId = parseInt(requestStoreId, 10);
  if (activeStoreId !== 2) {
    const err = new Error('Custom Forge ordering is exclusively supported for Store 2 (THE MARSHANS).');
    err.statusCode = 403;
    throw err;
  }

  const {
    variant_id,
    custom_mode,
    customization,
    items,
    shipping_address,
    customer_notes,
    payment_method,
    coupon_code,
    couponCode
  } = orderPayload || {};

  // Explicitly reject COD on the server
  if (payment_method && String(payment_method).trim().toUpperCase() === 'COD') {
    const err = new Error('Cash on Delivery (COD) is not supported for Custom Forge orders. Online payment only.');
    err.statusCode = 400;
    throw err;
  }
  if (payment_method && !['ONLINE', 'RAZORPAY'].includes(String(payment_method).trim().toUpperCase())) {
    const err = new Error(`Unsupported payment method '${payment_method}'. Custom Forge requires online payment.`);
    err.statusCode = 400;
    throw err;
  }

  // 3. Normalize and validate items array (supports both multi-item and backward-compatible single variant)
  let rawItems = [];
  if (Array.isArray(items) && items.length > 0) {
    rawItems = items;
  } else {
    const singleVariantId = normalizeVariantId(variant_id !== undefined && variant_id !== null ? variant_id : orderPayload?.variant_key);
    if (singleVariantId) {
      rawItems = [{
        variant_id: singleVariantId,
        quantity: orderPayload.quantity || 1,
        custom_mode,
        customization
      }];
    } else {
      const err = new Error('Valid Custom Forge product variant ID is required.');
      err.statusCode = 400;
      throw err;
    }
  }

  // Pre-validate every item's structure
  for (let idx = 0; idx < rawItems.length; idx++) {
    const it = rawItems[idx];
    const numVariantId = normalizeVariantId(it?.variant_id || it?.variant_numeric_id || it?.variant_key);
    if (!numVariantId) {
      const err = new Error('Valid Custom Forge product variant ID is required.');
      err.statusCode = 400;
      throw err;
    }
    it.variant_id = numVariantId;
    const qty = parseInt(it?.quantity !== undefined && it?.quantity !== null ? it.quantity : 1, 10);
    if (isNaN(qty) || qty <= 0 || qty > 100) {
      const err = new Error(`Invalid quantity '${it?.quantity}'. Must be an integer between 1 and 100.`);
      err.statusCode = 400;
      throw err;
    }
  }

  // 4. Validate shipping address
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
    const err = new Error('Recipient name is required (min 2 characters).');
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

    // 5. Check if custom_forge tables exist
    const tablesExist = await checkCustomForgeTablesExist(connection);
    if (!tablesExist) {
      const err = new Error('Custom Forge ordering system database migration is pending.');
      err.statusCode = 503;
      throw err;
    }

    // 6. Authoritative Variant Lookup & Item Validation (Ignore any client-submitted prices)
    const preparedItems = [];
    let subtotalPaise = 0;

    for (const it of rawItems) {
      const numVariantId = parseInt(it.variant_id, 10);
      const qty = parseInt(it.quantity !== undefined && it.quantity !== null ? it.quantity : 1, 10);

      const [variantRows] = await connection.execute(
        `SELECT v.id, v.product_id, v.variant_sku, v.size_label, v.height_mm, v.price, v.custom_mode_allowed, v.active,
                p.name AS product_name, p.store_id
         FROM custom_forge_product_variants v
         JOIN custom_forge_products p ON v.product_id = p.id
         WHERE v.id = ? AND v.active = 1 AND p.active = 1 AND p.store_id = 2
         LIMIT 1`,
        [numVariantId]
      );

      if (!variantRows || variantRows.length === 0) {
        const err = new Error(`Variant #${numVariantId} is invalid or no longer available for Custom Forge.`);
        err.statusCode = 400;
        throw err;
      }

      const variant = variantRows[0];
      const authoritativePricePaise = parseInt(variant.price, 10);
      if (isNaN(authoritativePricePaise) || authoritativePricePaise <= 0) {
        const err = new Error(`Variant #${numVariantId} has an invalid configured price.`);
        err.statusCode = 500;
        throw err;
      }

      // 7. Validate Custom Mode and Customization details for this line item
      const validatedCustomization = validateCustomization(variant, it.custom_mode, it.customization);
      const effectiveUnitPricePaise = authoritativePricePaise + validatedCustomization.customizationChargePaise;
      const lineTotalPaise = effectiveUnitPricePaise * qty;
      subtotalPaise += lineTotalPaise;

      preparedItems.push({
        variant,
        quantity: qty,
        unitPricePaise: effectiveUnitPricePaise,
        baseUnitPricePaise: authoritativePricePaise,
        customizationChargePaise: validatedCustomization.customizationChargePaise,
        lineTotalPaise,
        validatedCustomization
      });
    }

    // 8. Resolve buyer account details vs recipient delivery details & upsert customer in users table
    const buyerName = (orderPayload?.customer_name || (firebaseUser && (firebaseUser.name || firebaseUser.displayName)) || recipientName).trim();
    const rawBuyerPhone = (orderPayload?.customer_phone || (firebaseUser && (firebaseUser.phoneNumber || firebaseUser.phone)) || cleanPhone).trim();
    const buyerPhoneCheck = normalizeIndianPhoneNumber(rawBuyerPhone);
    const buyerPhone = buyerPhoneCheck.valid ? buyerPhoneCheck.phone : rawBuyerPhone;
    const buyerEmail = (firebaseUser?.email || orderPayload?.customer_email || shipping_address.email || '').trim().toLowerCase();

    const customerId = await upsertCustomerUser({
      uid: firebaseUser.uid,
      email: buyerEmail,
      name: buyerName,
      phone: buyerPhone
    }, connection);

    // 8.1 Server-side coupon validation (Store 2 authoritative)
    let discountPaise = 0;
    let validatedCoupon = null;
    const rawCoupon = coupon_code || couponCode;

    if (rawCoupon && String(rawCoupon).trim()) {
      const codeStr = String(rawCoupon).trim().toUpperCase();

      const couponValidation = await couponService.validateCoupon(
        codeStr,
        subtotalPaise,
        2,
        customerId,
        null
      );

      if (!couponValidation.valid) {
        const err = new Error(couponValidation.message || 'Invalid coupon code.');
        err.statusCode = 400;
        throw err;
      }

      discountPaise = couponValidation.discount_paise !== undefined
        ? couponValidation.discount_paise
        : ((couponValidation.discount_amount || 0) * 100);

      // Merchandise discount is strictly capped at the gross merchandise subtotal
      if (discountPaise > subtotalPaise) {
        discountPaise = subtotalPaise;
      }
      validatedCoupon = couponValidation.coupon;
    }

    // 8.2 Calculate shipping on aggregate gross subtotal using Shiprocket (when configured) or Store 2 rule fallback
    let shippingChargePaise = 0;
    let actualShippingCostPaise = 0;
    let shippingSubsidyPaise = 0;
    const shiprocketService = require('./shiprocketService');
    if (shiprocketService.getShiprocketConfig().configured) {
      const magicCheckoutService = require('./magicCheckoutService');
      const totalCfWeight = preparedItems.reduce((sum, pi) => {
        const sku = pi.variant.variant_sku;
        const unitW = parseInt(pi.variant.weight_grams, 10) || (
          sku === 'MRSH-CF-LJ-6IN' ? 400 : sku === 'MRSH-CF-LJ-1FT' ? 1000 : sku === 'MRSH-CF-LJ-1.5FT' ? 1500 : sku === 'MRSH-CF-LJ-2FT' ? 2000 : 1000
        );
        return sum + unitW * (pi.quantity || 1);
      }, 0);
      const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
        deliveryPincode: cleanPin,
        region: state.trim(),
        subtotalPaise,
        weightGrams: Math.max(400, totalCfWeight),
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
        storeId: 2
      });
      shippingChargePaise = shippingCheck.shipping_fee || 0;
    }

    // 8.3 Authoritative grand total calculation:
    // Net merchandise = max(0, subtotal - discount)
    // Final payable = Net merchandise + shipping
    // Discount never covers delivery charges; shipping remains payable.
    const netMerchandisePaise = Math.max(0, subtotalPaise - discountPaise);
    const totalPricePaise = netMerchandisePaise + shippingChargePaise;

    // 8.4 Server-side GST (inclusive) following existing Marshans tax profile & composite shipping rules
    let taxAmountPaise = 0;
    let cgstAmountPaise = 0;
    let sgstAmountPaise = 0;
    let igstAmountPaise = 0;

    try {
      const taxProfile = await taxProfileService.getTaxProfile(2, { db: connection });
      if (taxProfile && taxProfile.gst_enabled && taxProfile.default_gst_rate > 0) {
        const orderTax = taxCore.computeOrderTax({
          lines: preparedItems.map((item, idx) => ({
            key: idx,
            gross: item.lineTotalPaise,
            rate: taxProfile.default_gst_rate,
            hsn: null
          })),
          discount: discountPaise,
          shipping: shippingChargePaise,
          gstEnabled: true,
          defaultRate: taxProfile.default_gst_rate,
          sellerState: taxProfile.seller_state_code,
          customerState: state.trim()
        });

        taxAmountPaise = orderTax.totals.tax || 0;
        cgstAmountPaise = orderTax.totals.cgst || 0;
        sgstAmountPaise = orderTax.totals.sgst || 0;
        igstAmountPaise = orderTax.totals.igst || 0;
      }
    } catch (taxErr) {
      console.warn('[CustomForgeService] Tax profile calculation fallback:', taxErr.message);
    }

    // 10. Generate collision-safe unique order number
    const orderNumber = await generateUniqueOrderNumber(connection);

    // 11. Prepare shipping address snapshot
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

    const cfConsent = whatsappConsentService.parseCheckoutConsent({
      payload: orderPayload,
      expectedSource: 'store2_custom_forge',
      buyerPhone,
      recipientPhone: cleanPhone
    });

    // 12. Insert into custom_forge_orders (Aggregate Order Header)
    // Check if optional columns (coupon_code, discount_total, discount_amount, whatsapp consent) exist
    let hasCfCouponCodeCol = false;
    let hasCfDiscountTotalCol = false;
    let hasCfSubsidyCols = false;
    let hasCfConsentCols = false;
    let discountColName = 'discount_total';
    try {
      const [cfCols] = await connection.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders'"
      );
      const colNames = (cfCols || []).map(c => c.COLUMN_NAME.toLowerCase());
      hasCfCouponCodeCol = colNames.includes('coupon_code');
      hasCfSubsidyCols = colNames.includes('actual_shipping_cost') && colNames.includes('shipping_subsidy');
      hasCfConsentCols = colNames.includes('whatsapp_opt_in') && colNames.includes('whatsapp_consent_at') && colNames.includes('whatsapp_consent_phone');
      if (colNames.includes('discount_total')) {
        hasCfDiscountTotalCol = true;
        discountColName = 'discount_total';
      } else if (colNames.includes('discount_amount')) {
        hasCfDiscountTotalCol = true;
        discountColName = 'discount_amount';
      }
    } catch (_) {}

    const cfColumns = [
      'store_id', 'order_number', 'customer_id', 'customer_email', 'customer_name', 'customer_phone',
      'shipping_address', 'shipping_charge', 'subtotal', 'tax_amount', 'cgst_amount', 'sgst_amount', 'igst_amount',
      'total_price', 'payment_method', 'payment_status', 'production_status', 'customer_notes'
    ];
    const cfPlaceholders = ['2', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', "'ONLINE'", "'pending'", "'order_placed'", '?'];
    const cfParams = [
      orderNumber,
      customerId,
      buyerEmail,
      buyerName,
      buyerPhone,
      JSON.stringify(shippingSnapshot),
      shippingChargePaise,
      subtotalPaise,
      taxAmountPaise,
      cgstAmountPaise,
      sgstAmountPaise,
      igstAmountPaise,
      totalPricePaise,
      customer_notes ? String(customer_notes).trim() : null
    ];

    if (hasCfCouponCodeCol) {
      cfColumns.push('coupon_code');
      cfPlaceholders.push('?');
      cfParams.push(validatedCoupon ? validatedCoupon.code : null);
    }

    if (hasCfDiscountTotalCol) {
      cfColumns.push(discountColName);
      cfPlaceholders.push('?');
      cfParams.push(discountPaise);
    }

    if (hasCfSubsidyCols) {
      cfColumns.push('actual_shipping_cost', 'actual_cod_cost', 'shipping_subsidy');
      cfPlaceholders.push('?', '0', '?');
      cfParams.push(actualShippingCostPaise, shippingSubsidyPaise);
    }

    if (hasCfConsentCols && cfConsent.present) {
      cfColumns.push(
        'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
        'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
      );
      cfPlaceholders.push('?', '?', '?', '?', '?', '?');
      cfParams.push(
        cfConsent.order_updates_granted ? 1 : 0,
        cfConsent.feedback_granted ? 1 : 0,
        cfConsent.bound_phone || null,
        cfConsent.consent_at || null,
        cfConsent.consent_source || null,
        cfConsent.wording_version || null
      );
    }

    const [orderRes] = await connection.execute(
      `INSERT INTO custom_forge_orders (${cfColumns.join(', ')}) VALUES (${cfPlaceholders.join(', ')})`,
      cfParams
    );
    const orderId = orderRes.insertId;

    if (cfConsent.present) {
      await whatsappConsentService.persistOrderConsentEvents({
        connection,
        storeId: 2,
        customerId,
        orderId,
        isCustomForge: true,
        consent: cfConsent
      });
    }

    // 13. Insert all items into custom_forge_order_items and customizations
    for (const item of preparedItems) {
      const [itemRes] = await connection.execute(
        `INSERT INTO custom_forge_order_items (
           order_id, product_id, variant_id, product_name_snapshot, variant_sku_snapshot,
           size_label_snapshot, height_mm_snapshot, unit_price, quantity, total_price
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          item.variant.product_id,
          item.variant.id,
          item.variant.product_name,
          item.variant.variant_sku,
          item.variant.size_label,
          item.variant.height_mm,
          item.unitPricePaise,
          item.quantity,
          item.lineTotalPaise
        ]
      );
      const orderItemId = itemRes.insertId;

      const hasSecondCols = await checkSecondPersonColumnsExist(connection);
      if (hasSecondCols) {
        await connection.execute(
          `INSERT INTO custom_forge_order_customizations (
             order_item_id, custom_mode_enabled, customer_name, customer_designation,
             second_customer_name, second_customer_designation,
             nameplate_material, verification_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [
            orderItemId,
            item.validatedCustomization.custom_mode_enabled,
            item.validatedCustomization.customer_name,
            item.validatedCustomization.customer_designation,
            item.validatedCustomization.second_customer_name || null,
            item.validatedCustomization.second_customer_designation || null,
            item.validatedCustomization.nameplate_material
          ]
        );
      } else {
        await connection.execute(
          `INSERT INTO custom_forge_order_customizations (
             order_item_id, custom_mode_enabled, customer_name, customer_designation, nameplate_material, verification_status
           ) VALUES (?, ?, ?, ?, ?, 'pending')`,
          [
            orderItemId,
            item.validatedCustomization.custom_mode_enabled,
            item.validatedCustomization.customer_name,
            item.validatedCustomization.customer_designation,
            item.validatedCustomization.nameplate_material
          ]
        );
      }
    }

    // 14. Record coupon usage reservation if coupon applied
    if (validatedCoupon) {
      let hasUsageStatusCol = false;
      try {
        const [usageCols] = await connection.execute(
          "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'coupon_usage' AND COLUMN_NAME = 'status'"
        );
        hasUsageStatusCol = usageCols && usageCols.length > 0;
      } catch (_) {}

      try {
        if (hasUsageStatusCol) {
          await connection.execute(
            'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount, status, reserved_at) VALUES (?, ?, ?, ?, "reserved", NOW())',
            [validatedCoupon.id, orderId, customerId, discountPaise]
          );
        } else {
          await connection.execute(
            'INSERT INTO coupon_usage (coupon_id, order_id, customer_id, discount_amount) VALUES (?, ?, ?, ?)',
            [validatedCoupon.id, orderId, customerId, discountPaise]
          );
        }
      } catch (cuErr) {
        console.warn('[Custom Forge coupon_usage reservation warning]', cuErr.message);
      }
    }

    // 15. Record initial status history transition
    await connection.execute(
      `INSERT INTO custom_forge_order_status_history (
         order_id, previous_status, new_status, changed_by, note
       ) VALUES (?, NULL, 'order_placed', 'Customer', 'Custom Forge order placed via storefront')`,
      [orderId]
    );

    await connection.commit();

    const createdOrder = await getCustomForgeOrderByIdInternal(orderId, connection);

    // Asynchronously dispatch WhatsApp order confirmation for Custom Forge if paid (non-blocking)
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      whatsappNotificationService.notifyOrderConfirmation({
        order: createdOrder,
        orderId,
        storeId: 2,
        isCustomForge: true
      }).catch((waErr) => console.warn(`[WhatsApp CF Order Error] Order ${orderId}:`, waErr.message));
    } catch (err) {
      console.warn(`[WhatsApp CF Init Error] Order ${orderId}:`, err.message);
    }

    // Asynchronously dispatch Store 2 admin FCM alert (idempotent; paid or confirmed COD only)
    try {
      const adminPushService = require('./adminPushService');
      adminPushService.notifyNewMarshansOrder({
        order: createdOrder,
        orderId,
        storeId: 2,
        isCustomForge: true
      }).catch((pErr) => console.warn(`[AdminPush CF Order Error] Order ${orderId}:`, pErr.message));
    } catch (_) {}

    return createdOrder;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Internal Order Retrieval Helper
 */
const getCustomForgeOrderByIdInternal = async (orderId, connection = pool) => {
  const opsCols = await checkCustomForgeOpsCols(connection);
  const opsSql = buildCfOpsSelectSql('o', opsCols);
  const [orders] = await connection.execute(
    `SELECT o.id, o.store_id, o.order_number, o.customer_id, o.customer_email, o.customer_name, o.customer_phone,
            o.shipping_address, o.shipping_charge, o.subtotal, o.tax_amount, o.cgst_amount, o.sgst_amount, o.igst_amount,
            o.total_price, o.payment_method, o.payment_status, o.production_status, o.customer_notes, o.admin_notes,
            o.gateway_order_id, ${opsSql}, o.created_at, o.updated_at
     FROM custom_forge_orders o
     WHERE o.id = ? AND o.store_id = 2
     LIMIT 1`,
    [orderId]
  );

  if (!orders || orders.length === 0) {
    return null;
  }

  const order = orders[0];

  const hasSecondCols = await checkSecondPersonColumnsExist(connection);
  const secondColsSql = hasSecondCols
    ? 'oc.second_customer_name, oc.second_customer_designation,'
    : 'NULL AS second_customer_name, NULL AS second_customer_designation,';

  const [items] = await connection.execute(
    `SELECT oi.id, oi.order_id, oi.product_id, oi.variant_id, oi.product_name_snapshot,
            oi.variant_sku_snapshot, oi.size_label_snapshot, oi.height_mm_snapshot,
            oi.unit_price, oi.quantity, oi.total_price,
            p.hero_image_url,
            oc.custom_mode_enabled, oc.customer_name AS engraved_name,
            oc.customer_designation AS engraved_designation,
            ${secondColsSql}
            oc.nameplate_material,
            oc.verification_status
     FROM custom_forge_order_items oi
     LEFT JOIN custom_forge_products p ON oi.product_id = p.id
     LEFT JOIN custom_forge_order_customizations oc ON oc.order_item_id = oi.id
     WHERE oi.order_id = ?`,
    [order.id]
  );

  const [history] = await connection.execute(
    `SELECT id, order_id, previous_status, new_status, changed_by, note, created_at
     FROM custom_forge_order_status_history
     WHERE order_id = ?
     ORDER BY created_at ASC, id ASC`,
    [order.id]
  );

  let parsedAddress = order.shipping_address;
  if (typeof parsedAddress === 'string') {
    try {
      parsedAddress = JSON.parse(parsedAddress);
    } catch (_) {}
  }
  if (typeof parsedAddress === 'string') {
    try {
      parsedAddress = JSON.parse(parsedAddress);
    } catch (_) {}
  }

  const resolvedCustName = order.customer_name || (parsedAddress && typeof parsedAddress === 'object' && parsedAddress.name) || 'Customer';
  const resolvedCustEmail = order.customer_email || (parsedAddress && typeof parsedAddress === 'object' && parsedAddress.email) || '';
  const resolvedCustPhone = order.customer_phone || (parsedAddress && typeof parsedAddress === 'object' && parsedAddress.phone) || '';

  let couponCode = order.coupon_code || null;
  let discountTotal = order.discount_total !== undefined ? order.discount_total : (order.discount_amount !== undefined ? order.discount_amount : 0);
  if (!discountTotal && order.subtotal && order.total_price) {
    const rawDisc = (parseInt(order.subtotal, 10) + parseInt(order.shipping_charge || 0, 10)) - parseInt(order.total_price, 10);
    if (rawDisc > 0) discountTotal = rawDisc;
  }
  try {
    const [uRows] = await connection.execute(
      'SELECT c.code, cu.discount_amount FROM coupon_usage cu JOIN coupons c ON cu.coupon_id = c.id WHERE cu.order_id = ? LIMIT 1',
      [order.id]
    );
    if (uRows && uRows.length > 0) {
      if (!couponCode) couponCode = uRows[0].code;
      if (!discountTotal && uRows[0].discount_amount) discountTotal = uRows[0].discount_amount;
    }
  } catch (_) {}

  return {
    ...order,
    customer_name: resolvedCustName,
    customer_email: resolvedCustEmail,
    customer_phone: resolvedCustPhone,
    coupon_code: couponCode,
    discount_total: discountTotal,
    discount_total_rupees: Math.round(Number(discountTotal || 0) / 100),
    shipping_address: parsedAddress,
    subtotal_rupees: Math.round(Number(order.subtotal) / 100),
    shipping_charge_rupees: Math.round(Number(order.shipping_charge) / 100),
    cod_fee: Number(order.cod_fee || 0),
    cod_fee_rupees: Math.round(Number(order.cod_fee || 0) / 100),
    total_price_rupees: Math.round(Number(order.total_price) / 100),
    refund_id: order.refund_id || null,
    refund_amount: Number(order.refund_amount || 0),
    refund_amount_rupees: Math.round(Number(order.refund_amount || 0) / 100),
    refund_status: order.refund_status || null,
    refunded_at: order.refunded_at || null,
    awb_code: order.awb_code || order.tracking_no || null,
    tracking_no: order.awb_code || order.tracking_no || null,
    courier_name: order.courier_name || order.courier || null,
    courier: order.courier_name || order.courier || null,
    shiprocket_order_id: order.shiprocket_order_id || null,
    shiprocket_shipment_id: order.shiprocket_shipment_id || null,
    shiprocket_status: order.shiprocket_status || null,
    pickup_status: order.pickup_status || null,
    pickup_scheduled_date: order.pickup_scheduled_date || order.ship_date || null,
    pickup_token_number: order.pickup_token_number || null,
    label_url: order.label_url || null,
    manifest_url: order.manifest_url || null,
    is_custom_forge: true,
    items: items.map(it => {
      const resolvedImage = resolveCustomForgeProductImage(it, it.hero_image_url);
      return {
        ...it,
        hero_image_url: resolvedImage,
        img: resolvedImage,
        product_image: resolvedImage,
        unit_price_rupees: Math.round(Number(it.unit_price) / 100),
        total_price_rupees: Math.round(Number(it.total_price) / 100),
        customization: it.custom_mode_enabled ? {
          name: it.engraved_name,
          designation: it.engraved_designation,
          second_name: it.second_customer_name || null,
          second_designation: it.second_customer_designation || null,
          material: it.nameplate_material,
          status: it.verification_status
        } : null
      };
    }),
    status_history: history
  };
};

/**
 * Customer Order Lookup by ID with Strict Ownership Verification
 * GET /api/custom-forge/orders/:id
 */
const getCustomerOrderById = async (orderId, firebaseUser) => {
  if (!firebaseUser || !firebaseUser.uid) {
    const err = new Error('Authentication required.');
    err.statusCode = 401;
    throw err;
  }

  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    const err = new Error('Custom Forge system is not yet initialized.');
    err.statusCode = 503;
    throw err;
  }

  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;

  const [orders] = await pool.execute(
    `SELECT o.id, o.customer_id, o.customer_email, o.shipping_address
     FROM custom_forge_orders o
     WHERE (o.id = ? OR o.order_number = ?) AND o.store_id = 2
     LIMIT 1`,
    [isNumeric ? numId : 0, String(orderId).trim()]
  );

  if (!orders || orders.length === 0) {
    const err = new Error('Custom Forge order not found.');
    err.statusCode = 404;
    throw err;
  }

  const orderMeta = orders[0];
  let shipAddr = orderMeta.shipping_address;
  if (typeof shipAddr === 'string') {
    try { shipAddr = JSON.parse(shipAddr); } catch (_) {}
  }
  const shipEmail = shipAddr && shipAddr.email ? String(shipAddr.email).toLowerCase().trim() : '';

  // Verify ownership across linked candidate profiles and verified email
  const [userRows] = await pool.execute(
    'SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1',
    [firebaseUser.uid]
  );
  const user = userRows && userRows.length > 0 ? userRows[0] : null;

  let candidateUserIds = user ? [Number(user.id)] : [];
  const effectiveEmail = String(firebaseUser.email || (user ? user.email : '') || '').toLowerCase().trim();

  if (effectiveEmail) {
    try {
      const [emailRows] = await pool.execute(
        'SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?)',
        [effectiveEmail]
      );
      if (emailRows && emailRows.length > 0) {
        for (const r of emailRows) {
          const numId = Number(r.id);
          if (!candidateUserIds.includes(numId)) candidateUserIds.push(numId);
        }
      }
    } catch (_) {}
  }

  const isOwner = (orderMeta.customer_id && candidateUserIds.includes(Number(orderMeta.customer_id))) ||
                  (orderMeta.customer_email && effectiveEmail && orderMeta.customer_email.toLowerCase().trim() === effectiveEmail) ||
                  (shipEmail && effectiveEmail && shipEmail === effectiveEmail);

  if (!isOwner) {
    const err = new Error('Access denied: You do not have permission to view this Custom Forge order.');
    err.statusCode = 403;
    throw err;
  }

  return getCustomForgeOrderByIdInternal(orderMeta.id);
};

/**
 * Admin: Get Custom Forge Orders List with Pagination & Filters
 * GET /api/admin/custom-forge/orders
 */
const getAdminCustomForgeOrders = async ({
  status,
  search,
  limit = 50,
  offset = 0
} = {}) => {
  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    return {
      orders: [],
      pagination: { total: 0, limit: 50, offset: 0, returned: 0 },
      is_initialized: false
    };
  }

  const conditions = ['o.store_id = 2'];
  const params = [];

  if (status && status !== 'ALL' && String(status).trim()) {
    conditions.push('o.production_status = ?');
    params.push(String(status).trim().toLowerCase());
  }

  if (search && String(search).trim()) {
    const term = `%${String(search).trim()}%`;
    conditions.push('(o.order_number LIKE ? OR o.customer_name LIKE ? OR o.customer_email LIKE ? OR o.customer_phone LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.phone")), "") LIKE ? OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.shipping_address, "$.name")), "") LIKE ?)');
    params.push(term, term, term, term, term, term);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

  const [countRows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM custom_forge_orders o ${whereClause}`,
    params
  );
  const total = countRows[0].total || 0;

  const hasSecondCols = await checkSecondPersonColumnsExist(pool);
  const secondColsSql = hasSecondCols
    ? 'oc.second_customer_name, oc.second_customer_designation,'
    : 'NULL AS second_customer_name, NULL AS second_customer_designation,';

  const opsCols = await checkCustomForgeOpsCols(pool);
  const opsSql = buildCfOpsSelectSql('o', opsCols);
  const query = `
    SELECT
      o.id, o.store_id, o.order_number, o.customer_name, o.customer_email, o.customer_phone,
      o.shipping_address, o.payment_method, o.subtotal, o.shipping_charge,
      o.total_price, o.payment_status, o.production_status, o.created_at,
      ${opsSql},
      oi.size_label_snapshot, oi.variant_sku_snapshot,
      oc.custom_mode_enabled, oc.customer_name AS engraved_name,
      oc.customer_designation AS engraved_designation,
      ${secondColsSql}
      oc.nameplate_material
    FROM custom_forge_orders o
    LEFT JOIN custom_forge_order_items oi ON oi.order_id = o.id
    LEFT JOIN custom_forge_order_customizations oc ON oc.order_item_id = oi.id
    ${whereClause}
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await pool.execute(query, [...params, parsedLimit, parsedOffset]);

  return {
    orders: rows.map(r => {
      let parsedAddr = r.shipping_address;
      if (typeof parsedAddr === 'string') {
        try { parsedAddr = JSON.parse(parsedAddr); } catch (_) {}
      }
      if (typeof parsedAddr === 'string') {
        try { parsedAddr = JSON.parse(parsedAddr); } catch (_) {}
      }
      return {
        ...r,
        shipping_address: parsedAddr,
        customer_name: r.customer_name || (parsedAddr && parsedAddr.name) || 'Customer',
        customer_email: r.customer_email || (parsedAddr && parsedAddr.email) || '',
        customer_phone: r.customer_phone || (parsedAddr && parsedAddr.phone) || '',
        cod_fee: Number(r.cod_fee || 0),
        cod_fee_rupees: Math.round(Number(r.cod_fee || 0) / 100),
        shipping_charge_rupees: Math.round(Number(r.shipping_charge || 0) / 100),
        refund_amount_rupees: Math.round(Number(r.refund_amount || 0) / 100),
        awb_code: r.awb_code || r.tracking_no || null,
        courier_name: r.courier_name || r.courier || null,
        total_price_rupees: Math.round(Number(r.total_price) / 100),
        customization: r.custom_mode_enabled ? {
          name: r.engraved_name,
          designation: r.engraved_designation,
          second_name: r.second_customer_name || null,
          second_designation: r.second_customer_designation || null,
          material: r.nameplate_material
        } : null
      };
    }),
    pagination: {
      total,
      limit: parsedLimit,
      offset: parsedOffset,
      returned: rows.length
    },
    is_initialized: true
  };
};

/**
 * Admin: Get Custom Forge Order Detail by ID
 * GET /api/admin/custom-forge/orders/:id
 */
const getAdminCustomForgeOrderById = async (orderId) => {
  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    const err = new Error('Custom Forge system database tables are not yet created.');
    err.statusCode = 503;
    throw err;
  }

  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;

  const [orders] = await pool.execute(
    'SELECT id FROM custom_forge_orders WHERE (id = ? OR order_number = ?) AND store_id = 2 LIMIT 1',
    [isNumeric ? numId : 0, String(orderId).trim()]
  );

  if (!orders || orders.length === 0) {
    return null;
  }

  return getCustomForgeOrderByIdInternal(orders[0].id);
};

/**
 * Admin: Update Custom Forge Production Status
 * PATCH /api/admin/custom-forge/orders/:id/status
 */
const updateCustomForgeOrderStatus = async (orderId, { status, note } = {}, adminActor = {}) => {
  if (!status || !ALLOWED_PRODUCTION_STATUSES.includes(String(status).trim().toLowerCase())) {
    const err = new Error(`Invalid Custom Forge status. Allowed values: ${ALLOWED_PRODUCTION_STATUSES.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }

  const cleanStatus = String(status).trim().toLowerCase();
  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    const err = new Error('Custom Forge database tables are pending creation.');
    err.statusCode = 503;
    throw err;
  }

  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [orders] = await connection.execute(
      'SELECT id, production_status, payment_status, payment_method FROM custom_forge_orders WHERE (id = ? OR order_number = ?) AND store_id = 2 LIMIT 1 FOR UPDATE',
      [isNumeric ? numId : 0, String(orderId).trim()]
    );

    if (!orders || orders.length === 0) {
      const err = new Error('Custom Forge order not found.');
      err.statusCode = 404;
      throw err;
    }

    const order = orders[0];
    const previousStatus = order.production_status;

    if (previousStatus === cleanStatus) {
      await connection.rollback();
      return getCustomForgeOrderByIdInternal(order.id, connection);
    }

    // STRICT PAYMENT-TO-PRODUCTION ENFORCEMENT:
    // Any production or fulfillment stage requires verified paid status OR confirmed COD.
    // Unpaid online orders (pending, failed, refunded) CANNOT enter production.
    const PRODUCTION_STAGES = [
      '3d_printing',
      'post_processing',
      'nameplate_fabrication',
      'quality_check',
      'ready_to_ship',
      'shipped',
      'delivered'
    ];

    const isConfirmedCod = String(order.payment_method || '').toUpperCase() === 'COD' && order.payment_status !== 'failed' && order.payment_status !== 'refunded';
    if (PRODUCTION_STAGES.includes(cleanStatus)) {
      if (order.payment_status !== 'paid' && !isConfirmedCod) {
        const err = new Error(
          `Cannot advance unpaid Custom Forge order to '${cleanStatus}'. Current payment status is '${order.payment_status}'. Only paid or confirmed COD orders can enter production.`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    // Update production status. Notice payment_status is untouched — cancellation NEVER marks an unpaid order as paid.
    await connection.execute(
      'UPDATE custom_forge_orders SET production_status = ?, updated_at = NOW() WHERE id = ?',
      [cleanStatus, order.id]
    );

    // Record transition audit history
    const actorName = adminActor.email || adminActor.name || (adminActor.role ? `Admin (${adminActor.role})` : 'Admin');
    await connection.execute(
      `INSERT INTO custom_forge_order_status_history (
         order_id, previous_status, new_status, changed_by, note
       ) VALUES (?, ?, ?, ?, ?)`,
      [order.id, previousStatus, cleanStatus, actorName, note ? String(note).trim() : null]
    );

    await connection.commit();
    const updatedOrder = await getCustomForgeOrderByIdInternal(order.id, connection);

    // Sync Custom Forge order to Shiprocket when Admin advances to ready_to_ship or shipped
    if (cleanStatus === 'ready_to_ship' || cleanStatus === 'shipped') {
      try {
        const magicCheckoutService = require('./magicCheckoutService');
        magicCheckoutService.syncOrderToShiprocket({
          orderId: order.id,
          isCustomForge: true,
          forceDispatch: true
        }).catch(() => {});
      } catch (_) {}
    }

    // Asynchronously dispatch WhatsApp lifecycle notifications for Store 2 Custom Forge
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      if (cleanStatus === 'shipped') {
        whatsappNotificationService.notifyShippingUpdate({
          order: updatedOrder,
          orderId: order.id,
          storeId: 2,
          isCustomForge: true
        }).catch((waErr) => console.warn(`[WhatsApp CF Shipping Error] Order ${order.id}:`, waErr.message));
      } else if (cleanStatus === 'delivered') {
        whatsappNotificationService.notifyOrderDelivered({
          order: updatedOrder,
          orderId: order.id,
          storeId: 2,
          isCustomForge: true
        }).catch((waErr) => console.warn(`[WhatsApp CF Delivered Error] Order ${order.id}:`, waErr.message));
      }
    } catch (err) {
      console.warn(`[WhatsApp CF Status Init Error] Order ${order.id}:`, err.message);
    }

    return updatedOrder;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Record Successful Payment for a Custom Forge Order
 * Called when Razorpay signature is cryptographically verified
 */
const recordCustomForgePaymentSuccess = async ({
  orderId,
  gatewayOrderId,
  gatewayPaymentId,
  gatewaySignature,
  amountPaise,
  method = 'card',
  actor = 'Gateway Verification'
}) => {
  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [orders] = await connection.execute(
      'SELECT id, order_number, total_price, payment_status FROM custom_forge_orders WHERE (id = ? OR order_number = ?) AND store_id = 2 LIMIT 1 FOR UPDATE',
      [isNumeric ? numId : 0, String(orderId).trim()]
    );

    if (!orders || orders.length === 0) {
      const err = new Error('Custom Forge order not found for payment recording.');
      err.statusCode = 404;
      throw err;
    }

    const order = orders[0];

    // Idempotent early exit: If already marked paid, avoid duplicate ledger writes or history transitions
    if (order.payment_status === 'paid') {
      await connection.rollback();
      return getCustomForgeOrderByIdInternal(order.id);
    }

    // Record in custom_forge_payments ledger
    await connection.execute(
      `INSERT INTO custom_forge_payments (
         order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature, amount, currency, status, method
       ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'captured', ?)`,
      [
        order.id,
        gatewayOrderId,
        gatewayPaymentId,
        gatewaySignature,
        amountPaise || order.total_price,
        method
      ]
    );

    // Update order payment status
    await connection.execute(
      'UPDATE custom_forge_orders SET payment_status = "paid", gateway_order_id = ?, updated_at = NOW() WHERE id = ?',
      [gatewayOrderId, order.id]
    );

    // Promote reserved coupon to consumed and increment coupon usage count
    try {
      const [usageRows] = await connection.execute(
        "SELECT id, coupon_id FROM coupon_usage WHERE order_id = ? AND status = 'reserved' FOR UPDATE",
        [order.id]
      );
      if (usageRows && usageRows.length > 0) {
        await connection.execute(
          "UPDATE coupon_usage SET status = 'consumed' WHERE order_id = ? AND status = 'reserved'",
          [order.id]
        );
        for (const row of usageRows) {
          await connection.execute(
            'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?',
            [row.coupon_id]
          );
        }
      }
    } catch (_) {}

    // Record audit history note
    await connection.execute(
      `INSERT INTO custom_forge_order_status_history (
         order_id, previous_status, new_status, changed_by, note
       ) VALUES (?, 'order_placed', 'order_placed', ?, ?)`,
      [
        order.id,
        actor,
        `Payment verified & captured via Razorpay (${gatewayPaymentId || gatewayOrderId}). Order authorized for production.`
      ]
    );

    await connection.commit();
    const updatedOrder = await getCustomForgeOrderByIdInternal(order.id, connection);

    // Asynchronously dispatch WhatsApp order confirmation for Store 2 Custom Forge verified payment
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      whatsappNotificationService.notifyOrderConfirmation({
        order: updatedOrder,
        orderId: order.id,
        storeId: 2,
        isCustomForge: true,
        paymentUpdated: true
      }).catch((waErr) => console.warn(`[WhatsApp CF Payment Confirm Error] Order ${order.id}:`, waErr.message));
    } catch (err) {
      console.warn(`[WhatsApp CF Payment Confirm Init Error] Order ${order.id}:`, err.message);
    }

    // Asynchronously dispatch Store 2 admin FCM alert (idempotent; verified paid)
    try {
      const adminPushService = require('./adminPushService');
      adminPushService.notifyNewMarshansOrder({
        order: updatedOrder,
        orderId: order.id,
        storeId: 2,
        isCustomForge: true,
        paymentStatus: 'paid'
      }).catch((pErr) => console.warn(`[AdminPush CF Payment Error] Order ${order.id}:`, pErr.message));
    } catch (_) {}

    return updatedOrder;
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

/**
 * Admin: Get Count and IDs of Paid or Confirmed COD, Unacknowledged Custom Forge Orders
 * Strict isolation: Store 2 only. Includes verified paid orders AND confirmed COD orders
 * (excludes failed/refunded/cancelled unpaid orders).
 * Unacknowledged = no status history record with note = 'ORDER_ACKNOWLEDGED'.
 * Exposes zero customer PII.
 */
const getUnreadCustomForgeOrdersCount = async (requestStoreId = 2) => {
  const activeStoreId = parseInt(requestStoreId, 10);
  if (activeStoreId !== 2) {
    const err = new Error('Custom Forge ordering is exclusively supported for Store 2 (THE MARSHANS).');
    err.statusCode = 403;
    throw err;
  }

  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    return { unread_count: 0, order_ids: [] };
  }

  const [rows] = await pool.execute(`
    SELECT o.id
    FROM custom_forge_orders o
    WHERE o.store_id = 2
      AND (
        o.payment_status = 'paid'
        OR (UPPER(o.payment_method) = 'COD' AND o.payment_status NOT IN ('failed', 'refunded', 'cancelled'))
      )
      AND o.production_status = 'order_placed'
      AND NOT EXISTS (
        SELECT 1
        FROM custom_forge_order_status_history h
        WHERE h.order_id = o.id
          AND h.note = 'ORDER_ACKNOWLEDGED'
      )
    ORDER BY o.id ASC
  `);

  const orderIds = (rows || []).map(r => r.id);
  return {
    unread_count: orderIds.length,
    order_ids: orderIds
  };
};

/**
 * Admin: Acknowledge Paid or Confirmed COD Custom Forge Orders
 * Creates an explicit ORDER_ACKNOWLEDGED marker in custom_forge_order_status_history.
 * Safe against duplicates: only acknowledges orders not already marked ORDER_ACKNOWLEDGED.
 */
const acknowledgeCustomForgeOrders = async (orderIds = [], adminActor = {}, requestStoreId = 2) => {
  const activeStoreId = parseInt(requestStoreId, 10);
  if (activeStoreId !== 2) {
    const err = new Error('Custom Forge ordering is exclusively supported for Store 2 (THE MARSHANS).');
    err.statusCode = 403;
    throw err;
  }

  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    return { acknowledged_count: 0, acknowledged_ids: [] };
  }

  const cleanIds = orderIds
    .map(id => parseInt(id, 10))
    .filter(id => !isNaN(id) && id > 0);

  if (cleanIds.length === 0) {
    return { acknowledged_count: 0, acknowledged_ids: [] };
  }

  const tablesExist = await checkCustomForgeTablesExist();
  if (!tablesExist) {
    return { acknowledged_count: 0, acknowledged_ids: [] };
  }

  const actorName = adminActor.email || adminActor.name || (adminActor.role ? `Admin (${adminActor.role})` : 'Admin');

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const placeholders = cleanIds.map(() => '?').join(', ');
    const [ordersToAcknowledge] = await connection.execute(`
      SELECT o.id, o.production_status
      FROM custom_forge_orders o
      WHERE o.id IN (${placeholders})
        AND o.store_id = 2
        AND (
          o.payment_status = 'paid'
          OR (UPPER(o.payment_method) = 'COD' AND o.payment_status NOT IN ('failed', 'refunded', 'cancelled'))
        )
        AND o.production_status = 'order_placed'
        AND NOT EXISTS (
          SELECT 1
          FROM custom_forge_order_status_history h
          WHERE h.order_id = o.id
            AND h.note = 'ORDER_ACKNOWLEDGED'
        )
      FOR UPDATE
    `, cleanIds);

    const acknowledgedIds = [];
    for (const ord of ordersToAcknowledge) {
      await connection.execute(`
        INSERT INTO custom_forge_order_status_history (
          order_id, previous_status, new_status, changed_by, note
        ) VALUES (?, ?, ?, ?, ?)
      `, [ord.id, ord.production_status, ord.production_status, actorName, 'ORDER_ACKNOWLEDGED']);
      acknowledgedIds.push(ord.id);
    }

    await connection.commit();

    return {
      acknowledged_count: acknowledgedIds.length,
      acknowledged_ids: acknowledgedIds
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = {
  LADY_JUSTICE_CUSTOMIZATION_PRICING,
  ALLOWED_NAMEPLATE_MATERIALS,
  ALLOWED_PRODUCTION_STATUSES,
  FALLBACK_LADY_JUSTICE,
  resolveCustomForgeProductImage,
  validateCustomization,
  generateUniqueOrderNumber,
  getLadyJusticeProduct,
  createCustomForgeOrder,
  getCustomerOrderById,
  getAdminCustomForgeOrders,
  getAdminCustomForgeOrderById,
  updateCustomForgeOrderStatus,
  recordCustomForgePaymentSuccess,
  checkCustomForgeTablesExist,
  getCustomForgeOrderByIdInternal,
  getUnreadCustomForgeOrdersCount,
  acknowledgeCustomForgeOrders,
  updateLadyJusticeVariantPrices
};
