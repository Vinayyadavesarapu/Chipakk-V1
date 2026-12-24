/**
 * Marshans Admin Mobile Controller (Store ID 2 ONLY)
 *
 * Mounted behind verifyFirebaseToken -> requireAdmin -> requireAdminSession -> requireStore2Admin.
 * All queries and device registrations are pinned to Store ID 2 server-side.
 * Never trusts client-supplied X-Store-ID headers.
 */

const { pool } = require('../config/database');
const orderService = require('../services/orderService');
const customForgeService = require('../services/customForgeService');
const adminPushService = require('../services/adminPushService');
const { sendSuccess, sendError } = require('../utils/responseHandler');

const STORE_2_ID = 2;

function resolveMediaUrl(rawUrl, isCustomForge = false) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('data:')) {
    return trimmed;
  }
  if (trimmed.startsWith('//')) {
    return `https:${trimmed}`;
  }
  const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (isCustomForge || cleanPath.startsWith('/assets/products/')) {
    const storefrontBase = (process.env.MARSHANS_STOREFRONT_URL || 'https://themarshans.shop').replace(/\/+$/, '');
    return `${storefrontBase}${cleanPath}`;
  }
  const apiHost = (process.env.API_PUBLIC_URL || 'https://api.chipakk.shop').replace(/\/+$/, '').replace(/\/api$/, '');
  return `${apiHost}${cleanPath}`;
}

function normalizeRetailOrder(ord) {
  const isStore2 = parseInt(ord.store_id, 10) === STORE_2_ID;
  const toRupees = (val) => {
    const n = Number(val || 0);
    return isStore2 ? Math.round(n / 100) : n;
  };
  const items = Array.isArray(ord.items) ? ord.items.map(it => {
    let variant = it.variant_options || null;
    if (typeof variant === 'string') {
      try { variant = JSON.parse(variant); } catch (_) {}
    }
    const variantLabel = variant && typeof variant === 'object'
      ? Object.entries(variant).map(([k, v]) => `${k}: ${v}`).join(', ')
      : (variant ? String(variant) : null);

    return {
      id: it.id,
      product_id: it.product_id || null,
      product_name: it.product_name || 'Product',
      sku: it.sku || null,
      variant_options: variant,
      variant_label: variantLabel,
      quantity: Number(it.quantity || 1),
      unit_price_rupees: it.unit_price_rupees !== undefined ? Number(it.unit_price_rupees) : toRupees(it.unit_price),
      total_price_rupees: it.total_price_rupees !== undefined ? Number(it.total_price_rupees) : toRupees(it.total_price),
      image_url: resolveMediaUrl(it.img || it.product_image || it.image_url, false),
      customization: null
    };
  }) : [];

  return {
    feed_id: `retail_${ord.id}`,
    order_id: ord.id,
    order_number: ord.order_number,
    order_kind: 'retail',
    store_id: STORE_2_ID,
    category: 'MARSHANS_RETAIL',
    created_at: ord.created_at,
    updated_at: ord.updated_at || ord.created_at,
    payment: {
      method: ord.payment_method || 'ONLINE',
      status: String(ord.payment_status || 'pending').toLowerCase()
    },
    fulfillment_status: ord.fulfillment_status || 'pending',
    production_status: ord.fulfillment_status || 'pending',
    customer: {
      name: ord.customer_name || ord.shipping_address?.name || 'Customer',
      email: ord.customer_email || ord.shipping_address?.email || null,
      phone: ord.customer_phone || ord.shipping_address?.phone || null
    },
    delivery: ord.shipping_address || null,
    pricing: {
      subtotal_rupees: ord.subtotal_rupees !== undefined ? Number(ord.subtotal_rupees) : toRupees(ord.subtotal),
      discount_total_rupees: ord.discount_total_rupees !== undefined ? Number(ord.discount_total_rupees) : toRupees(ord.discount_total),
      shipping_charge_rupees: ord.shipping_charge_rupees !== undefined ? Number(ord.shipping_charge_rupees) : toRupees(ord.shipping_charge),
      cod_fee_rupees: ord.cod_fee_rupees !== undefined ? Number(ord.cod_fee_rupees) : toRupees(ord.cod_fee),
      total_price_rupees: ord.total_price_rupees !== undefined ? Number(ord.total_price_rupees) : toRupees(ord.total_price)
    },
    shipping: {
      courier_name: ord.courier_name || ord.courier || null,
      awb_code: ord.awb_code || ord.tracking_no || null,
      shiprocket_status: ord.shiprocket_status || null,
      pickup_status: ord.pickup_status || null,
      label_url: ord.label_url || null
    },
    items,
    is_acknowledged: Boolean(ord.is_acknowledged),
    status_history: Array.isArray(ord.status_history) ? ord.status_history : []
  };
}

function normalizeCustomForgeOrder(ord) {
  const items = Array.isArray(ord.items) ? ord.items.map(it => {
    const rawImg = it.image_url || it.product_image || customForgeService.resolveCustomForgeProductImage(it);
    const hasCustom = Boolean(it.custom_mode_enabled || it.customization?.custom_mode_enabled || it.customization?.name);
    return {
      id: it.id,
      product_id: it.product_id || null,
      product_name: it.product_name_snapshot || it.product_name || 'Lady Justice Statue',
      sku: it.variant_sku_snapshot || it.sku || null,
      variant_label: [it.size_label_snapshot || it.size_label, it.height_mm_snapshot ? `${it.height_mm_snapshot}mm` : null].filter(Boolean).join(' • ') || null,
      quantity: Number(it.quantity || 1),
      unit_price_rupees: it.unit_price_rupees !== undefined ? Number(it.unit_price_rupees) : Math.round(Number(it.unit_price || 0) / 100),
      total_price_rupees: it.total_price_rupees !== undefined ? Number(it.total_price_rupees) : Math.round(Number(it.total_price || 0) / 100),
      image_url: resolveMediaUrl(rawImg, true),
      customization: hasCustom ? {
        custom_mode_enabled: true,
        name: it.customization?.customer_name || it.customization?.name || it.engraved_name || null,
        designation: it.customization?.customer_designation || it.customization?.designation || it.engraved_designation || null,
        second_name: it.customization?.second_customer_name || it.customization?.second_name || it.second_customer_name || null,
        second_designation: it.customization?.second_customer_designation || it.customization?.second_designation || it.second_customer_designation || null,
        material: it.customization?.nameplate_material || it.customization?.material || it.nameplate_material || null
      } : null
    };
  }) : (ord.size_label_snapshot || ord.variant_sku_snapshot ? [{
    id: ord.id,
    product_id: null,
    product_name: 'Lady Justice Statue',
    sku: ord.variant_sku_snapshot || null,
    variant_label: ord.size_label_snapshot || null,
    quantity: 1,
    unit_price_rupees: ord.total_price_rupees !== undefined ? Number(ord.total_price_rupees) : Math.round(Number(ord.total_price || 0) / 100),
    total_price_rupees: ord.total_price_rupees !== undefined ? Number(ord.total_price_rupees) : Math.round(Number(ord.total_price || 0) / 100),
    image_url: resolveMediaUrl(customForgeService.resolveCustomForgeProductImage({ sku: ord.variant_sku_snapshot, size_label_snapshot: ord.size_label_snapshot, product_name: 'Lady Justice Statue' }), true),
    customization: ord.customization ? {
      custom_mode_enabled: true,
      name: ord.customization.name || null,
      designation: ord.customization.designation || null,
      second_name: ord.customization.second_name || null,
      second_designation: ord.customization.second_designation || null,
      material: ord.customization.material || null
    } : null
  }] : []);

  return {
    feed_id: `custom_forge_${ord.id}`,
    order_id: ord.id,
    order_number: ord.order_number,
    order_kind: 'custom_forge',
    store_id: STORE_2_ID,
    category: 'MARSHANS_CUSTOM_FORGE',
    created_at: ord.created_at,
    updated_at: ord.updated_at || ord.created_at,
    payment: {
      method: ord.payment_method || 'ONLINE',
      status: String(ord.payment_status || 'pending').toLowerCase()
    },
    fulfillment_status: ord.production_status || 'order_placed',
    production_status: ord.production_status || 'order_placed',
    customer: {
      name: ord.customer_name || ord.shipping_address?.name || 'Customer',
      email: ord.customer_email || ord.shipping_address?.email || null,
      phone: ord.customer_phone || ord.shipping_address?.phone || null
    },
    delivery: ord.shipping_address || null,
    pricing: {
      subtotal_rupees: ord.subtotal_rupees !== undefined ? Number(ord.subtotal_rupees) : Math.round(Number(ord.subtotal || 0) / 100),
      discount_total_rupees: ord.discount_total_rupees !== undefined ? Number(ord.discount_total_rupees) : Math.round(Number(ord.discount_total || 0) / 100),
      shipping_charge_rupees: ord.shipping_charge_rupees !== undefined ? Number(ord.shipping_charge_rupees) : Math.round(Number(ord.shipping_charge || 0) / 100),
      cod_fee_rupees: ord.cod_fee_rupees !== undefined ? Number(ord.cod_fee_rupees) : Math.round(Number(ord.cod_fee || 0) / 100),
      total_price_rupees: ord.total_price_rupees !== undefined ? Number(ord.total_price_rupees) : Math.round(Number(ord.total_price || 0) / 100)
    },
    shipping: {
      courier_name: ord.courier_name || ord.courier || null,
      awb_code: ord.awb_code || ord.tracking_no || null,
      shiprocket_status: ord.shiprocket_status || null,
      pickup_status: ord.pickup_status || null,
      label_url: ord.label_url || null
    },
    items,
    is_acknowledged: Boolean(ord.is_acknowledged),
    status_history: Array.isArray(ord.status_history) ? ord.status_history : []
  };
}

let cachedHasMarshansOrderCol = null;

async function hasMarshansProductIdColumn() {
  if (cachedHasMarshansOrderCol === true) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME = 'marshans_product_id' LIMIT 1"
    );
    const exists = Array.isArray(rows) && rows.length > 0;
    if (exists) cachedHasMarshansOrderCol = true;
    return exists;
  } catch (_) {
    return false;
  }
}

/**
 * Batch load line items + product images for Store 2 retail orders.
 */
async function attachRetailLineItems(retailOrders) {
  if (!Array.isArray(retailOrders) || retailOrders.length === 0) return;
  const ids = retailOrders.map(o => o.order_id).filter(Boolean);
  if (ids.length === 0) return;
  try {
    const hasMarshansCol = await hasMarshansProductIdColumn();
    const placeholders = ids.map(() => '?').join(',');
    const marshansColSelect = hasMarshansCol ? 'oi.marshans_product_id,' : 'NULL AS marshans_product_id,';
    const mpJoinTarget = hasMarshansCol ? 'oi.marshans_product_id' : 'oi.product_id';
    const [rows] = await pool.execute(
      `SELECT oi.id, oi.order_id, oi.product_id, ${marshansColSelect} oi.product_name, oi.sku, oi.variant_options,
              oi.unit_price, oi.quantity, oi.total_price,
              COALESCE(
                (SELECT NULLIF(TRIM(mpi.image_url), '')
                 FROM marshans_product_images mpi
                 WHERE mpi.product_id = ${mpJoinTarget}
                 ORDER BY mpi.is_primary DESC, mpi.sort_order ASC, mpi.id ASC
                 LIMIT 1),
                NULLIF(TRIM(mp.lumo_light_image), ''),
                NULLIF(TRIM(mp.lumo_dark_image), ''),
                (SELECT NULLIF(TRIM(pi.image_url), '')
                 FROM product_images pi
                 WHERE pi.product_id = oi.product_id
                 ORDER BY pi.is_primary DESC, pi.sort_order ASC, pi.id ASC
                 LIMIT 1),
                NULL
              ) AS marshans_image
       FROM order_items oi
       INNER JOIN orders o ON o.id = oi.order_id AND o.store_id = 2
       LEFT JOIN marshans_products mp ON mp.id = ${mpJoinTarget} AND mp.store_id = 2
       WHERE oi.order_id IN (${placeholders})
       ORDER BY oi.id ASC`,
      ids
    );
    const byOrder = {};
    for (const r of rows || []) {
      if (!byOrder[r.order_id]) byOrder[r.order_id] = [];
      let variant = r.variant_options || null;
      if (typeof variant === 'string') {
        try { variant = JSON.parse(variant); } catch (_) {}
      }
      const variantLabel = variant && typeof variant === 'object'
        ? Object.entries(variant).map(([k, v]) => `${k}: ${v}`).join(', ')
        : (variant ? String(variant) : null);
      byOrder[r.order_id].push({
        id: r.id,
        product_id: r.marshans_product_id || r.product_id || null,
        marshans_product_id: r.marshans_product_id || null,
        product_name: r.product_name || 'Product',
        sku: r.sku || null,
        variant_options: variant,
        variant_label: variantLabel,
        quantity: Number(r.quantity || 1),
        unit_price_rupees: Math.round(Number(r.unit_price || 0) / 100),
        total_price_rupees: Math.round(Number(r.total_price || 0) / 100),
        image_url: resolveMediaUrl(r.marshans_image, false),
        customization: null
      });
    }
    for (const o of retailOrders) {
      if (byOrder[o.order_id]) o.items = byOrder[o.order_id];
    }
  } catch (err) {
    console.warn('[MarshansAdmin] Failed attaching retail line items:', err.message);
  }
}

/**
 * Batch load ORDER_ACKNOWLEDGED flags for Store 2 retail & Custom Forge orders.
 */
async function attachAcknowledgementFlags(retailOrders, cfOrders) {
  if (retailOrders.length > 0) {
    try {
      const ids = retailOrders.map(o => o.order_id);
      const placeholders = ids.map(() => '?').join(',');
      const [rows] = await pool.execute(
        `SELECT DISTINCT order_id FROM order_status_history
         WHERE order_id IN (${placeholders}) AND note = 'ORDER_ACKNOWLEDGED'`,
        ids
      );
      const ackSet = new Set((rows || []).map(r => r.order_id));
      for (const o of retailOrders) o.is_acknowledged = ackSet.has(o.order_id);
    } catch (_) {}
  }

  if (cfOrders.length > 0) {
    try {
      const ids = cfOrders.map(o => o.order_id);
      const placeholders = ids.map(() => '?').join(',');
      const [rows] = await pool.execute(
        `SELECT DISTINCT order_id FROM custom_forge_order_status_history
         WHERE order_id IN (${placeholders}) AND note = 'ORDER_ACKNOWLEDGED'`,
        ids
      );
      const ackSet = new Set((rows || []).map(r => r.order_id));
      for (const o of cfOrders) o.is_acknowledged = ackSet.has(o.order_id);
    } catch (_) {}
  }
}

/**
 * GET /api/admin/marshans/orders
 * Unified, authenticated Store ID 2 order list (Retail + Custom Forge).
 */
const getMarshansOrdersHandler = async (req, res, next) => {
  try {
    const { category, search, limit = 100 } = req.query || {};
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200);
    const catFilter = category ? String(category).trim().toUpperCase() : '';

    const wantRetail = !catFilter || catFilter === 'MARSHANS_RETAIL' || catFilter === 'ALL';
    const wantCf = !catFilter || catFilter === 'MARSHANS_CUSTOM_FORGE' || catFilter === 'ALL';

    const [retailRes, cfRes] = await Promise.all([
      wantRetail
        ? orderService.getOrders({ store_id: STORE_2_ID, search, limit: parsedLimit, offset: 0 })
        : Promise.resolve({ orders: [] }),
      wantCf
        ? customForgeService.getAdminCustomForgeOrders({ search, limit: parsedLimit, offset: 0 })
        : Promise.resolve({ orders: [] })
    ]);

    const retailOrders = (retailRes?.orders || []).map(normalizeRetailOrder);
    const cfOrders = (cfRes?.orders || []).map(normalizeCustomForgeOrder);

    await Promise.all([
      attachRetailLineItems(retailOrders),
      attachAcknowledgementFlags(retailOrders, cfOrders)
    ]);

    const combined = [...retailOrders, ...cfOrders].sort((a, b) => {
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    const todayStr = new Date().toISOString().slice(0, 10);
    const stats = {
      today_total: combined.filter(o => o.created_at && new Date(o.created_at).toISOString().slice(0, 10) === todayStr).length,
      all_time_total: combined.length,
      marshans_retail: retailOrders.length,
      marshans_custom_forge: cfOrders.length,
      unacknowledged_alerts: combined.filter(o => !o.is_acknowledged).length,
      paid_count: combined.filter(o => o.payment.status === 'paid').length,
      cod_count: combined.filter(o => String(o.payment.method || '').toUpperCase() === 'COD').length
    };

    return sendSuccess(res, {
      store_id: STORE_2_ID,
      orders: combined,
      stats,
      timestamp: new Date().toISOString()
    }, 'Store 2 orders retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/admin/marshans/orders/:feedId
 * Complete Store ID 2 order detail (retail_<id>, custom_forge_<id>, CF-*, or numeric ID).
 */
const getMarshansOrderByIdHandler = async (req, res, next) => {
  try {
    const rawId = String(req.params.feedId || '').trim();
    if (!rawId) {
      return sendError(res, 'Order identifier is required.', 400);
    }

    let normalized = null;

    if (rawId.startsWith('custom_forge_')) {
      const cfId = rawId.replace('custom_forge_', '').trim();
      const cfOrder = await customForgeService.getAdminCustomForgeOrderById(cfId);
      if (cfOrder) normalized = normalizeCustomForgeOrder(cfOrder);
    } else if (rawId.startsWith('retail_')) {
      const rId = rawId.replace('retail_', '').trim();
      const rOrder = await orderService.getOrderById(rId, STORE_2_ID);
      if (rOrder) normalized = normalizeRetailOrder(rOrder);
    } else if (rawId.startsWith('CF-')) {
      const cfOrder = await customForgeService.getAdminCustomForgeOrderById(rawId);
      if (cfOrder) normalized = normalizeCustomForgeOrder(cfOrder);
    } else {
      const rOrder = await orderService.getOrderById(rawId, STORE_2_ID);
      if (rOrder) {
        normalized = normalizeRetailOrder(rOrder);
      } else {
        const cfOrder = await customForgeService.getAdminCustomForgeOrderById(rawId);
        if (cfOrder) normalized = normalizeCustomForgeOrder(cfOrder);
      }
    }

    if (!normalized) {
      return sendError(res, 'Store 2 order not found.', 404);
    }

    if (normalized.order_kind === 'retail') {
      await attachAcknowledgementFlags([normalized], []);
    } else {
      await attachAcknowledgementFlags([], [normalized]);
    }

    return sendSuccess(res, normalized, 'Store 2 order detail retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /api/admin/marshans/orders/acknowledge
 * Acknowledge Store 2 Retail or Custom Forge orders (supports paid & confirmed COD).
 */
const acknowledgeMarshansOrdersHandler = async (req, res, next) => {
  try {
    const { feed_ids = [] } = req.body || {};
    if (!Array.isArray(feed_ids) || feed_ids.length === 0) {
      return sendError(res, 'feed_ids array is required.', 400);
    }

    const actor = req.admin?.email || 'Marshans Admin App';
    const retailIds = [];
    const cfIds = [];

    for (const fid of feed_ids) {
      if (typeof fid !== 'string') continue;
      const clean = fid.trim();
      if (clean.startsWith('retail_')) {
        const id = parseInt(clean.replace('retail_', ''), 10);
        if (Number.isFinite(id) && id > 0) retailIds.push(id);
      } else if (clean.startsWith('custom_forge_')) {
        const id = parseInt(clean.replace('custom_forge_', ''), 10);
        if (Number.isFinite(id) && id > 0) cfIds.push(id);
      }
    }

    const ackedRetail = [];
    const ackedCf = [];

    if (retailIds.length > 0) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const rId of retailIds) {
          const [ord] = await conn.execute(
            'SELECT id, fulfillment_status FROM orders WHERE id = ? AND store_id = 2 LIMIT 1',
            [rId]
          );
          if (!ord || ord.length === 0) continue;
          const [existing] = await conn.execute(
            'SELECT id FROM order_status_history WHERE order_id = ? AND note = "ORDER_ACKNOWLEDGED" LIMIT 1',
            [rId]
          );
          if (!existing || existing.length === 0) {
            await conn.execute(
              'INSERT INTO order_status_history (order_id, status, changed_by, note) VALUES (?, ?, ?, "ORDER_ACKNOWLEDGED")',
              [rId, ord[0].fulfillment_status || 'pending', actor]
            );
          }
          ackedRetail.push(`retail_${rId}`);
        }
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    }

    if (cfIds.length > 0) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const cId of cfIds) {
          const [ord] = await conn.execute(
            'SELECT id, production_status FROM custom_forge_orders WHERE id = ? AND store_id = 2 LIMIT 1',
            [cId]
          );
          if (!ord || ord.length === 0) continue;
          const [existing] = await conn.execute(
            'SELECT id FROM custom_forge_order_status_history WHERE order_id = ? AND note = "ORDER_ACKNOWLEDGED" LIMIT 1',
            [cId]
          );
          if (!existing || existing.length === 0) {
            const st = ord[0].production_status || 'order_placed';
            await conn.execute(
              'INSERT INTO custom_forge_order_status_history (order_id, previous_status, new_status, changed_by, note) VALUES (?, ?, ?, ?, "ORDER_ACKNOWLEDGED")',
              [cId, st, st, actor]
            );
          }
          ackedCf.push(`custom_forge_${cId}`);
        }
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    }

    return sendSuccess(res, {
      store_id: STORE_2_ID,
      acknowledged_feed_ids: [...ackedRetail, ...ackedCf],
      total_acknowledged: ackedRetail.length + ackedCf.length
    }, 'Store 2 orders acknowledged successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /api/admin/marshans/devices/register
 */
const registerDeviceTokenHandler = async (req, res, next) => {
  try {
    const { fcm_token, platform, device_label, app_version, channel_id } = req.body || {};
    const result = await adminPushService.registerDeviceToken({
      adminId: req.admin.id,
      fcmToken: fcm_token,
      platform: platform || 'android',
      deviceLabel: device_label,
      appVersion: app_version,
      channelId: channel_id
    });
    return sendSuccess(res, result, 'Device registered for THE MARSHANS order alerts');
  } catch (error) {
    return next(error);
  }
};

/**
 * POST /api/admin/marshans/devices/unregister
 */
const unregisterDeviceTokenHandler = async (req, res, next) => {
  try {
    const { fcm_token } = req.body || {};
    const result = await adminPushService.unregisterDeviceToken({
      adminId: req.admin.id,
      fcmToken: fcm_token
    });
    return sendSuccess(res, result, 'Device unregistered from THE MARSHANS order alerts');
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/admin/marshans/devices/status
 */
const getDeviceStatusHandler = async (req, res, next) => {
  try {
    const status = await adminPushService.getAdminDeviceStatus(req.admin.id);
    return sendSuccess(res, status, 'Device registration status retrieved');
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/admin/marshans/push/readiness
 */
const getPushReadinessHandler = async (req, res, next) => {
  try {
    const readiness = await adminPushService.describePushReadiness();
    return sendSuccess(res, readiness, 'Store 2 push notification readiness');
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getMarshansOrdersHandler,
  getMarshansOrderByIdHandler,
  acknowledgeMarshansOrdersHandler,
  registerDeviceTokenHandler,
  unregisterDeviceTokenHandler,
  getDeviceStatusHandler,
  getPushReadinessHandler,
  normalizeRetailOrder,
  normalizeCustomForgeOrder,
  attachRetailLineItems,
  resolveMediaUrl
};
