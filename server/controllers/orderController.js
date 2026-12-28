const orderService = require('../services/orderService');
const customForgeService = require('../services/customForgeService');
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
    if (order && !order.guest_order_token) {
      const sId = parseInt(req.storeId || order.store_id || 1, 10) === 2 ? 2 : 1;
      if (sId === 1) {
        const { signStoreGuestOrderToken } = require('./fulfillmentController');
        order.guest_order_token = signStoreGuestOrderToken({
          storeId: 1,
          orderId: order.id,
          orderNumber: order.order_number,
          isCustomForge: false
        });
      } else {
        const { signGuestOrderToken } = require('../services/magicCheckoutService');
        order.guest_order_token = signGuestOrderToken({
          orderId: order.id,
          orderNumber: order.order_number,
          isCustomForge: false
        });
      }
    }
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
    const fulfillmentService = require('../services/fulfillmentService');
    const unifiedExtra = await fulfillmentService.getUnifiedOrderTracking({
      storeId: orderStoreId,
      order,
      isCustomForge: orderStoreId === 2 && String(order.order_number || '').startsWith('CF-')
    }).catch(() => null);

    if (awb && (orderStoreId === 2 || (orderStoreId === 1 && unifiedExtra?.carrier_provider !== 'velocity'))) {
      // Shiprocket live AWB tracking (both Store 1 & Store 2 when Shiprocket is configured & enabled; historical Velocity AWBs stay read-only)
      trackingData.track_url = unifiedExtra?.track_url || `https://shiprocket.co/tracking/${encodeURIComponent(String(awb).trim())}`;
      const srCfg = shiprocketService.getShiprocketConfig(orderStoreId);
      if (srCfg.enabled && srCfg.configured) {
        try {
          const srRes = await shiprocketService.trackByAwb(awb, orderStoreId);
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
    }

    if (unifiedExtra) {
      trackingData.carrier_provider = unifiedExtra.carrier_provider;
      trackingData.ready_to_ship_approved = unifiedExtra.ready_to_ship_approved;
      trackingData.pickup_scheduled_date = unifiedExtra.pickup_scheduled_date;
      trackingData.parcels = unifiedExtra.parcels;
      if ((!trackingData.activities || trackingData.activities.length === 0) && Array.isArray(unifiedExtra.activities) && unifiedExtra.activities.length > 0) {
        trackingData.activities = unifiedExtra.activities;
      }
      if (!trackingData.track_url && unifiedExtra.track_url) {
        trackingData.track_url = unifiedExtra.track_url;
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
 * Both Store 1 (CHIPAKK) and Store 2 (THE MARSHANS) use their respective isolated
 * Shiprocket credentials and pickup configurations (Velocity removed).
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

    // Store 1 (CHIPAKK) — Shiprocket (strictly isolated credentials; never falls back to Store 2 or Velocity)
    const srCfg1 = shiprocketService.getShiprocketConfig(1);
    if (!srCfg1.enabled) {
      return unavailable('shiprocket_disabled');
    }
    if (!srCfg1.configured) {
      console.warn(`[Shiprocket Serviceability] Missing config (${srCfg1.missing.join(', ')}) for Store 1.`);
      return unavailable('shiprocket_unconfigured');
    }

    const quote1 = await shiprocketService.checkServiceabilityAndRate({
      storeId: 1,
      deliveryPincode: cleanPin,
      weightGrams: parseInt(weight_grams, 10) || 250,
      cod: paymentMode === 'cod'
    });

    if (!quote1.available) {
      return unavailable(quote1.reason || 'shiprocket_unavailable');
    }

    const isServiceable1 = paymentMode === 'cod'
      ? Boolean(quote1.serviceable && quote1.cod_available)
      : Boolean(quote1.serviceable);
    const status1 = isServiceable1 ? 'serviceable' : 'not_serviceable';
    const carriers1 = isServiceable1 && quote1.courier_name
      ? [{ carrier_id: quote1.courier_id, carrier_name: quote1.courier_name }]
      : [];

    return sendSuccess(res, {
      status: status1,
      serviceable: isServiceable1,
      carriers: carriers1,
      shipping_fee_paise: quote1.serviceable ? quote1.shipping_fee_paise : 0,
      cod_available: Boolean(quote1.cod_available),
      cod_fee_paise: quote1.cod_available ? quote1.cod_fee_paise : 0,
      etd: quote1.etd || null,
      rate_source: 'shiprocket',
      pincode: cleanPin,
      payment_mode: paymentMode,
      message: SERVICEABILITY_MESSAGES[status1]
    }, 'Serviceability checked successfully via Shiprocket');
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
 * Admin: Legacy manual Shiprocket dispatch — strictly gated by persistent Ready to Ship approval
 * POST /api/admin/orders/:id/shiprocket-dispatch
 */
const adminShiprocketDispatchHandler = async (req, res, next) => {
  try {
    const storeId = parseInt(req.storeId, 10) || 1;
    const fulfillmentService = require('../services/fulfillmentService');

    if (storeId === 1) {
      if (!shiprocketService.getShiprocketConfig(1).enabled) {
        return sendError(res, 'Store 1 Shiprocket external dispatch is disabled until seller credentials, pickup location, and webhook verification are complete (CHIPAKK_SHIPROCKET_ENABLED=false).', 403);
      }
      const ord1 = await orderService.getOrderById(req.params.id, 1).catch(() => null);
      if (!ord1) return sendError(res, 'Store 1 order not found.', 404);
      const check1 = fulfillmentService.validateOrderReadinessStrict(ord1, { storeId: 1, isCustomForge: false, requireReadyToShipApproval: true });
      if (!check1.eligible) {
        return sendError(res, check1.reason, 400, { code: check1.code });
      }
      return sendError(res, 'Use POST /api/admin/logistics/ready-to-ship & fulfillment job runner for Store 1 Shiprocket dispatch.', 400);
    }

    if (storeId !== 2) {
      return sendError(res, 'Shiprocket dispatch is only supported for Store 1 (when enabled) and Store 2.', 403);
    }
    const meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
    if (!meta) {
      return sendError(res, 'Order not found for Shiprocket dispatch.', 404);
    }

    const readiness = fulfillmentService.validateOrderReadinessStrict(meta.order, {
      storeId: 2,
      isCustomForge: meta.isCustomForge,
      requireReadyToShipApproval: true
    });
    if (!readiness.eligible) {
      return sendError(res, readiness.reason, 400, { code: readiness.code });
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
 * Resolves store-scoped order context for admin Shiprocket operations (Store 1 & Store 2).
 * Enforces CHIPAKK_SHIPROCKET_ENABLED=true gate for Store 1 external carrier writes.
 */
const resolveAdminShiprocketContext = async (req, res, { requireOrder = true } = {}) => {
  const storeId = parseInt(req.storeId, 10) || 1;
  if (storeId !== 1 && storeId !== 2) {
    sendError(res, 'Shiprocket operations are supported only for Store 1 and Store 2.', 403);
    return null;
  }
  const srCfg = shiprocketService.getShiprocketConfig(storeId);
  if (storeId === 1 && !srCfg.enabled) {
    sendError(res, 'Store 1 Shiprocket external writes are disabled until seller credentials, pickup location, and webhook verification are complete (CHIPAKK_SHIPROCKET_ENABLED=false).', 403);
    return null;
  }
  if (!requireOrder) return { storeId, meta: null };
  let meta = null;
  if (storeId === 2) {
    meta = await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge);
  } else {
    const ord = await orderService.getOrderById(req.params.id, 1).catch(() => null);
    if (ord) meta = { order: ord, numericId: ord.id, isCustomForge: false };
  }
  if (!meta) {
    sendError(res, `Store ${storeId} order not found.`, 404);
    return null;
  }
  return { storeId, meta };
};

/**
 * Admin (Store 1 & Store 2): Assign Shiprocket AWB for existing Shipment
 * POST /api/admin/orders/:id/shiprocket-awb
 */
const adminShiprocketAssignAwbHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res);
    if (!ctx) return;
    const { storeId, meta } = ctx;

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.assignShiprocketAwbForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      courierId: req.body?.courier_id || null,
      storeId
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
 * Admin (Store 1 & Store 2): Schedule Shiprocket Courier Pickup
 * POST /api/admin/orders/:id/shiprocket-pickup
 */
const adminShiprocketSchedulePickupHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res);
    if (!ctx) return;
    const { storeId, meta } = ctx;

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.scheduleShiprocketPickupForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      pickupDate: req.body?.pickup_date || null,
      storeId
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
 * Admin (Store 1 & Store 2): Generate Shiprocket Shipping Label
 * POST /api/admin/orders/:id/shiprocket-label
 */
const adminShiprocketLabelHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res);
    if (!ctx) return;
    const { storeId, meta } = ctx;

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.generateShiprocketLabelForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      storeId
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
 * Admin (Store 1 & Store 2): Generate Shiprocket Manifest
 * POST /api/admin/orders/:id/shiprocket-manifest
 */
const adminShiprocketManifestHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res);
    if (!ctx) return;
    const { storeId, meta } = ctx;

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.generateShiprocketManifestForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      storeId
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
 * Admin (Store 1 & Store 2): Reconcile Live Shiprocket Tracking State
 * POST /api/admin/orders/:id/shiprocket-track
 */
const adminShiprocketTrackHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res);
    if (!ctx) return;
    const { storeId, meta } = ctx;

    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.reconcileShiprocketTrackingForOrder({
      orderId: meta.numericId,
      isCustomForge: meta.isCustomForge,
      storeId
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
 * Admin (Store 1 & Store 2): Cancel Shiprocket Order
 * POST /api/admin/orders/:id/shiprocket-cancel
 */
const adminShiprocketCancelHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res, { requireOrder: false });
    if (!ctx) return;
    const { storeId } = ctx;
    const meta = storeId === 2
      ? await resolveStore2OrderMeta(req.params.id, req.body?.is_custom_forge).catch(() => null)
      : await orderService.getOrderById(req.params.id, 1).then((ord) => (ord ? { order: ord, numericId: ord.id, isCustomForge: false } : null)).catch(() => null);
    const magicCheckoutService = require('../services/magicCheckoutService');
    const result = await magicCheckoutService.cancelShiprocketForOrder({
      orderId: meta?.numericId || req.params.id,
      isCustomForge: meta?.isCustomForge || Boolean(req.body?.is_custom_forge),
      shiprocketOrderId: req.body?.shiprocket_order_id || meta?.order?.shiprocket_order_id || null,
      storeId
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
 * Admin (Store 1 & Store 2): Fetch Configured Shiprocket Pickup Locations
 * GET /api/admin/shiprocket/pickup-locations
 */
const adminShiprocketPickupLocationsHandler = async (req, res, next) => {
  try {
    const ctx = await resolveAdminShiprocketContext(req, res, { requireOrder: false });
    if (!ctx) return;
    const result = await shiprocketService.fetchPickupLocations({ storeId: ctx.storeId });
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
    const { reason, is_custom_forge } = req.body || {};
    const paymentService = require('../services/paymentService');

    const { amountPaise, idempotencyKey } = paymentService.parseStrictRefundRequest({
      body: req.body || {},
      headers: req.headers || {}
    });

    const rawId = String(req.params.id || '').trim();
    const isCf = storeId === 2 && (rawId.startsWith('CF-') || Boolean(is_custom_forge));

    const result = await paymentService.processOrderRefund({
      orderId: rawId,
      isCustomForge: isCf,
      ...(amountPaise !== undefined ? { amountPaise } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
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
          new_status: result.payment_status || 'refunded'
        }
      ).catch((err) => console.error('[Audit Log Error]', err.message));
    }

    return sendSuccess(res, result, 'Razorpay refund initiated successfully');
  } catch (error) {
    const errStatus = error.statusCode || (Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : null);
    if (errStatus) {
      return sendError(res, error.message, errStatus);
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

