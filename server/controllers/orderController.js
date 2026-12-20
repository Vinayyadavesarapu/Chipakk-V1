const orderService = require('../services/orderService');
const customForgeService = require('../services/customForgeService');
const velocityService = require('../services/velocityService');
const shiprocketService = require('../services/shiprocketService');
const { writeAuditLog } = require('../services/auditService');
const { sendSuccess, sendError } = require('../utils/responseHandler');

/**
 * Get Orders List Handler
 * GET /api/admin/orders
 */
const getOrdersHandler = async (req, res, next) => {
  try {
    const { search, fulfillment_status, payment_status, limit, offset } = req.query;

    const result = await orderService.getOrders({
      search,
      fulfillment_status,
      payment_status,
      store_id: req.storeId || req.query.store_id || null,
      limit,
      offset
    });

    return sendSuccess(res, result, 'Orders retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Get Order by ID or Order Number Handler
 * GET /api/admin/orders/:id
 */
const getOrderByIdHandler = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!id || !String(id).trim()) {
      return sendError(res, 'Order ID or Order Number is required.', 400);
    }

    let order = await orderService.getOrderById(String(id).trim(), req.storeId);

    // Fallback: Check Custom Forge orders if not found in retail orders
    if (!order && (String(id).trim().startsWith('CF-') || req.storeId === 2 || !req.storeId)) {
      try {
        order = await customForgeService.getAdminCustomForgeOrderById(String(id).trim());
      } catch (_) {}
    }

    if (!order) {
      return sendError(res, `Order '${id}' not found`, 404);
    }

    return sendSuccess(res, order, 'Order retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Update Order Fulfillment Status Handler
 * PUT /api/admin/orders/:id/status
 */
const updateOrderStatusHandler = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, fulfillment_status, note } = req.body;

    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      return sendError(res, 'Invalid order ID format. Expected numeric BIGINT ID.', 400);
    }

    const targetStatus = status || fulfillment_status;

    if (!targetStatus || typeof targetStatus !== 'string' || !targetStatus.trim()) {
      return sendError(res, 'Fulfillment status is required.', 400);
    }

    const rawStatus = targetStatus.trim();

    // Check if status strictly matches allowed uppercase machine status
    if (!orderService.ALLOWED_FULFILLMENT_STATUSES.includes(rawStatus)) {
      return sendError(
        res,
        `Invalid fulfillment status. Allowed values: ${orderService.ALLOWED_FULFILLMENT_STATUSES.join(', ')}`,
        400
      );
    }

    // Fetch existing order to capture previous status for audit log (scoped to active store)
    const existingOrder = await orderService.getOrderById(numId, req.storeId);
    if (!existingOrder) {
      return sendError(res, `Order with ID ${id} not found`, 404);
    }

    const previousStatus = existingOrder.fulfillment_status;

    const updatedOrder = await orderService.updateOrderStatus(numId, rawStatus, {
      changed_by: (req.user && (req.user.email || req.user.name)) || 'Admin',
      note: note || `Status updated to ${rawStatus}`,
      store_id: req.storeId
    });

    // Write audit log if request is authenticated admin
    if (req.user && req.user.uid) {
      await writeAuditLog(
        req.user.uid,
        req.user.email || null,
        'order.status_changed',
        'order',
        numId,
        {
          order_number: updatedOrder.order_number,
          old_status: previousStatus,
          new_status: rawStatus
        }
      ).catch(err => console.error('[Audit Log Error]', err.message));
    }

    return sendSuccess(res, updatedOrder, 'Order status updated successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Update Order Shipping Details Handler
 * PUT /api/admin/orders/:id/shipping
 */
const updateOrderShippingHandler = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { courier, tracking_no, ship_date, ship_notes } = req.body;

    const numId = parseInt(id, 10);
    if (isNaN(numId)) {
      return sendError(res, 'Invalid order ID format. Expected numeric BIGINT ID.', 400);
    }

    const existingOrder = await orderService.getOrderById(numId, req.storeId);
    if (!existingOrder) {
      return sendError(res, `Order with ID ${id} not found`, 404);
    }

    const updatedOrder = await orderService.updateOrderShipping(numId, {
      courier,
      tracking_no,
      ship_date,
      ship_notes
    }, req.storeId);

    // Write audit log if request is authenticated admin
    if (req.user && req.user.uid) {
      await writeAuditLog(
        req.user.uid,
        req.user.email || null,
        'order.shipping_updated',
        'order',
        numId,
        {
          order_number: updatedOrder.order_number,
          courier: updatedOrder.courier,
          tracking_no: updatedOrder.tracking_no,
          ship_date: updatedOrder.ship_date,
          ship_notes: updatedOrder.ship_notes
        }
      ).catch(err => console.error('[Audit Log Error]', err.message));
    }

    return sendSuccess(res, updatedOrder, 'Order shipping details updated successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Create Customer Order Handler
 * POST /api/orders
 */
const createCustomerOrderHandler = async (req, res, next) => {
  try {
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to place an order.', 401);
    }

    const payload = {
      ...(req.body || {}),
      store_id: req.storeId || 1
    };

    const order = await orderService.createCustomerOrder(payload, req.user);
    return sendSuccess(res, order, 'Order placed successfully', 201);
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    return next(error);
  }
};

/**
 * Get Authenticated Customer Orders Handler
 * GET /api/orders
 */
const getCustomerOrdersHandler = async (req, res, next) => {
  try {
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to view orders.', 401);
    }

    const { limit, offset } = req.query;
    const resolvedStoreId = req.storeId || (req.query && (parseInt(req.query.store_id, 10) === 2 || req.query.store === 'marshans' ? 2 : 1)) || 1;
    const result = await orderService.getCustomerOrders(req.user, {
      limit,
      offset,
      store_id: resolvedStoreId
    });
    return sendSuccess(res, result, 'Customer orders retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Get Authenticated Customer Single Order Handler
 * GET /api/orders/:id
 */
const getCustomerOrderByIdHandler = async (req, res, next) => {
  try {
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to view order details.', 401);
    }

    const { id } = req.params;
    const resolvedStoreId = req.storeId || (req.query && (parseInt(req.query.store_id, 10) === 2 || req.query.store === 'marshans' ? 2 : 1)) || 1;
    const order = await orderService.getCustomerOrderById(id, req.user, resolvedStoreId);

    if (!order) {
      return sendError(res, 'Order not found or access denied.', 404);
    }

    return sendSuccess(res, order, 'Order retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Get Authenticated Customer Order Live Tracking Handler
 * GET /api/orders/:id/tracking
 */
const getCustomerOrderTrackingHandler = async (req, res, next) => {
  try {
    if (!req.user || !req.user.uid) {
      return sendError(res, 'Authentication required to track orders.', 401);
    }

    const { id } = req.params;
    const resolvedStoreId = req.storeId || (req.query && (parseInt(req.query.store_id, 10) === 2 || req.query.store === 'marshans' ? 2 : 1)) || 1;
    let order = await orderService.getCustomerOrderById(id, req.user, resolvedStoreId);

    if (!order && resolvedStoreId === 2) {
      order = await customForgeService.getCustomerOrderById(id, req.user).catch(() => null);
    }

    if (!order) {
      return sendError(res, 'Order not found or access denied.', 404);
    }

    const awb = order.awb_code || order.tracking_no || null;
    const courierName = order.courier_name || order.courier || null;

    const trackingData = {
      order_id: order.id,
      order_number: order.order_number,
      fulfillment_status: order.fulfillment_status || order.production_status,
      payment_status: order.payment_status,
      courier: courierName,
      tracking_no: awb,
      current_status: order.fulfillment_status || order.production_status,
      activities: [],
      track_url: null,
      pickup_date: order.ship_date || null,
      delivered_date: null
    };

    const orderStoreId = parseInt(order.store_id, 10) || (resolvedStoreId === 2 ? 2 : 1);

    if (awb && orderStoreId === 2) {
      // Store 2 (THE MARSHANS): Sole Shiprocket live AWB tracking (NEVER Velocity)
      trackingData.track_url = `https://shiprocket.co/tracking/${encodeURIComponent(String(awb).trim())}`;
      if (shiprocketService.getShiprocketConfig().configured) {
        try {
          const srRes = await shiprocketService.trackByAwb(awb);
          const td = srRes?.data?.tracking_data || srRes?.data || {};
          const track = Array.isArray(td.shipment_track) ? td.shipment_track[0] : (td.shipment_track || {});
          const acts = Array.isArray(td.shipment_track_activities) ? td.shipment_track_activities : [];
          if (td.track_url) trackingData.track_url = td.track_url;
          if (track && typeof track === 'object') {
            if (track.current_status) trackingData.current_status = track.current_status;
            if (track.courier_name) trackingData.courier = track.courier_name;
            if (track.pickup_date) trackingData.pickup_date = track.pickup_date;
            if (track.delivered_date) trackingData.delivered_date = track.delivered_date;
          }
          trackingData.activities = acts;
        } catch (srErr) {
          console.warn(`[Tracking Warning] Shiprocket tracking fetch failed for AWB ${awb}:`, srErr.message);
        }
      }
    } else if (awb && orderStoreId === 1 && velocityService.isConfigured(1)) {
      // Store 1 (CHIPAKK): Velocity tracking preserved
      try {
        const velRes = await velocityService.trackShipment(awb, 1);
        const result = Array.isArray(velRes) ? velRes[0] : (velRes?.data?.[0] || velRes?.data || velRes);
        if (result && typeof result === 'object') {
          trackingData.current_status = result.status || result.current_status || order.fulfillment_status;
          trackingData.courier = result.courier || result.courier_name || courierName;
          trackingData.track_url = result.track_url || result.tracking_url || null;
          trackingData.activities = Array.isArray(result.activities)
            ? result.activities
            : (Array.isArray(result.tracking_activities) ? result.tracking_activities : []);
          if (result.pickup_date) trackingData.pickup_date = result.pickup_date;
          if (result.delivered_date) trackingData.delivered_date = result.delivered_date;
        }
      } catch (velErr) {
        console.warn(`[Tracking Warning] Velocity tracking fetch failed for AWB ${awb}:`, velErr.message);
      }
    }

    return sendSuccess(res, trackingData, 'Order tracking retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

const SERVICEABILITY_MESSAGES = {
  serviceable: 'Delivery is available for this PIN code.',
  not_serviceable: 'Delivery is not available for this PIN code.',
  unavailable: 'Shipping serviceability is temporarily unavailable. Please try again later.'
};

/**
 * Check Order Pincode Serviceability Handler
 * POST /api/orders/serviceability
 *
 * Store 2 (THE MARSHANS): Sole Shiprocket provider (never falls back to Velocity).
 * Store 1 (CHIPAKK): Velocity provider preserved unchanged.
 */
const checkOrderServiceabilityHandler = async (req, res, next) => {
  try {
    const storeId = parseInt(req.storeId, 10) || 1;
    if (storeId !== 1 && storeId !== 2) {
      return sendError(res, 'Shipping serviceability is enabled for Store 1 and Store 2 only.', 403);
    }

    const { pincode, payment_mode, weight_grams } = req.body || {};
    const cleanPin = String(pincode || '').trim();

    if (!cleanPin || !/^\d{6}$/.test(cleanPin)) {
      return sendError(res, 'A valid 6-digit PIN code is required.', 400);
    }

    const paymentMode = String(payment_mode || '').toLowerCase() === 'cod' ? 'cod' : 'prepaid';
    const unavailable = (rateSource = null) => sendSuccess(res, {
      status: 'unavailable',
      serviceable: false,
      carriers: [],
      cod_available: false,
      shipping_fee_paise: 0,
      cod_fee_paise: 0,
      rate_source: rateSource,
      pincode: cleanPin,
      payment_mode: paymentMode,
      message: SERVICEABILITY_MESSAGES.unavailable
    }, 'Serviceability check unavailable');

    if (storeId === 2) {
      // Store 2 (THE MARSHANS) — Shiprocket ONLY (never Velocity fallback)
      const srCfg = shiprocketService.getShiprocketConfig();
      if (!srCfg.configured) {
        console.warn(`[Shiprocket Serviceability] Missing config (${srCfg.missing.join(', ')}) for Store 2.`);
        return unavailable('shiprocket_unconfigured');
      }

      const magicCheckoutService = require('../services/magicCheckoutService');
      const quote = await magicCheckoutService.resolveStore2DeliveryQuote({
        deliveryPincode: cleanPin,
        weightGrams: parseInt(weight_grams, 10) || 500,
        allowCod: paymentMode === 'cod' || payment_mode === undefined
      });

      if (!quote.available) {
        return unavailable('shiprocket_unavailable');
      }

      const isServiceableForMode = paymentMode === 'cod'
        ? Boolean(quote.serviceable && quote.cod_available)
        : Boolean(quote.serviceable);

      const status = isServiceableForMode ? 'serviceable' : 'not_serviceable';
      const carriers = isServiceableForMode && quote.courier_name
        ? [{ carrier_id: quote.courier_id, carrier_name: quote.courier_name }]
        : [];

      return sendSuccess(res, {
        status,
        serviceable: isServiceableForMode,
        carriers,
        shipping_fee_paise: quote.serviceable ? quote.shipping_fee_paise : 0,
        cod_available: Boolean(quote.cod_available),
        cod_fee_paise: quote.cod_available ? quote.cod_fee_paise : 0,
        etd: quote.etd || null,
        rate_source: 'shiprocket',
        pincode: cleanPin,
        payment_mode: paymentMode,
        message: SERVICEABILITY_MESSAGES[status]
      }, 'Serviceability checked successfully via Shiprocket');
    }

    // Store 1 (CHIPAKK) — Velocity provider preserved unchanged
    if (!velocityService.isConfigured(storeId) || !velocityService.isPickupConfigured(storeId)) {
      console.warn(`[Velocity Serviceability] VELOCITY credentials or pickup PIN not configured for store ${storeId}.`);
      return unavailable();
    }

    let result;
    try {
      result = await velocityService.checkServiceability({ to: cleanPin, payment_mode: paymentMode, storeId });
    } catch (velErr) {
      console.warn(`[Velocity Serviceability] PIN ${cleanPin} unavailable: code=${velErr.code || '-'} status=${velErr.statusCode || '-'} ${velErr.message}`);
      return unavailable();
    }

    if (result.status === 'unavailable') {
      return unavailable();
    }

    const status = result.serviceable ? 'serviceable' : 'not_serviceable';
    return sendSuccess(res, {
      status,
      serviceable: result.serviceable,
      carriers: result.carriers,
      pincode: cleanPin,
      payment_mode: paymentMode,
      message: SERVICEABILITY_MESSAGES[status]
    }, 'Serviceability checked successfully');
  } catch (error) {
    return next(error);
  }
};

const resolveStore2OrderMeta = async (rawId, isCfHint = false) => {
  const cleanId = String(rawId || '').trim();
  const isCf = cleanId.startsWith('CF-') || Boolean(isCfHint);
  let order = null;
  if (isCf) {
    order = await customForgeService.getAdminCustomForgeOrderById(cleanId).catch(() => null);
    if (order) return { order, numericId: order.id, isCustomForge: true };
  }
  order = await orderService.getOrderById(cleanId, 2).catch(() => null);
  if (order) return { order, numericId: order.id, isCustomForge: false };
  if (!isCf) {
    order = await customForgeService.getAdminCustomForgeOrderById(cleanId).catch(() => null);
    if (order) return { order, numericId: order.id, isCustomForge: true };
  }
  return null;
};

const writeShiprocketAudit = async (req, action, meta, details = {}) => {
  const actorId = (req.user && req.user.uid) || 'ADMIN_PANEL';
  const actorEmail = (req.user && req.user.email) || null;
  const entityType = meta?.isCustomForge ? 'custom_forge_order' : 'order';
  const entityId = meta?.numericId || meta?.order?.id || null;
  if (!entityId) return;
  await writeAuditLog(actorId, actorEmail, action, entityType, entityId, {
    order_number: meta?.order?.order_number || null,
    ...details
  }).catch((err) => console.error('[Audit Log Error]', err.message));
};

/**
 * Admin (Store 2 only): Create / Dispatch Shiprocket Order
 * POST /api/admin/orders/:id/shiprocket-dispatch
 */
const adminShiprocketDispatchHandler = async (req, res, next) => {
  try {
    const storeId = parseInt(req.storeId, 10) || 1;
    if (storeId !== 2) {
      return sendError(res, 'Shiprocket dispatch is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) {
      return sendError(res, 'Order not found for Shiprocket dispatch.', 404);
    }

    // Custom Forge made-to-order gate: NEVER dispatch before ready_to_ship
    if (meta.isCustomForge) {
      const prodStatus = String(meta.order.production_status || '').toLowerCase();
      if (!['ready_to_ship', 'shipped', 'delivered'].includes(prodStatus)) {
        return sendError(
          res,
          `Custom Forge order is in stage '${prodStatus}'. Production & QC must reach 'ready_to_ship' before Shiprocket dispatch.`,
          400
        );
      }
    }

    const magicCheckoutService = require('../services/magicCheckoutService');
    const oldSrStatus = meta.order.shiprocket_status || null;
    const result = await magicCheckoutService.syncOrderToShiprocket({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      forceDispatch: true
    });
    if (!result.created && !result.already_synced) {
      return sendError(
        res,
        result.error || result.reason || 'Shiprocket dispatch failed.',
        result.configured === false ? 503 : 400
      );
    }

    await writeShiprocketAudit(req, 'order.shiprocket_dispatched', meta, {
      old_status: oldSrStatus,
      new_status: result.already_synced ? (oldSrStatus || 'NEW') : 'NEW',
      shiprocket_order_id: result.shiprocket_order_id || meta.order.shiprocket_order_id || null,
      shiprocket_shipment_id: result.shiprocket_shipment_id || meta.order.shiprocket_shipment_id || null,
      already_synced: Boolean(result.already_synced)
    });

    return sendSuccess(res, result, result.already_synced ? 'Order already synced to Shiprocket' : 'Order dispatched to Shiprocket successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Assign Shiprocket AWB for existing Shipment
 * POST /api/admin/orders/:id/shiprocket-awb
 */
const adminShiprocketAssignAwbHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket AWB assignment is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) return sendError(res, 'Store 2 order not found.', 404);

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.assignShiprocketAwbForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      courierId: req.body?.courier_id || null
    });
    if (!result.assigned) {
      return sendError(res, result.error || 'Failed to assign Shiprocket AWB.', 400);
    }

    await writeShiprocketAudit(req, 'order.shiprocket_awb_assigned', meta, {
      old_status: meta.order.shiprocket_status || null,
      new_status: 'AWB_ASSIGNED',
      awb_code: result.awb_code || null,
      courier_name: result.courier_name || null
    });

    return sendSuccess(res, result, result.already_assigned ? 'AWB already assigned to shipment' : 'Shiprocket AWB assigned successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Schedule Shiprocket Courier Pickup
 * POST /api/admin/orders/:id/shiprocket-pickup
 */
const adminShiprocketSchedulePickupHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket pickup booking is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) return sendError(res, 'Store 2 order not found.', 404);

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.scheduleShiprocketPickupForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      pickupDate: req.body?.pickup_date || null
    });
    if (!result.scheduled) {
      return sendError(res, result.error || 'Shiprocket pickup booking failed.', 400);
    }

    await writeShiprocketAudit(req, 'order.shiprocket_pickup_scheduled', meta, {
      old_status: meta.order.shiprocket_status || null,
      new_status: 'PICKUP_SCHEDULED',
      pickup_status: result.pickup_status,
      pickup_scheduled_date: result.pickup_scheduled_date || null,
      pickup_token_number: result.pickup_token_number || null
    });

    return sendSuccess(res, result, 'Shiprocket pickup scheduled successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Generate Shiprocket Shipping Label
 * POST /api/admin/orders/:id/shiprocket-label
 */
const adminShiprocketLabelHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket label generation is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) return sendError(res, 'Store 2 order not found.', 404);

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.generateShiprocketLabelForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge
    });
    if (!result.generated) {
      return sendError(res, result.error || 'Failed to generate Shiprocket label.', 400);
    }

    await writeShiprocketAudit(req, 'order.shiprocket_label_generated', meta, {
      label_url: result.label_url || null
    });

    return sendSuccess(res, result, 'Shiprocket shipping label generated successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Generate Shiprocket Manifest
 * POST /api/admin/orders/:id/shiprocket-manifest
 */
const adminShiprocketManifestHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket manifest generation is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) return sendError(res, 'Store 2 order not found.', 404);

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.generateShiprocketManifestForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge
    });
    if (!result.generated) {
      return sendError(res, result.error || 'Failed to generate Shiprocket manifest.', 400);
    }

    await writeShiprocketAudit(req, 'order.shiprocket_manifest_generated', meta, {
      manifest_url: result.manifest_url || null
    });

    return sendSuccess(res, result, 'Shiprocket manifest generated successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Reconcile Live Shiprocket Tracking State
 * POST /api/admin/orders/:id/shiprocket-track
 */
const adminShiprocketTrackHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket live tracking reconciliation is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) return sendError(res, 'Store 2 order not found.', 404);

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.reconcileShiprocketTrackingForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge
    });
    if (!result.tracked) {
      return sendError(res, result.error || result.reason || 'Shiprocket tracking unavailable.', 400);
    }

    return sendSuccess(res, result, 'Shiprocket tracking reconciled successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Cancel Shiprocket Order
 * POST /api/admin/orders/:id/shiprocket-cancel
 */
const adminShiprocketCancelHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket cancellation is exclusive to THE MARSHANS (Store 2).', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge).catch(() => null);
    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.cancelShiprocketForOrder({
      orderId: meta?.numericId || req.params.id,
      isCustomForge: meta?.isCustomForge || Boolean(req.body?.is_custom_forge),
      shiprocketOrderId: req.body?.shiprocket_order_id || meta?.order?.shiprocket_order_id || null
    });
    if (!result.cancelled) {
      return sendError(res, result.error || 'Failed to cancel Shiprocket order.', 400);
    }

    if (meta) {
      await writeShiprocketAudit(req, 'order.shiprocket_cancelled', meta, {
        old_status: meta.order.shiprocket_status || null,
        new_status: 'CANCELLED',
        shiprocket_order_id: result.shiprocket_order_id || null
      });
    }

    return sendSuccess(res, result, 'Shiprocket order cancelled successfully');
  } catch (error) {
    if (error.statusCode) return sendError(res, error.message, error.statusCode);
    return next(error);
  }
};

/**
 * Admin (Store 2 only): Fetch Configured Shiprocket Pickup Locations
 * GET /api/admin/shiprocket/pickup-locations
 */
const adminShiprocketPickupLocationsHandler = async (req, res, next) => {
  try {
    if ((parseInt(req.storeId, 10) || 1) !== 2) {
      return sendError(res, 'Shiprocket pickup locations are exclusive to THE MARSHANS (Store 2).', 403);
    }
    const result = await shiprocketService.fetchPickupLocations();
    if (!result.ok && !result.fetched) {
      return sendError(res, result.error || 'Unable to fetch Shiprocket pickup locations.', 503);
    }
    return sendSuccess(res, result, 'Shiprocket pickup locations retrieved successfully');
  } catch (error) {
    return next(error);
  }
};

/**
 * Admin: Issue Razorpay Refund for a Paid Retail or Custom Forge Order (Store-scoped)
 * POST /api/admin/orders/:id/refund
 */
const adminOrderRefundHandler = async (req, res, next) => {
  try {
    const storeId = parseInt(req.storeId, 10) || 1;
    const { amount_rupees, amount_paise, reason, is_custom_forge } = req.body || {};
    const paymentService = require('../services/paymentService');

    let finalAmountPaise = null;
    if (amount_paise !== undefined && amount_paise !== null && amount_paise !== '') {
      finalAmountPaise = Math.round(Number(amount_paise));
    } else if (amount_rupees !== undefined && amount_rupees !== null && amount_rupees !== '') {
      finalAmountPaise = Math.round(Number(amount_rupees) * 100);
    }

    const rawId = String(req.params.id || '').trim();
    const isCf = storeId === 2 && (rawId.startsWith('CF-') || Boolean(is_custom_forge));

    const result = await paymentService.processOrderRefund({
      orderId: rawId,
      isCustomForge: isCf,
      amountPaise: finalAmountPaise,
      reason: reason || 'Admin initiated refund',
      adminUser: req.user || req.admin || { email: 'Admin' },
      storeId
    });

    if (req.user?.uid) {
      await writeAuditLog(
        req.user.uid,
        req.user.email || null,
        'order.refund_issued',
        result.is_custom_forge ? 'custom_forge_order' : 'order',
        result.order_id,
        {
          order_number: result.order_number,
          refund_id: result.refund_id,
          refund_amount_paise: result.refund_amount_paise,
          refund_status: result.refund_status,
          old_status: 'paid',
          new_status: 'refunded'
        }
      ).catch((err) => console.error('[Audit Log Error]', err.message));
    }

    return sendSuccess(res, result, 'Razorpay refund initiated successfully');
  } catch (error) {
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    return next(error);
  }
};

module.exports = {
  getOrdersHandler,
  getOrderByIdHandler,
  updateOrderStatusHandler,
  updateOrderShippingHandler,
  createCustomerOrderHandler,
  getCustomerOrdersHandler,
  getCustomerOrderByIdHandler,
  getCustomerOrderTrackingHandler,
  checkOrderServiceabilityHandler,
  adminShiprocketDispatchHandler,
  adminShiprocketAssignAwbHandler,
  adminShiprocketSchedulePickupHandler,
  adminShiprocketLabelHandler,
  adminShiprocketManifestHandler,
  adminShiprocketTrackHandler,
  adminShiprocketCancelHandler,
  adminShiprocketPickupLocationsHandler,
  adminOrderRefundHandler
};

