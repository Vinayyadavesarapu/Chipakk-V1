const { pool } = require('../config/database');
const razorpayService = require('./razorpayService');
const customForgeService = require('./customForgeService');

/**
 * CHIPAKK — Payment Service Layer
 *
 * Handles order payment eligibility, Razorpay payment order initiation,
 * server-side signature verification, and idempotent webhook reconciliation.
 *
 * CORE PRINCIPLE: The browser is NEVER authoritative for payment success.
 */

/**
 * Helper: Find MySQL user by Firebase UID
 */
const findUserByFirebaseUid = async (firebaseUid, connection = pool) => {
  if (!firebaseUid) return null;
  const [rows] = await connection.execute(
    'SELECT id, email FROM users WHERE firebase_uid = ? LIMIT 1',
    [firebaseUid]
  );
  return rows[0] || null;
};

/**
 * Helper: Convert store-specific order total to paise for gateway and payments table.
 * Store 1 (CHIPAKK): total_price is in whole INR rupees -> total_price * 100 paise.
 * Store 2 (THE MARSHANS): total_price is in integer paise -> total_price paise.
 */
const toGatewayPaise = (rawTotalPrice, storeId) => {
  const isStore2 = parseInt(storeId, 10) === 2;
  const num = parseInt(rawTotalPrice, 10) || 0;
  return isStore2 ? num : (num * 100);
};

/**
 * Promote reserved coupon redemption to consumed upon successful payment verification.
 */
const promoteCouponReservation = async (orderId, connection = pool) => {
  try {
    // FOR UPDATE: verifyPayment (browser-triggered) and handleWebhook (Razorpay server-to-server) can both fire
    // for the same order and both call this inside their own transaction. Without a lock here, both could read
    // status='reserved' before either commits, then both blindly increment coupons.usage_count -- over-counting
    // redemptions and potentially tripping usage_limit for legitimate future customers. Locking these rows makes
    // the second caller block until the first commits, then re-read the now-'consumed' rows and see none to act on.
    const [usageRows] = await connection.execute(
      "SELECT id, coupon_id FROM coupon_usage WHERE order_id = ? AND status = 'reserved' FOR UPDATE",
      [orderId]
    );
    if (usageRows && usageRows.length > 0) {
      await connection.execute(
        "UPDATE coupon_usage SET status = 'consumed' WHERE order_id = ? AND status = 'reserved'",
        [orderId]
      );
      for (const row of usageRows) {
        await connection.execute(
          'UPDATE coupons SET usage_count = usage_count + 1 WHERE id = ?',
          [row.coupon_id]
        );
      }
    }
  } catch (err) {
    // If status column doesn't exist or table missing, fail gracefully
  }
};

/**
 * Release reserved coupon redemption upon payment failure or order cancellation.
 */
const releaseCouponReservation = async (orderId, connection = pool) => {
  try {
    await connection.execute(
      "UPDATE coupon_usage SET status = 'released' WHERE order_id = ? AND status = 'reserved'",
      [orderId]
    );
  } catch (err) {
    // fail gracefully
  }
};

/**
 * Create a Gateway Payment Order for an eligible CHIPAKK order
 *
 * @param {number|string} orderId - Internal CHIPAKK order ID
 * @param {Object} firebaseUser - Verified customer Firebase auth token payload
 */
const createPaymentOrder = async (orderId, firebaseUser, reqStoreId) => {
  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;
  if (!isNumeric && (!orderId || typeof orderId !== 'string' || !orderId.trim())) {
    const err = new Error('Invalid order ID provided.');
    err.status = 400;
    throw err;
  }

  let order = null;
  let orderStoreId = 1;
  let isCustomForge = false;

  const cleanIdStr = String(orderId).trim();
  const isCfOrderNumber = cleanIdStr.startsWith('CF-');
  const parsedReqStoreId = reqStoreId !== undefined && reqStoreId !== null ? parseInt(reqStoreId, 10) : null;

  // 1. If explicit Custom Forge order number or Store 2 active: check custom_forge_orders first
  if (isCfOrderNumber || parsedReqStoreId === 2) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_name, customer_phone,
                shipping_address, payment_method, payment_status, production_status AS fulfillment_status,
                total_price, gateway_order_id, store_id
         FROM custom_forge_orders
         WHERE (order_number = ? OR (id = ? AND store_id = 2)) AND store_id = 2
         LIMIT 1`,
        [cleanIdStr, isNumeric ? numId : 0]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {}
  }

  // 2. Try loading order from retail orders table if numeric and not already matched
  if (!order && isNumeric) {
    const storeFilterSql = (parsedReqStoreId === 2)
      ? ' AND COALESCE(store_id, 1) = 2'
      : (parsedReqStoreId === 1 ? ' AND COALESCE(store_id, 1) = 1' : '');

    const [orderRows] = await pool.execute(
      `SELECT id, order_number, customer_id, customer_email, customer_name,
              shipping_address, payment_method, payment_status, fulfillment_status,
              total_price, gateway_order_id, COALESCE(store_id, 1) AS store_id
       FROM orders
       WHERE id = ?${storeFilterSql}
       LIMIT 1`,
      [numId]
    );

    if (orderRows && orderRows.length > 0) {
      order = orderRows[0];
      orderStoreId = parseInt(order.store_id, 10) || 1;
      isCustomForge = false;
    }
  }

  // 3. Fallback: If not found in retail orders, check dedicated custom_forge_orders (Store 2)
  if (!order) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_name, customer_phone,
                shipping_address, payment_method, payment_status, production_status AS fulfillment_status,
                total_price, gateway_order_id, store_id
         FROM custom_forge_orders
         WHERE (id = ? OR order_number = ?) AND store_id = 2
         LIMIT 1`,
        [isNumeric ? numId : 0, cleanIdStr]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {
      // Custom Forge table may not exist if migration is pending
    }
  }

  if (!order) {
    const err = new Error('Order not found.');
    err.status = 404;
    throw err;
  }

  // 2. Enforce supported stores: Store 1 (CHIPAKK) and Store 2 (THE MARSHANS)
  if (orderStoreId !== 1 && orderStoreId !== 2) {
    const err = new Error('Razorpay payment gateway is supported for Store 1 and Store 2 only.');
    err.status = 403;
    throw err;
  }

  // Cross-store isolation check
  if (reqStoreId !== undefined && reqStoreId !== null) {
    const parsedReqStoreId = parseInt(reqStoreId, 10);
    if (!isNaN(parsedReqStoreId) && parsedReqStoreId !== orderStoreId) {
      const err = new Error('Cross-store order access denied.');
      err.status = 403;
      throw err;
    }
  }

  // 3. Verify order ownership
  let user = await findUserByFirebaseUid(firebaseUser.uid);
  const emailVerified = Boolean(
    firebaseUser.emailVerified ||
    firebaseUser.email_verified ||
    firebaseUser.token?.email_verified
  );
  const isOwner = (user && order.customer_id && Number(user.id) === Number(order.customer_id)) ||
                  (order.customer_email && firebaseUser.email && emailVerified && order.customer_email.toLowerCase() === firebaseUser.email.toLowerCase()) ||
                  (order.customer_phone && firebaseUser.token?.phone_number && order.customer_phone === firebaseUser.token?.phone_number);

  if (!isOwner) {
    const err = new Error('Access denied. You do not have permission to pay for this order.');
    err.status = 403;
    throw err;
  }

  // 4. Verify payment eligibility
  if (order.payment_status === 'paid') {
    return {
      already_paid: true,
      order_id: order.id,
      order_number: order.order_number,
      payment_status: 'paid',
      message: 'This order has already been paid.'
    };
  }

  if (order.fulfillment_status === 'cancelled') {
    const err = new Error('This order has been cancelled and cannot be paid.');
    err.status = 400;
    throw err;
  }

  const rawTotalPrice = parseInt(order.total_price, 10);
  if (isNaN(rawTotalPrice) || rawTotalPrice <= 0) {
    const err = new Error('Order total must be greater than zero to initiate payment.');
    err.status = 400;
    throw err;
  }

  // 4. Create or reuse Gateway Payment Order
  // Razorpay REST API strictly mandates amount in paise.
  // For Store 1 (CHIPAKK), DB stores whole rupees (e.g. ₹15 = DB 15).
  // We convert to paise ONLY when calling the Razorpay gateway (15 * 100 = 1500).
  const isStore2 = parseInt(order.store_id, 10) === 2 || isCustomForge;
  const amountPaiseForGateway = isStore2 ? rawTotalPrice : (rawTotalPrice * 100);

  let gatewayOrder;
  let canReuseGatewayOrder = false;

  if (order.gateway_order_id) {
    const paymentTable = isCustomForge ? 'custom_forge_payments' : 'payments';
    try {
      const [existingPay] = await pool.execute(
        `SELECT amount FROM ${paymentTable} WHERE gateway_order_id = ? AND order_id = ? ORDER BY id DESC LIMIT 1`,
        [order.gateway_order_id, order.id]
      );
      if (existingPay && existingPay.length > 0 && Number(existingPay[0].amount) === Number(amountPaiseForGateway)) {
        canReuseGatewayOrder = true;
      }
    } catch (_) {}
  }

  if (!razorpayService.isConfigured(orderStoreId)) {
    throw razorpayService.buildMissingGatewayConfigError(orderStoreId);
  }

  if (canReuseGatewayOrder) {
    // Reuse existing gateway order ONLY when the gateway order amount matches the current authoritative order total
    gatewayOrder = {
      gateway_order_id: order.gateway_order_id,
      amount: amountPaiseForGateway,
      currency: 'INR'
    };
  } else {
    // Create fresh Razorpay order server-to-server with exact authoritative amount
    gatewayOrder = await razorpayService.createRazorpayOrder({
      amountPaise: amountPaiseForGateway,
      receipt: order.order_number,
      notes: {
        order_id: String(order.id),
        order_number: order.order_number,
        customer_id: String(order.customer_id || ''),
        ...(isCustomForge ? { custom_forge: 'true' } : {})
      },
      storeId: orderStoreId
    });

    // 5. Record gateway order ID on the order and create payment attempt record
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      if (isCustomForge) {
        await connection.execute(
          'UPDATE custom_forge_orders SET gateway_order_id = ?, updated_at = NOW() WHERE id = ?',
          [gatewayOrder.gateway_order_id, order.id]
        );

        await connection.execute(
          `INSERT INTO custom_forge_payments (
            order_id, provider, gateway_order_id, amount, currency, status, created_at
          ) VALUES (?, 'razorpay', ?, ?, ?, 'created', NOW())`,
          [order.id, gatewayOrder.gateway_order_id, amountPaiseForGateway, gatewayOrder.currency || 'INR']
        );
      } else {
        await connection.execute(
          'UPDATE orders SET gateway_order_id = ?, updated_at = NOW() WHERE id = ?',
          [gatewayOrder.gateway_order_id, order.id]
        );

        // Insert payment record
        await connection.execute(
          `INSERT INTO payments (
            order_id, provider, gateway_order_id, amount, currency, status, created_at
          ) VALUES (?, 'razorpay', ?, ?, ?, 'created', NOW())`,
          [order.id, gatewayOrder.gateway_order_id, amountPaiseForGateway, gatewayOrder.currency || 'INR']
        );
      }

      await connection.commit();
    } catch (dbErr) {
      await connection.rollback();
      throw dbErr;
    } finally {
      connection.release();
    }
  }

  // Parse phone from shipping address if available
  let phone = order.customer_phone || '';
  if (!phone) {
    try {
      const addr = typeof order.shipping_address === 'string'
        ? JSON.parse(order.shipping_address)
        : order.shipping_address;
      phone = addr?.phone || '';
    } catch (e) {}
  }

  const checkoutConfigId = razorpayService.getCheckoutConfigId(orderStoreId);

  // 6. Return only safe public checkout configuration to browser
  return {
    already_paid: false,
    key_id: razorpayService.getKeyId(orderStoreId),
    gateway_order_id: gatewayOrder.gateway_order_id,
    amount: gatewayOrder.amount, // in paise
    currency: gatewayOrder.currency || 'INR',
    order_id: order.id,
    order_number: order.order_number,
    customer_name: order.customer_name || '',
    customer_email: order.customer_email || '',
    customer_phone: phone,
    ...(checkoutConfigId ? { checkout_config_id: checkoutConfigId } : {})
  };
};

/**
 * Verify Customer Payment Signature (Called by browser on successful checkout popup completion)
 *
 * @param {Object} params
 * @param {number|string} params.order_id - Internal CHIPAKK order ID
 * @param {string} params.razorpay_order_id
 * @param {string} params.razorpay_payment_id
 * @param {string} params.razorpay_signature
 * @param {Object} firebaseUser - Verified customer Firebase auth token payload
 */
const verifyPayment = async (params, firebaseUser, reqStoreId) => {
  const { order_id, razorpay_order_id, razorpay_payment_id, razorpay_signature } = params;

  const numId = parseInt(order_id, 10);
  const isNumeric = !isNaN(numId) && numId > 0;
  if (!isNumeric && (!order_id || typeof order_id !== 'string' || !order_id.trim())) {
    const err = new Error('Invalid order ID provided.');
    err.status = 400;
    throw err;
  }

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    const err = new Error('Missing required payment verification parameters.');
    err.status = 400;
    throw err;
  }

  let order = null;
  let orderStoreId = 1;
  let isCustomForge = false;

  const cleanIdStr = String(order_id).trim();
  const isCfOrderNumber = cleanIdStr.startsWith('CF-');
  const parsedReqStoreId = reqStoreId !== undefined && reqStoreId !== null ? parseInt(reqStoreId, 10) : null;

  // 1. If explicit Custom Forge order number or Store 2 active: check custom_forge_orders first
  if (isCfOrderNumber || parsedReqStoreId === 2) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_phone, total_price,
                payment_status, production_status AS fulfillment_status, gateway_order_id, store_id
         FROM custom_forge_orders
         WHERE (order_number = ? OR (id = ? AND store_id = 2)) AND store_id = 2
         LIMIT 1`,
        [cleanIdStr, isNumeric ? numId : 0]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {}
  }

  // 2. Try loading order from retail orders table if numeric
  if (!order && isNumeric) {
    const storeFilterSql = (parsedReqStoreId === 2)
      ? ' AND COALESCE(store_id, 1) = 2'
      : (parsedReqStoreId === 1 ? ' AND COALESCE(store_id, 1) = 1' : '');

    const [orderRows] = await pool.execute(
      `SELECT id, order_number, customer_id, customer_email, total_price,
              payment_status, fulfillment_status, gateway_order_id, COALESCE(store_id, 1) AS store_id
       FROM orders
       WHERE id = ?${storeFilterSql}
       LIMIT 1`,
      [numId]
    );

    if (orderRows && orderRows.length > 0) {
      order = orderRows[0];
      orderStoreId = parseInt(order.store_id, 10) || 1;
      isCustomForge = false;
    }
  }

  // 3. Fallback: check custom_forge_orders (Store 2)
  if (!order) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_phone, total_price,
                payment_status, production_status AS fulfillment_status, gateway_order_id, store_id
         FROM custom_forge_orders
         WHERE (id = ? OR order_number = ?) AND store_id = 2
         LIMIT 1`,
        [isNumeric ? numId : 0, cleanIdStr]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {}
  }

  if (!order) {
    const err = new Error('Order not found.');
    err.status = 404;
    throw err;
  }

  // 2. Enforce supported stores: Store 1 (CHIPAKK) and Store 2 (THE MARSHANS)
  if (orderStoreId !== 1 && orderStoreId !== 2) {
    const err = new Error('Razorpay payment verification is supported for Store 1 and Store 2 only.');
    err.status = 403;
    throw err;
  }

  // Cross-store isolation check
  if (reqStoreId !== undefined && reqStoreId !== null) {
    const parsedReqStoreId = parseInt(reqStoreId, 10);
    if (!isNaN(parsedReqStoreId) && parsedReqStoreId !== orderStoreId) {
      const err = new Error('Cross-store order access denied.');
      err.status = 403;
      throw err;
    }
  }

  // 3. Idempotent check: if order is already paid, return safely
  if (order.payment_status === 'paid') {
    return {
      success: true,
      already_paid: true,
      payment_status: 'paid',
      order_id: order.id,
      order_number: order.order_number
    };
  }

  const rawTotalPrice = parseInt(order.total_price, 10) || 0;
  const isStore2 = parseInt(order.store_id, 10) === 2 || isCustomForge;
  const amountPaise = isStore2 ? rawTotalPrice : (rawTotalPrice * 100);

  // 4. Verify client amount and currency if provided
  if (params.currency !== undefined && params.currency !== null && String(params.currency).trim() !== '') {
    if (String(params.currency).trim().toUpperCase() !== 'INR') {
      const err = new Error('Unsupported payment currency. Only INR is accepted.');
      err.status = 400;
      throw err;
    }
  }

  if (params.amount !== undefined && params.amount !== null) {
    const clientAmount = parseInt(params.amount, 10);
    if (!isNaN(clientAmount) && clientAmount !== amountPaise) {
      const err = new Error('Payment amount mismatch.');
      err.status = 400;
      throw err;
    }
  }

  // 5. Verify order ownership
  let user = await findUserByFirebaseUid(firebaseUser.uid);
  const emailVerified = Boolean(
    firebaseUser.emailVerified ||
    firebaseUser.email_verified ||
    firebaseUser.token?.email_verified
  );
  const isOwner = (user && order.customer_id && Number(user.id) === Number(order.customer_id)) ||
                  (order.customer_email && firebaseUser.email && emailVerified && order.customer_email.toLowerCase() === firebaseUser.email.toLowerCase()) ||
                  (order.customer_phone && firebaseUser.token?.phone_number && order.customer_phone === firebaseUser.token?.phone_number);

  if (!isOwner) {
    const err = new Error('Access denied. You cannot verify payment for this order.');
    err.status = 403;
    throw err;
  }

  // 6. Verify gateway order ID exists and matches
  if (!order.gateway_order_id || typeof order.gateway_order_id !== 'string' || !order.gateway_order_id.trim()) {
    const err = new Error('No gateway order is associated with this order.');
    err.status = 400;
    throw err;
  }

  if (order.gateway_order_id !== razorpay_order_id) {
    const err = new Error('Gateway order identifier mismatch.');
    err.status = 400;
    throw err;
  }

  // 7. Prevent duplicate gateway_payment_id reuse across different orders
  const paymentsTable = isCustomForge ? 'custom_forge_payments' : 'payments';
  const [existingPayment] = await pool.execute(
    `SELECT id, order_id, status FROM ${paymentsTable} WHERE gateway_payment_id = ? LIMIT 1`,
    [razorpay_payment_id]
  );
  if (existingPayment && existingPayment.length > 0) {
    const ep = existingPayment[0];
    if (Number(ep.order_id) !== Number(order.id)) {
      const err = new Error('Payment ID is already associated with another order.');
      err.status = 409;
      throw err;
    }
    if (ep.status === 'captured') {
      return {
        success: true,
        already_paid: true,
        payment_status: 'paid',
        order_id: order.id,
        order_number: order.order_number
      };
    }
  }

  // 8. Verify cryptographic signature
  const isValid = razorpayService.verifyPaymentSignature({
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    storeId: orderStoreId
  });

  if (!isValid) {
    // Record failed verification attempt for security auditing
    try {
      if (isCustomForge) {
        await pool.execute(
          `INSERT INTO custom_forge_payments (
            order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
            amount, currency, status, error_code, error_description, created_at
          ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'failed', 'INVALID_SIGNATURE', 'Cryptographic signature mismatch', NOW())`,
          [order.id, razorpay_order_id, razorpay_payment_id, razorpay_signature, amountPaise]
        );
      } else {
        await pool.execute(
          `INSERT INTO payments (
            order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
            amount, currency, status, error_code, error_description, created_at
          ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'failed', 'INVALID_SIGNATURE', 'Cryptographic signature mismatch', NOW())
          ON DUPLICATE KEY UPDATE status = 'failed', error_code = 'INVALID_SIGNATURE', updated_at = NOW()`,
          [order.id, razorpay_order_id, razorpay_payment_id, razorpay_signature, amountPaise]
        );
        // Release coupon reservation on failure
        await releaseCouponReservation(order.id);
      }
    } catch (e) {}

    const err = new Error('Payment signature verification failed. The payment could not be validated.');
    err.status = 400;
    throw err;
  }

  // 9. Update Order and Payment records atomically to PAID
  if (isCustomForge) {
    await customForgeService.recordCustomForgePaymentSuccess({
      orderId: order.id,
      gatewayOrderId: razorpay_order_id,
      gatewayPaymentId: razorpay_payment_id,
      gatewaySignature: razorpay_signature,
      amountPaise,
      method: params.method || 'card',
      actor: 'Customer Checkout'
    });

    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      const updatedCf = await customForgeService.getCustomForgeOrderByIdInternal(order.id).catch(() => null);
      whatsappNotificationService.notifyOrderConfirmation({
        order: updatedCf || order,
        orderId: order.id,
        storeId: 2,
        isCustomForge: true,
        paymentUpdated: true
      }).catch(() => {});
    } catch (_) {}

    return {
      success: true,
      payment_status: 'paid',
      order_id: order.id,
      order_number: order.order_number
    };
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.execute(
      `UPDATE orders
       SET payment_status = 'paid',
           payment_method = 'RAZORPAY',
           fulfillment_status = CASE WHEN fulfillment_status IN ('pending', 'pending_payment') THEN 'processing' ELSE fulfillment_status END,
           updated_at = NOW()
       WHERE id = ?`,
      [order.id]
    );

    // Insert or update payment record without swallowing errors
    await connection.execute(
      `INSERT INTO payments (
        order_id, provider, gateway_order_id, gateway_payment_id, gateway_signature,
        amount, currency, status, created_at
      ) VALUES (?, 'razorpay', ?, ?, ?, ?, 'INR', 'captured', NOW())
      ON DUPLICATE KEY UPDATE
        status = 'captured',
        gateway_signature = VALUES(gateway_signature),
        updated_at = NOW()`,
      [order.id, razorpay_order_id, razorpay_payment_id, razorpay_signature, amountPaise]
    );

    // Promote reserved coupon to consumed and increment usage
    await promoteCouponReservation(order.id, connection);

    await connection.commit();
  } catch (dbErr) {
    await connection.rollback();
    throw dbErr;
  } finally {
    connection.release();
  }

  // Asynchronously dispatch WhatsApp order confirmation for verified payment (Store 1 & Store 2)
  if (orderStoreId === 1 || orderStoreId === 2) {
    try {
      const whatsappNotificationService = require('./whatsappNotificationService');
      const orderService = require('./orderService');
      const updatedOrder = await orderService.getOrderById(order.id, orderStoreId).catch(() => null);
      whatsappNotificationService.notifyOrderConfirmation({
        order: updatedOrder || order,
        orderId: order.id,
        storeId: orderStoreId,
        isCustomForge: false,
        paymentUpdated: true
      }).catch(() => {});
    } catch (_) {}
  }

  return {
    success: true,
    payment_status: 'paid',
    order_id: order.id,
    order_number: order.order_number
  };
};

/**
 * Handle Gateway Webhook Asynchronously with Cryptographic Verification and Idempotency
 *
 * @param {string} rawBody - Unparsed request body string
 * @param {string} signatureHeader - Value of 'x-razorpay-signature'
 */
const handleWebhook = async (rawBody, signatureHeader) => {
  // 1. Verify webhook signature
  const isValid = razorpayService.verifyWebhookSignature({
    rawBody,
    signature: signatureHeader
  });

  if (!isValid) {
    const err = new Error('Invalid webhook signature.');
    err.status = 400;
    throw err;
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (e) {
    const err = new Error('Malformed webhook JSON payload.');
    err.status = 400;
    throw err;
  }

  const eventId = event.event_id || event.id || '';
  const eventType = event.event || '';

  // Safe non-sensitive logging
  console.log(`[Payment Webhook] Processing event: ${eventType} (ID: ${eventId})`);

  // 2. Idempotency check via raw_event_reference
  if (eventId) {
    try {
      const [existing] = await pool.execute(
        'SELECT id, status FROM payments WHERE raw_event_reference = ? LIMIT 1',
        [eventId]
      );
      if (existing && existing.length > 0) {
        console.log(`[Payment Webhook] Event ${eventId} already processed. Skipping duplicate.`);
        return { status: 'already_processed', event_id: eventId };
      }
    } catch (e) {}
  }

  // 3. Handle Supported Webhook Events
  if (eventType === 'payment.captured' || eventType === 'order.paid') {
    const paymentEntity = event.payload?.payment?.entity || {};
    const gatewayOrderId = paymentEntity.order_id || event.payload?.order?.entity?.id || '';
    const gatewayPaymentId = paymentEntity.id || '';
    const amountPaise = paymentEntity.amount || 0;
    const method = paymentEntity.method || '';

    if (!gatewayOrderId) {
      console.warn('[Payment Webhook] No gateway order_id found in payment.captured payload.');
      return { status: 'skipped', reason: 'no_order_id' };
    }

    // Lookup order by gateway_order_id or notes.order_id
    let order = null;
    let isCustomForge = false;
    const [orderRows] = await pool.execute(
      'SELECT id, order_number, store_id, total_price, payment_status, fulfillment_status FROM orders WHERE gateway_order_id = ? LIMIT 1',
      [gatewayOrderId]
    );

    if (orderRows && orderRows.length > 0) {
      order = orderRows[0];
    } else if (paymentEntity.notes?.order_id) {
      const [orderById] = await pool.execute(
        'SELECT id, order_number, store_id, total_price, payment_status, fulfillment_status FROM orders WHERE id = ? LIMIT 1',
        [parseInt(paymentEntity.notes.order_id, 10)]
      );
      if (orderById && orderById.length > 0) order = orderById[0];
    }

    // If not found in retail orders, check custom_forge_orders
    if (!order) {
      try {
        const [cfRows] = await pool.execute(
          'SELECT id, order_number, store_id, total_price, payment_status FROM custom_forge_orders WHERE gateway_order_id = ? LIMIT 1',
          [gatewayOrderId]
        );
        if (cfRows && cfRows.length > 0) {
          order = cfRows[0];
          isCustomForge = true;
        } else if (paymentEntity.notes?.order_id) {
          const cfId = parseInt(paymentEntity.notes.order_id, 10);
          if (!isNaN(cfId) && cfId > 0) {
            const [cfById] = await pool.execute(
              'SELECT id, order_number, store_id, total_price, payment_status FROM custom_forge_orders WHERE id = ? LIMIT 1',
              [cfId]
            );
            if (cfById && cfById.length > 0) {
              order = cfById[0];
              isCustomForge = true;
            }
          }
        }
      } catch (_) {}
    }

    if (!order) {
      console.warn(`[Payment Webhook] Order not found for gateway order: ${gatewayOrderId}`);
      return { status: 'order_not_found', gateway_order_id: gatewayOrderId };
    }

    // Re-verify webhook signature strictly against the resolved store's own webhook secret
    // so Store 1's webhook secret cannot authorize Store 2 orders (or vice versa).
    const resolvedOrderStoreId = isCustomForge ? 2 : (parseInt(order.store_id, 10) || 1);
    const isStoreWebhookValid = razorpayService.verifyWebhookSignature({
      rawBody,
      signature: signatureHeader,
      storeId: resolvedOrderStoreId
    });
    if (!isStoreWebhookValid) {
      const err = new Error('Invalid webhook signature for store.');
      err.status = 400;
      throw err;
    }

    if (order.payment_status === 'paid') {
      console.log(`[Payment Webhook] Order #${order.order_number} already marked paid.`);
      return { status: 'already_paid', order_number: order.order_number };
    }

    // Verify captured currency & amount in paise match expected gateway amount
    if (paymentEntity.currency && String(paymentEntity.currency).trim().toUpperCase() !== 'INR') {
      console.warn(`[Payment Webhook] Unsupported currency '${paymentEntity.currency}' for order #${order.order_number}`);
      return { status: 'currency_mismatch', reason: 'unsupported_currency', order_id: order.id };
    }

    const rawTotalPrice = parseInt(order.total_price, 10) || 0;
    const isStore2 = parseInt(order.store_id, 10) === 2 || isCustomForge;
    const expectedPaise = isStore2 ? rawTotalPrice : (rawTotalPrice * 100);

    if (amountPaise < expectedPaise) {
      console.warn(`[Payment Webhook] Underpaid amount for order #${order.order_number}: captured ${amountPaise} < expected ${expectedPaise}`);
      return { status: 'amount_mismatch', reason: 'underpaid', order_id: order.id };
    }

    if (isCustomForge) {
      await customForgeService.recordCustomForgePaymentSuccess({
        orderId: order.id,
        gatewayOrderId,
        gatewayPaymentId,
        gatewaySignature: signatureHeader,
        amountPaise,
        method,
        actor: 'Razorpay Webhook'
      });
      console.log(`[Payment Webhook] Successfully reconciled Custom Forge order #${order.order_number} to PAID.`);

      try {
        const whatsappNotificationService = require('./whatsappNotificationService');
        const updatedCf = await customForgeService.getCustomForgeOrderByIdInternal(order.id).catch(() => null);
        whatsappNotificationService.notifyOrderConfirmation({
          order: updatedCf || order,
          orderId: order.id,
          storeId: 2,
          isCustomForge: true,
          paymentUpdated: true
        }).catch(() => {});
      } catch (_) {}

      return { status: 'reconciled', order_number: order.order_number, payment_status: 'paid' };
    }

    // Atomic update for retail orders
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      await connection.execute(
        `UPDATE orders
         SET payment_status = 'paid',
             payment_method = 'RAZORPAY',
             fulfillment_status = CASE WHEN fulfillment_status IN ('pending', 'pending_payment') THEN 'processing' ELSE fulfillment_status END,
             updated_at = NOW()
         WHERE id = ?`,
        [order.id]
      );

      try {
        await connection.execute(
          `INSERT INTO payments (
            order_id, provider, gateway_order_id, gateway_payment_id,
            amount, currency, status, method, raw_event_reference, created_at
          ) VALUES (?, 'razorpay', ?, ?, ?, 'INR', 'captured', ?, ?, NOW())
          ON DUPLICATE KEY UPDATE
            status = 'captured',
            method = VALUES(method),
            raw_event_reference = VALUES(raw_event_reference),
            updated_at = NOW()`,
          [order.id, gatewayOrderId, gatewayPaymentId, expectedPaise, method, eventId]
        );
      } catch (e) {
        if (e.status || e.code === 'WEBHOOK_SECRET_NOT_CONFIGURED') {
          throw e;
        }
      }

      // Promote reserved coupon to consumed and increment usage
      await promoteCouponReservation(order.id, connection);

      await connection.commit();
      console.log(`[Payment Webhook] Successfully reconciled order #${order.order_number} to PAID.`);

      const webhookStoreId = parseInt(order.store_id, 10) || 1;
      if (webhookStoreId === 1 || webhookStoreId === 2) {
        try {
          const whatsappNotificationService = require('./whatsappNotificationService');
          const orderService = require('./orderService');
          const updatedOrder = await orderService.getOrderById(order.id, webhookStoreId).catch(() => null);
          whatsappNotificationService.notifyOrderConfirmation({
            order: updatedOrder || order,
            orderId: order.id,
            storeId: webhookStoreId,
            isCustomForge: false,
            paymentUpdated: true
          }).catch(() => {});
        } catch (_) {}
      }
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    return { status: 'reconciled', order_number: order.order_number, payment_status: 'paid' };
  }

  if (eventType === 'payment.failed') {
    const paymentEntity = event.payload?.payment?.entity || {};
    const gatewayOrderId = paymentEntity.order_id || '';
    const gatewayPaymentId = paymentEntity.id || '';
    const errorCode = paymentEntity.error_code || 'GATEWAY_ERROR';
    const errorDesc = paymentEntity.error_description || 'Payment failed at gateway';

    if (gatewayOrderId) {
      try {
        const [orderRows] = await pool.execute(
          'SELECT id, order_number, store_id FROM orders WHERE gateway_order_id = ? LIMIT 1',
          [gatewayOrderId]
        );
        if (orderRows && orderRows.length > 0) {
          const ord = orderRows[0];
          const ordStoreId = parseInt(ord.store_id, 10) || 1;
          if (!razorpayService.verifyWebhookSignature({ rawBody, signature: signatureHeader, storeId: ordStoreId })) {
            const err = new Error('Invalid webhook signature for store.');
            err.status = 400;
            throw err;
          }
          await pool.execute(
            `INSERT INTO payments (
              order_id, provider, gateway_order_id, gateway_payment_id,
              amount, currency, status, error_code, error_description, raw_event_reference, created_at
            ) VALUES (?, 'razorpay', ?, ?, ?, 'INR', 'failed', ?, ?, ?, NOW())
            ON DUPLICATE KEY UPDATE
              status = 'failed',
              error_code = VALUES(error_code),
              error_description = VALUES(error_description),
              raw_event_reference = VALUES(raw_event_reference),
              updated_at = NOW()`,
            [ord.id, gatewayOrderId, gatewayPaymentId, paymentEntity.amount || 0, errorCode, errorDesc, eventId]
          );

          // Release coupon reservation on payment failure
          await releaseCouponReservation(ord.id);
        } else {
          // Check custom_forge_orders
          const [cfRows] = await pool.execute(
            'SELECT id, order_number, store_id FROM custom_forge_orders WHERE gateway_order_id = ? LIMIT 1',
            [gatewayOrderId]
          );
          if (cfRows && cfRows.length > 0) {
            if (!razorpayService.verifyWebhookSignature({ rawBody, signature: signatureHeader, storeId: 2 })) {
              const err = new Error('Invalid webhook signature for store.');
              err.status = 400;
              throw err;
            }
            const cfOrd = cfRows[0];
            await pool.execute(
              `INSERT INTO custom_forge_payments (
                order_id, provider, gateway_order_id, gateway_payment_id,
                amount, currency, status, error_code, error_description, created_at
              ) VALUES (?, 'razorpay', ?, ?, ?, 'INR', 'failed', ?, ?, NOW())`,
              [cfOrd.id, gatewayOrderId, gatewayPaymentId, paymentEntity.amount || 0, errorCode, errorDesc]
            );
          }
        }
      } catch (e) {
        if (e.status || e.code === 'WEBHOOK_SECRET_NOT_CONFIGURED') {
          throw e;
        }
      }
    }

    return { status: 'recorded_failure', event: eventType };
  }

  return { status: 'ignored', event: eventType };
};

/**
 * Get Authoritative Payment Status for an Order
 *
 * @param {number|string} orderId
 * @param {Object} firebaseUser
 */
const getPaymentStatus = async (orderId, firebaseUser, reqStoreId) => {
  const numId = parseInt(orderId, 10);
  const isNumeric = !isNaN(numId) && numId > 0;
  if (!isNumeric && (!orderId || typeof orderId !== 'string' || !orderId.trim())) {
    const err = new Error('Invalid order ID.');
    err.status = 400;
    throw err;
  }

  let order = null;
  let orderStoreId = 1;
  let isCustomForge = false;

  const cleanIdStr = String(orderId).trim();
  const isCfOrderNumber = cleanIdStr.startsWith('CF-');
  const parsedReqStoreId = reqStoreId !== undefined && reqStoreId !== null ? parseInt(reqStoreId, 10) : null;

  // 1. If explicit Custom Forge order number or Store 2 active: check custom_forge_orders first
  if (isCfOrderNumber || parsedReqStoreId === 2) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_phone, payment_method,
                payment_status, production_status AS fulfillment_status, total_price, gateway_order_id,
                store_id
         FROM custom_forge_orders
         WHERE (order_number = ? OR (id = ? AND store_id = 2)) AND store_id = 2
         LIMIT 1`,
        [cleanIdStr, isNumeric ? numId : 0]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {}
  }

  // 2. Try loading order from retail orders table if numeric
  if (!order && isNumeric) {
    const storeFilterSql = (parsedReqStoreId === 2)
      ? ' AND COALESCE(store_id, 1) = 2'
      : (parsedReqStoreId === 1 ? ' AND COALESCE(store_id, 1) = 1' : '');

    const [rows] = await pool.execute(
      `SELECT id, order_number, customer_id, customer_email, payment_method,
              payment_status, fulfillment_status, total_price, gateway_order_id,
              COALESCE(store_id, 1) AS store_id
       FROM orders
       WHERE id = ?${storeFilterSql}
       LIMIT 1`,
      [numId]
    );

    if (rows && rows.length > 0) {
      order = rows[0];
      orderStoreId = parseInt(order.store_id, 10) || 1;
    }
  }

  // 3. Fallback: check custom_forge_orders (Store 2)
  if (!order) {
    try {
      const [cfRows] = await pool.execute(
        `SELECT id, order_number, customer_id, customer_email, customer_phone, payment_method,
                payment_status, production_status AS fulfillment_status, total_price, gateway_order_id,
                store_id
         FROM custom_forge_orders
         WHERE (id = ? OR order_number = ?) AND store_id = 2
         LIMIT 1`,
        [isNumeric ? numId : 0, cleanIdStr]
      );

      if (cfRows && cfRows.length > 0) {
        order = cfRows[0];
        orderStoreId = 2;
        isCustomForge = true;
      }
    } catch (_) {}
  }

  if (!order) {
    const err = new Error('Order not found.');
    err.status = 404;
    throw err;
  }

  // Enforce supported stores: Store 1 (CHIPAKK) and Store 2 (THE MARSHANS)
  if (orderStoreId !== 1 && orderStoreId !== 2) {
    const err = new Error('Payment status query via Razorpay is supported for Store 1 and Store 2 only.');
    err.status = 403;
    throw err;
  }

  // Cross-store isolation check
  if (reqStoreId !== undefined && reqStoreId !== null) {
    const parsedReqStoreId = parseInt(reqStoreId, 10);
    if (!isNaN(parsedReqStoreId) && parsedReqStoreId !== orderStoreId) {
      const err = new Error('Cross-store order access denied.');
      err.status = 403;
      throw err;
    }
  }

  const user = await findUserByFirebaseUid(firebaseUser.uid);
  const emailVerified = Boolean(
    firebaseUser.emailVerified ||
    firebaseUser.email_verified ||
    firebaseUser.token?.email_verified
  );
  const isOwner = (user && order.customer_id && Number(user.id) === Number(order.customer_id)) ||
                  (order.customer_email && firebaseUser.email && emailVerified && order.customer_email.toLowerCase() === firebaseUser.email.toLowerCase()) ||
                  (order.customer_phone && firebaseUser.token?.phone_number && order.customer_phone === firebaseUser.token?.phone_number);

  if (!isOwner) {
    const err = new Error('Access denied.');
    err.status = 403;
    throw err;
  }

  return {
    order_id: order.id,
    order_number: order.order_number,
    payment_status: order.payment_status,
    fulfillment_status: order.fulfillment_status,
    payment_method: order.payment_method,
    total_price: order.total_price,
    gateway_order_id: order.gateway_order_id,
    ...(isCustomForge ? { is_custom_forge: true } : {})
  };
};

module.exports = {
  findUserByFirebaseUid,
  createPaymentOrder,
  verifyPayment,
  handleWebhook,
  getPaymentStatus,
  promoteCouponReservation,
  releaseCouponReservation,
  toGatewayPaise
};
