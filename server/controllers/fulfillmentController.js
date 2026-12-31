/**
 * Unified Fulfillment & Admin Logistics Workspace Controller
 * server/controllers/fulfillmentController.js
 *
 * Store-scoped (req.storeId = 1 CHIPAKK or 2 THE MARSHANS) controller for:
 *   - Shared Shipping & Logistics workspace overview, settings, packaging profiles
 *   - Unified Ready to Ship approval (Retail + Custom Forge)
 *   - Durable job execution, crash recovery & uncertain reconciliation
 *   - Pickup batch / manifest generation, labels, invoices, NDR, returns & wallet balance
 *   - Store 1 + Store 2 secure guest order tracking (Shiprocket parity & historical compat)
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const fulfillmentService = require('../services/fulfillmentService');
const shiprocketService = require('../services/shiprocketService');
const orderService = require('../services/orderService');
const customForgeService = require('../services/customForgeService');
const { writeAuditLog } = require('../services/auditService');
const { sendSuccess, sendError } = require('../utils/responseHandler');

function getStoreGuestSecret(storeId) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (sId === 1) {
    const s1 = String(process.env.CHIPAKK_GUEST_ORDER_SECRET || process.env.CHIPAKK_RAZORPAY_KEY_SECRET || '').trim();
    if (s1) return s1;
    return process.env.NODE_ENV === 'production' ? null : 'chipakk-guest-tracking-dev-secret';
  }
  const s2 = String(
    process.env.MARSHANS_GUEST_ORDER_SECRET ||
    process.env.MARSHANS_RAZORPAY_KEY_SECRET ||
    process.env.RAZORPAY_KEY_SECRET ||
    ''
  ).trim();
  if (s2) return s2;
  return process.env.NODE_ENV === 'production' ? null : 'marshans-guest-tracking-dev-secret';
}

function signStoreGuestOrderToken({ storeId = 1, orderId, orderNumber, isCustomForge = false }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const secret = getStoreGuestSecret(sId);
  if (!secret) return null;
  const payload = Buffer.from(
    JSON.stringify({ s: sId, id: orderId, n: orderNumber, cf: Boolean(isCustomForge), exp: Date.now() + 72 * 3600 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyStoreGuestOrderToken(token, storeId = 1) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const secret = getStoreGuestSecret(storeId);
  if (!secret) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const b1 = Buffer.from(String(sig), 'utf8');
  const b2 = Buffer.from(String(expected), 'utf8');
  if (b1.length !== b2.length || !crypto.timingSafeEqual(b1, b2)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (parseInt(parsed.s, 10) !== parseInt(storeId, 10)) return null;
    if (parsed.exp && Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

const getLogisticsOverviewHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const data = await fulfillmentService.getLogisticsOverview(storeId);
    return sendSuccess(res, data, 'Logistics overview retrieved successfully');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const getStoreLogisticsSettingsHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const settings = await fulfillmentService.getStoreLogisticsSettings(storeId);
    return sendSuccess(res, settings, 'Store logistics settings retrieved successfully');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const updateStoreLogisticsSettingsHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const updated = await fulfillmentService.updateStoreLogisticsSettings(storeId, req.body || {}, req.user || req.admin || {});
    if (req.user?.uid) {
      await writeAuditLog(req.user.uid, req.user.email || null, 'logistics.settings_updated', 'store_logistics_settings', String(storeId), {
        primary_provider: updated.primary_provider,
        courier_selection_mode: updated.courier_selection_mode,
        pickup_location_name: updated.pickup_location_name
      }).catch(() => {});
    }
    return sendSuccess(res, updated, 'Store logistics settings updated successfully');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const getPackagingProfilesHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const profiles = await fulfillmentService.getPackagingProfiles(storeId);
    return sendSuccess(res, { profiles }, 'Packaging profiles retrieved successfully');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const approveReadyToShipHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const body = req.body || {};
    const orderId = body.order_id || req.params.id;
    const result = await fulfillmentService.approveReadyToShip({
      storeId,
      orderId,
      isCustomForge: Boolean(body.is_custom_forge),
      qcPassed: body.qc_passed === true,
      physicallyPacked: body.physically_packed === true,
      weightGrams: body.weight_grams,
      lengthCm: body.length_cm,
      breadthCm: body.breadth_cm,
      heightCm: body.height_cm,
      measurementSource: body.measurement_source,
      packagingProfileId: body.packaging_profile_id || null,
      parcelCount: body.parcel_count || 1,
      parcels: Array.isArray(body.parcels) ? body.parcels : null,
      providerOverride: body.carrier_provider || null,
      notes: body.notes || '',
      adminUser: req.user || req.admin || {}
    });

    if (req.user?.uid) {
      await writeAuditLog(
        req.user.uid,
        req.user.email || null,
        'order.ready_to_ship_approved',
        result.is_custom_forge ? 'custom_forge_order' : 'order',
        result.order_id,
        {
          order_number: result.order_number,
          store_id: storeId,
          parcel_count: result.parcel_count,
          carrier_provider: result.carrier_provider,
          auto_fulfill_executed: result.auto_fulfill_executed
        }
      ).catch(() => {});
    }

    return sendSuccess(res, result, 'Order approved as Ready to Ship');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode, { code: err.code || null });
    return next(err);
  }
};

const runFulfillmentJobHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const jobId = parseInt(req.params.jobId, 10);
    if (isNaN(jobId)) return sendError(res, 'Valid numeric jobId is required.', 400);
    const result = await fulfillmentService.processFulfillmentJob({
      storeId,
      jobId,
      workerOwner: `admin:${req.user?.email || req.user?.uid || 'manual'}`,
      approvedCourierId: req.body?.approved_courier_id,
      approvedMaxChargePaise: req.body?.approved_max_charge_paise
    });
    return sendSuccess(res, result, 'Fulfillment job step processed');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const reconcileFulfillmentJobHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const jobId = parseInt(req.params.jobId, 10);
    if (isNaN(jobId)) return sendError(res, 'Valid numeric jobId is required.', 400);
    const result = await fulfillmentService.reconcileUncertainJob({
      storeId,
      jobId,
      confirmRetryIfAbsent: Boolean(req.body?.confirm_retry_if_absent)
    });
    return sendSuccess(res, result, 'Fulfillment job reconciliation complete');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const recoverExpiredJobsHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const result = await fulfillmentService.recoverExpiredLeases(storeId);
    return sendSuccess(res, result, 'Expired worker leases scanned cleanly');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const createPickupBatchHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const { shipment_ids, pickup_date } = req.body || {};
    const ids = Array.isArray(shipment_ids) ? shipment_ids.map((n) => parseInt(n, 10)).filter((n) => n > 0) : [];
    if (ids.length === 0) return sendError(res, 'Select at least one approved shipment to batch.', 400);

    const placeholders = ids.map(() => '?').join(',');
    const [ships] = await pool.execute(
      `SELECT id, shiprocket_shipment_id, shiprocket_order_id, awb_code
       FROM fulfillment_shipments
       WHERE store_id = ? AND id IN (${placeholders}) AND shiprocket_shipment_id IS NOT NULL`,
      [storeId, ...ids]
    );
    if (!ships || ships.length === 0) {
      return sendError(res, 'No Shiprocket-created shipments found in selection.', 400);
    }

    const settings = await fulfillmentService.getStoreLogisticsSettings(storeId);
    const slot = pickup_date && /^\d{4}-\d{2}-\d{2}$/.test(String(pickup_date))
      ? { pickupDate: String(pickup_date) }
      : shiprocketService.computeEligiblePickupDate({ cutoffIst: settings.pickup_cutoff_ist });

    const srShipIds = ships.map((s) => s.shiprocket_shipment_id);
    const pkRes = await shiprocketService.requestPickup({ shipmentId: srShipIds, pickupDate: slot.pickupDate, storeId });
    const mfRes = await shiprocketService.generateManifest({ shipmentIds: srShipIds, storeId }).catch(() => ({ generated: false }));

    const [bIns] = await pool.execute(
      `INSERT INTO fulfillment_pickup_batches (
         store_id, carrier_provider, pickup_location_name, pickup_scheduled_date,
         pickup_cutoff_respected, manifest_url, shipment_count, batch_status, created_by
       ) VALUES (?, 'shiprocket', ?, ?, 1, ?, ?, ?, ?)`,
      [
        storeId,
        settings.pickup_location_name,
        pkRes.pickup_scheduled_date || slot.pickupDate,
        mfRes.manifest_url || null,
        ships.length,
        pkRes.scheduled ? 'pickup_scheduled' : 'manifest_only',
        req.user?.email || req.user?.uid || 'Admin'
      ]
    );

    await pool.execute(
      `UPDATE fulfillment_shipments
       SET pickup_batch_id = ?,
           pickup_scheduled_date = COALESCE(?, pickup_scheduled_date),
           pickup_status = COALESCE(?, pickup_status),
           manifest_url = COALESCE(?, manifest_url)
       WHERE store_id = ? AND id IN (${placeholders})`,
      [bIns.insertId, pkRes.pickup_scheduled_date || slot.pickupDate, pkRes.scheduled ? 'scheduled' : null, mfRes.manifest_url || null, storeId, ...ids]
    );

    return sendSuccess(res, {
      batch_id: bIns.insertId,
      shipment_count: ships.length,
      pickup_scheduled: Boolean(pkRes.scheduled),
      pickup_scheduled_date: pkRes.pickup_scheduled_date || slot.pickupDate,
      manifest_url: mfRes.manifest_url || null
    }, 'Pickup batch processed');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const generateShipmentDocumentHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const id = parseInt(req.params.id, 10);
    const docType = String(req.params.docType || 'label').toLowerCase();
    const [rows] = await pool.execute('SELECT * FROM fulfillment_shipments WHERE id = ? AND store_id = ? LIMIT 1', [id, storeId]);
    const ship = rows?.[0];
    if (!ship) return sendError(res, 'Shipment not found.', 404);

    if (docType === 'invoice') {
      const inv = await shiprocketService.printOrderInvoice({ shiprocketOrderIds: [ship.shiprocket_order_id], storeId });
      if (!inv.generated) return sendError(res, inv.error || 'Failed to generate invoice.', 400);
      await pool.execute('UPDATE fulfillment_shipments SET invoice_url = ? WHERE id = ?', [inv.invoice_url, ship.id]);
      return sendSuccess(res, { invoice_url: inv.invoice_url }, 'Invoice generated');
    }

    const lbl = await shiprocketService.generateLabel({ shipmentIds: [ship.shiprocket_shipment_id], storeId });
    if (!lbl.generated) return sendError(res, lbl.error || 'Failed to generate label.', 400);
    await pool.execute('UPDATE fulfillment_shipments SET label_url = ? WHERE id = ?', [lbl.label_url, ship.id]);
    return sendSuccess(res, { label_url: lbl.label_url }, 'Shipping label generated');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const getNdrShipmentsHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const resNdr = await shiprocketService.getNdrShipments({ storeId, page: req.query.page || 1 });
    const [dbExceptions] = await pool.execute(
      "SELECT * FROM fulfillment_exceptions WHERE store_id = ? AND exception_type IN ('NDR', 'RTO', 'RETURN', 'SYNC_UNCERTAIN') ORDER BY status = 'open' DESC, id DESC LIMIT 40",
      [storeId]
    ).catch(() => [[]]);
    return sendSuccess(res, { remote_ndr: resNdr, exceptions: dbExceptions || [] }, 'NDR & exception queue retrieved');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const submitNdrActionHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const awbCode = String(req.params.awb || req.body?.awb_code || '').trim();
    const { action, comments, deferred_date, exception_id } = req.body || {};
    const actRes = await shiprocketService.submitNdrAction({ storeId, awbCode, action, comments, deferredDate: deferred_date });
    if (!actRes.submitted) {
      return sendError(res, actRes.error || 'NDR action failed.', actRes.ambiguous ? 504 : 400);
    }
    if (exception_id) {
      await pool.execute(
        "UPDATE fulfillment_exceptions SET status = 'resolved', resolution_action = ?, resolution_notes = ?, resolved_by = ?, resolved_at = NOW() WHERE id = ? AND store_id = ?",
        [String(action || 're-attempt'), String(comments || '').slice(0, 500), req.user?.email || 'Admin', parseInt(exception_id, 10), storeId]
      ).catch(() => {});
    }
    return sendSuccess(res, actRes, 'NDR resolution action submitted');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const createReturnShipmentHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const body = req.body || {};
    const srRet = await shiprocketService.createReturnOrder({ storeId, returnOrder: body.return_order || body });
    if (!srRet.created) {
      return sendError(res, srRet.error || 'Return order creation failed.', srRet.ambiguous ? 504 : 400);
    }
    return sendSuccess(res, srRet, 'Shiprocket return shipment created');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

const getWalletSummaryHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const [balance, statement] = await Promise.all([
      shiprocketService.getWalletBalance({ storeId }).catch(() => ({ ok: false, balance_rupees: null })),
      shiprocketService.getWalletStatement({ storeId, page: req.query.page || 1 }).catch(() => ({ ok: false, transactions: [] }))
    ]);
    return sendSuccess(res, { store_id: storeId, balance, statement }, 'Shiprocket wallet summary retrieved');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

/**
 * Store-agnostic Authenticated OR Secure Guest Tracking Lookup
 * POST /api/orders/track (public + rate-limited; strictly scoped to req.storeId)
 */
const trackOrderPublicOrGuestHandler = async (req, res, next) => {
  try {
    const storeId = fulfillmentService.normalizeStoreId(req.storeId || 1);
    const { order_number, phone, email, guest_order_token } = req.body || {};
    const cleanNum = String(order_number || '').trim();
    const headerTok = req.headers['x-guest-order-token'] || guest_order_token || null;

    if (!cleanNum) {
      return sendError(res, 'Order number is required.', 400);
    }

    if (storeId === 2) {
      const magicCheckoutService = require('../services/magicCheckoutService');
      const tracked = await magicCheckoutService.trackStore2GuestOrder({
        orderNumber: cleanNum,
        phone,
        email,
        guestOrderToken: headerTok,
        firebaseUser: req.user || null
      });
      if (!tracked) return sendError(res, 'Order not found for THE MARSHANS.', 404);
      const baseOrd = cleanNum.startsWith('CF-')
        ? await customForgeService.getAdminCustomForgeOrderById(tracked.id || cleanNum).catch(() => null)
        : await orderService.getOrderById(tracked.id || cleanNum, 2).catch(() => null);
      const unified = baseOrd ? await fulfillmentService.getUnifiedOrderTracking({ storeId: 2, order: baseOrd, isCustomForge: cleanNum.startsWith('CF-') }) : null;
      return sendSuccess(res, { ...tracked, ...(unified || {}) }, 'Order tracking retrieved');
    }

    // Store 1 (CHIPAKK) Retail Order Lookup (strict store_id = 1)
    const [rows] = await pool.execute('SELECT * FROM orders WHERE order_number = ? AND store_id = 1 LIMIT 1', [cleanNum]);
    const ord = rows?.[0];
    if (!ord) {
      return sendError(res, 'Order not found for CHIPAKK.', 404);
    }

    let authorized = false;
    if (headerTok) {
      const decodedTok = verifyStoreGuestOrderToken(String(headerTok), 1);
      if (decodedTok && String(decodedTok.n) === ord.order_number) authorized = true;
    }
    if (!authorized && req.user?.uid) {
      const [uRows] = await pool.execute('SELECT id FROM users WHERE firebase_uid = ? LIMIT 1', [req.user.uid]);
      if (uRows?.[0] && Number(ord.customer_id) === Number(uRows[0].id)) authorized = true;
    }

    // Mobile number or email alone NEVER grants access to private order details.
    if (!authorized) {
      return sendError(res, 'Verified guest order token or customer sign-in is required to track this order.', 403);
    }

    const hydrated = await orderService.getOrderById(ord.id, 1).catch(() => null);
    const unified = await fulfillmentService.getUnifiedOrderTracking({ storeId: 1, order: hydrated || ord, isCustomForge: false });
    return sendSuccess(res, {
      ...unified,
      payment_status: ord.payment_status,
      payment_method: ord.payment_method,
      fulfillment_status: ord.fulfillment_status,
      total_price: ord.total_price,
      created_at: ord.created_at
    }, 'CHIPAKK order tracking retrieved');
  } catch (err) {
    if (err.statusCode) return sendError(res, err.message, err.statusCode);
    return next(err);
  }
};

module.exports = {
  signStoreGuestOrderToken,
  verifyStoreGuestOrderToken,
  getLogisticsOverviewHandler,
  getStoreLogisticsSettingsHandler,
  updateStoreLogisticsSettingsHandler,
  getPackagingProfilesHandler,
  approveReadyToShipHandler,
  runFulfillmentJobHandler,
  reconcileFulfillmentJobHandler,
  recoverExpiredJobsHandler,
  createPickupBatchHandler,
  generateShipmentDocumentHandler,
  getNdrShipmentsHandler,
  submitNdrActionHandler,
  createReturnShipmentHandler,
  getWalletSummaryHandler,
  trackOrderPublicOrGuestHandler
};
