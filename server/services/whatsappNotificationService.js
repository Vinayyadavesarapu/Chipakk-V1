/**
 * WhatsApp Notification Service — THE MARSHANS (Store ID 2)
 * server/services/whatsappNotificationService.js
 *
 * Implements server-side Meta WhatsApp Cloud API integration for THE MARSHANS.
 *
 * Supported Approved Meta Templates:
 * 1. marshans_order_confirmation  (Triggered on verified Razorpay payment)
 * 2. marshans_shipping_update      (Triggered when order actually shipped)
 * 3. marshans_out_for_delivery     (Triggered when courier/admin marks out for delivery)
 * 4. marshans_order_delivered      (Triggered when delivery is confirmed)
 * 5. marshans_customer_feedback    (Triggered ~24h after confirmed delivery)
 *
 * Architectural & Safety Guarantees:
 * - Multi-Store Isolation: Exclusively activated for Store ID 2. Store ID 1 (CHIPAKK)
 *   is strictly excluded and never receives WhatsApp notifications or THE MARSHANS branding.
 * - Payment Gate: Order confirmation is sent ONLY for verified PAID payments.
 *   Pending and failed payments NEVER receive the order-placed confirmation.
 * - Meta Template Approval Gating: Gated by MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS.
 *   Live API calls are withheld unless status is 'APPROVED' and MARSHANS_WHATSAPP_ENABLED is true.
 * - Phone Validation: Normalizes Indian phone numbers (+91, leading 0, 10-digit mobile).
 * - Idempotency & Deduplication: In-memory lock and database unique constraint
 *   (store_id, event_type, order_id, is_custom_forge) prevent duplicate messages.
 * - Fault Tolerance: Fully non-blocking. An API or network failure NEVER fails checkout,
 *   payment reconciliation, or Admin operations.
 * - Secret Sanitization: Access tokens and credentials are never exposed in logs or API responses.
 */

const https = require('https');
const crypto = require('crypto');
const { pool } = require('../config/database');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');

// Supported Event Types
const EVENT_TYPES = {
  ORDER_CONFIRMATION: 'order_confirmation',
  SHIPPING_UPDATE: 'shipping_update',
  OUT_FOR_DELIVERY: 'out_for_delivery',
  ORDER_DELIVERED: 'order_delivered',
  CUSTOMER_FEEDBACK: 'customer_feedback'
};

// In-flight mutex set to prevent concurrent duplicate sends
const inFlightLocks = new Set();

// Bounded in-memory deduplication cache for Meta webhook at-least-once deliveries
const MAX_WEBHOOK_EVENT_CACHE_SIZE = 2000;
const processedWebhookEvents = new Map();

// Valid status transitions (failed may follow sent/delivered, never overwrite read)
const STATUS_RANK = {
  queued: 0,
  scheduled: 0,
  gated: 0,
  skipped: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 3
};
const VALID_WEBHOOK_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

/**
 * Builds the unique lock key for an event
 */
function getLockKey(storeId, eventType, orderId, isCustomForge) {
  return `${storeId}:${eventType}:${orderId}:${isCustomForge ? 1 : 0}`;
}

/**
 * Resolves current WhatsApp configuration from environment variables
 */
function getConfig() {
  const isEnabled = process.env.MARSHANS_WHATSAPP_ENABLED === 'true' || process.env.MARSHANS_WHATSAPP_ENABLED === true;
  const rawApproval = (process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS || 'PENDING').trim().toUpperCase();
  const isApproved = rawApproval === 'APPROVED';

  const phoneNumberId = (process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN || '').trim();
  const wabaId = (process.env.MARSHANS_WHATSAPP_WABA_ID || process.env.MARSHANS_WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
  const webhookVerifyToken = (process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
  const appSecret = (process.env.MARSHANS_WHATSAPP_APP_SECRET || '').trim();
  const languageCode = (process.env.MARSHANS_WHATSAPP_TEMPLATE_LANG || 'en').trim();
  const storefrontUrl = (process.env.MARSHANS_STOREFRONT_URL || 'https://themarshans.shop').replace(/\/$/, '');

  const templates = {
    [EVENT_TYPES.ORDER_CONFIRMATION]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION || process.env.MARSHANS_WHATSAPP_TEMPLATE_NAME || 'marshans_order_confirmation').trim(),
    [EVENT_TYPES.SHIPPING_UPDATE]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_SHIPPING_UPDATE || 'marshans_shipping_update').trim(),
    [EVENT_TYPES.OUT_FOR_DELIVERY]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY || 'marshans_out_for_delivery').trim(),
    [EVENT_TYPES.ORDER_DELIVERED]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_ORDER_DELIVERED || 'marshans_order_delivered').trim(),
    [EVENT_TYPES.CUSTOMER_FEEDBACK]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_CUSTOMER_FEEDBACK || 'marshans_customer_feedback').trim()
  };

  const hasCredentials = Boolean(phoneNumberId && accessToken);
  const isSendingActive = isEnabled && isApproved && hasCredentials;

  let activationState = 'ACTIVE';
  if (!isEnabled) {
    activationState = 'DISABLED';
  } else if (!hasCredentials) {
    activationState = 'CREDENTIALS_MISSING';
  } else if (!isApproved) {
    activationState = 'PENDING_APPROVAL';
  }

  return {
    isEnabled,
    approvalStatus: rawApproval,
    isApproved,
    hasCredentials,
    isSendingActive,
    activationState,
    phoneNumberId,
    accessToken,
    wabaId,
    webhookVerifyToken,
    appSecret,
    languageCode,
    storefrontUrl,
    templates
  };
}

/**
 * Checks if live outbound sending is active for Store 2
 */
function isSendingActive(storeId) {
  if (parseInt(storeId, 10) !== 2) return false;
  const cfg = getConfig();
  return cfg.isSendingActive;
}

/**
 * Normalizes customer phone number to WhatsApp international format (e.g. 919876543210)
 */
function resolveWhatsAppRecipientPhone(rawPhone) {
  if (!rawPhone) return null;
  const check = normalizeIndianPhoneNumber(rawPhone);
  if (!check.valid || !check.phone) return null;
  return `91${check.phone}`;
}

/**
 * Resolves customer name safely
 */
function resolveCustomerName(order) {
  if (!order) return 'Customer';
  const name = order.customer_name || (order.shipping_address && typeof order.shipping_address === 'object' && order.shipping_address.name);
  if (name && typeof name === 'string' && name.trim()) {
    return name.trim();
  }
  return 'Customer';
}

/**
 * Formats rupee amount string from order data
 */
function formatOrderTotalRupees(order, isCustomForge = false) {
  if (!order) return '₹0';
  if (order.total_price_rupees !== undefined) {
    return `₹${Number(order.total_price_rupees).toLocaleString('en-IN')}`;
  }
  const rawTotal = parseInt(order.total_price, 10) || 0;
  // Store 2 prices are in paise
  const rupees = Math.round(rawTotal / 100);
  return `₹${rupees.toLocaleString('en-IN')}`;
}

/**
 * Formats payment method for customer notification
 */
function formatPaymentMethod(paymentMethod) {
  const method = String(paymentMethod || '').trim().toUpperCase();
  if (method === 'UPI') return 'UPI (Prepaid)';
  if (method === 'CARD') return 'Debit/Credit Card (Prepaid)';
  if (method === 'NETBANKING') return 'Net Banking (Prepaid)';
  if (method === 'RAZORPAY' || method === 'ONLINE') return 'Online Payment (Prepaid)';
  return 'Prepaid';
}

/**
 * Safe database helper to check if whatsapp_notification_logs table exists
 */
let tableChecked = false;
let tableExists = false;
async function checkTableExists() {
  if (tableChecked) return tableExists;
  try {
    const [rows] = await pool.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' LIMIT 1"
    );
    tableExists = rows && rows.length > 0;
    tableChecked = true;
  } catch (_) {
    tableExists = false;
  }
  return tableExists;
}

/**
 * Checks if an event has already been recorded/sent for this order
 */
async function hasEventBeenRecorded(storeId, eventType, orderId, isCustomForge) {
  const hasTable = await checkTableExists();
  if (!hasTable) return false;

  try {
    const [rows] = await pool.execute(
      `SELECT id, status, meta_message_id, created_at
       FROM whatsapp_notification_logs
       WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
       LIMIT 1`,
      [storeId, eventType, orderId, isCustomForge ? 1 : 0]
    );
    return rows && rows.length > 0 ? rows[0] : false;
  } catch (err) {
    console.warn('[WhatsApp Service] Check recorded event error:', err.message);
    return false;
  }
}

/**
 * Logs or updates notification record in the database
 */
async function logNotificationRecord({
  storeId,
  orderId,
  orderNumber,
  isCustomForge,
  eventType,
  recipientPhone,
  customerName,
  templateName,
  templateLanguage,
  templateStatus,
  payload,
  metaMessageId = null,
  status = 'queued',
  errorMessage = null,
  scheduledAt = null,
  sentAt = null
}) {
  const hasTable = await checkTableExists();
  if (!hasTable) {
    return null;
  }

  try {
    const query = `
      INSERT INTO whatsapp_notification_logs (
        store_id, order_id, order_number, is_custom_forge, event_type,
        recipient_phone, customer_name, template_name, template_language,
        template_status, payload, meta_message_id, status, error_message,
        scheduled_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        recipient_phone = VALUES(recipient_phone),
        customer_name = VALUES(customer_name),
        template_name = VALUES(template_name),
        template_status = VALUES(template_status),
        payload = VALUES(payload),
        meta_message_id = COALESCE(VALUES(meta_message_id), meta_message_id),
        status = VALUES(status),
        error_message = VALUES(error_message),
        attempts = attempts + 1,
        scheduled_at = COALESCE(VALUES(scheduled_at), scheduled_at),
        sent_at = COALESCE(VALUES(sent_at), sent_at),
        updated_at = NOW()
    `;

    const params = [
      storeId,
      orderId,
      orderNumber,
      isCustomForge ? 1 : 0,
      eventType,
      recipientPhone,
      customerName,
      templateName,
      templateLanguage,
      templateStatus,
      payload ? JSON.stringify(payload) : null,
      metaMessageId,
      status,
      errorMessage,
      scheduledAt,
      sentAt
    ];

    const [result] = await pool.execute(query, params);
    return result.insertId || result.affectedRows;
  } catch (err) {
    console.warn('[WhatsApp Service] Failed to log notification record:', err.message);
    return null;
  }
}

/**
 * Builds Meta Cloud API template parameters according to template event type
 */
function buildTemplateBodyParameters(eventType, order, isCustomForge = false, extraData = {}) {
  const customerName = resolveCustomerName(order);
  const orderNumber = String(order.order_number || '');
  const cfg = getConfig();
  const orderUrl = `${cfg.storefrontUrl}/account/orders`;

  switch (eventType) {
    case EVENT_TYPES.ORDER_CONFIRMATION: {
      const orderTotal = formatOrderTotalRupees(order, isCustomForge);
      const paymentMethod = formatPaymentMethod(order.payment_method);
      const paymentStatus = 'Paid';
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: orderTotal },
        { type: 'text', text: paymentMethod },
        { type: 'text', text: paymentStatus },
        { type: 'text', text: orderUrl }
      ];
    }

    case EVENT_TYPES.SHIPPING_UPDATE: {
      const courier = (extraData.courier || order.courier || 'Velocity Express').trim();
      const trackingNo = (extraData.tracking_no || order.tracking_no || orderNumber).trim();
      const trackingUrl = extraData.tracking_url || orderUrl;
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: courier },
        { type: 'text', text: trackingNo },
        { type: 'text', text: trackingUrl }
      ];
    }

    case EVENT_TYPES.OUT_FOR_DELIVERY: {
      let deliveryCity = 'your address';
      if (order.shipping_address && typeof order.shipping_address === 'object') {
        deliveryCity = order.shipping_address.city || order.shipping_address.state || 'your address';
      }
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: deliveryCity },
        { type: 'text', text: orderUrl }
      ];
    }

    case EVENT_TYPES.ORDER_DELIVERED: {
      const deliveryDate = extraData.delivery_date || new Date().toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: deliveryDate },
        { type: 'text', text: orderUrl }
      ];
    }

    case EVENT_TYPES.CUSTOMER_FEEDBACK: {
      const reviewUrl = `${cfg.storefrontUrl}/review?order=${encodeURIComponent(orderNumber)}`;
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: reviewUrl }
      ];
    }

    default:
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber }
      ];
  }
}

/**
 * Builds the complete Meta Graph API payload
 */
function buildMetaMessagePayload({ recipientPhone, templateName, languageCode, parameters = [] }) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: recipientPhone,
    type: 'template',
    template: {
      name: templateName,
      language: {
        code: languageCode
      },
      components: [
        {
          type: 'body',
          parameters
        }
      ]
    }
  };
}

/**
 * Executes an HTTPS POST request to Meta Cloud API
 */
async function callMetaCloudApi(payload, cfg) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(payload);
    const options = {
      hostname: 'graph.facebook.com',
      port: 443,
      path: `/v21.0/${cfg.phoneNumberId}/messages`,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cfg.accessToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      },
      timeout: 10000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, body: parsed });
          } else {
            const errMsg = parsed?.error?.message || `Meta API returned HTTP ${res.statusCode}`;
            const err = new Error(errMsg);
            err.statusCode = res.statusCode;
            err.metaResponse = parsed;
            reject(err);
          }
        } catch (parseErr) {
          reject(new Error(`Failed to parse Meta API response: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('error', (err) => { reject(err); });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Meta Cloud API request timed out (10s)'));
    });

    req.write(postData);
    req.end();
  });
}

/**
 * Central notification dispatcher
 */
async function dispatchNotification({
  order,
  orderId,
  storeId,
  isCustomForge = false,
  eventType,
  extraData = {}
}) {
  try {
    const sId = parseInt(storeId, 10);

    // 1. Multi-Store Isolation Gate: Exclusively for Store 2 (THE MARSHANS)
    if (sId !== 2) {
      return {
        success: true,
        status: 'skipped',
        reason: 'STORE_ISOLATION_EXCLUDED',
        message: 'WhatsApp notifications are exclusively active for Store ID 2 (THE MARSHANS).'
      };
    }

    if (!order) {
      return {
        success: false,
        status: 'skipped',
        reason: 'ORDER_DATA_MISSING',
        message: 'Order data is required to dispatch WhatsApp notification.'
      };
    }

    const numOrderId = parseInt(orderId || order.id, 10);
    const orderNumber = String(order.order_number || '');

    // 2. In-flight lock deduplication
    const lockKey = getLockKey(sId, eventType, numOrderId, isCustomForge);
    if (inFlightLocks.has(lockKey)) {
      return {
        success: true,
        status: 'skipped',
        reason: 'IN_FLIGHT_LOCKED',
        message: `Notification for ${eventType} on order ${orderNumber} is already in flight.`
      };
    }
    inFlightLocks.add(lockKey);

    try {
      // 3. Database deduplication check
      const existing = await hasEventBeenRecorded(sId, eventType, numOrderId, isCustomForge);
      if (existing && (existing.status === 'sent' || existing.status === 'delivered')) {
        return {
          success: true,
          status: 'already_sent',
          meta_message_id: existing.meta_message_id,
          message: `Notification for ${eventType} on order ${orderNumber} has already been sent.`
        };
      }

      // 4. Resolve customer recipient phone number
      const candidatePhone = order.customer_phone ||
        (order.shipping_address && typeof order.shipping_address === 'object' && (order.shipping_address.phone || order.shipping_address.phoneNumber)) ||
        null;

      const recipientPhone = resolveWhatsAppRecipientPhone(candidatePhone);
      if (!recipientPhone) {
        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone: candidatePhone || 'UNKNOWN',
          customerName: resolveCustomerName(order),
          templateName: getConfig().templates[eventType] || 'unknown',
          templateLanguage: getConfig().languageCode,
          templateStatus: getConfig().approvalStatus,
          status: 'skipped',
          errorMessage: 'Valid Indian mobile phone number not found on order record.'
        });

        return {
          success: true,
          status: 'skipped',
          reason: 'PHONE_NUMBER_INVALID_OR_MISSING',
          message: 'Order has no valid 10-digit Indian recipient phone number.'
        };
      }

      // 5. Check configuration and gating
      const cfg = getConfig();
      const templateName = cfg.templates[eventType];
      const customerName = resolveCustomerName(order);
      const parameters = buildTemplateBodyParameters(eventType, order, isCustomForge, extraData);
      const metaPayload = buildMetaMessagePayload({
        recipientPhone,
        templateName,
        languageCode: cfg.languageCode,
        parameters
      });

      // 6. Template Approval Gate / Master Toggle Gate
      if (!cfg.isSendingActive) {
        const logStatus = cfg.activationState === 'PENDING_APPROVAL' ? 'gated' : 'skipped';
        const reasonMsg = cfg.activationState === 'PENDING_APPROVAL'
          ? `Meta template '${templateName}' is in review (${cfg.approvalStatus}). Outbound delivery held.`
          : `WhatsApp notifications are inactive (state: ${cfg.activationState}).`;

        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone,
          customerName,
          templateName,
          templateLanguage: cfg.languageCode,
          templateStatus: cfg.approvalStatus,
          payload: metaPayload,
          status: logStatus,
          errorMessage: reasonMsg
        });

        return {
          success: true,
          status: logStatus,
          activation_state: cfg.activationState,
          approval_status: cfg.approvalStatus,
          template_name: templateName,
          reason: reasonMsg
        };
      }

      // 7. Execute live dispatch to Meta Cloud API
      try {
        const apiRes = await callMetaCloudApi(metaPayload, cfg);
        const metaMessageId = apiRes.body?.messages?.[0]?.id || null;

        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone,
          customerName,
          templateName,
          templateLanguage: cfg.languageCode,
          templateStatus: cfg.approvalStatus,
          payload: metaPayload,
          metaMessageId,
          status: 'sent',
          sentAt: new Date()
        });

        return {
          success: true,
          status: 'sent',
          meta_message_id: metaMessageId,
          recipient: recipientPhone,
          template_name: templateName
        };
      } catch (sendErr) {
        console.error(`[WhatsApp Service Error] Failed to send ${eventType} to ${recipientPhone}:`, sendErr.message);

        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone,
          customerName,
          templateName,
          templateLanguage: cfg.languageCode,
          templateStatus: cfg.approvalStatus,
          payload: metaPayload,
          status: 'failed',
          errorMessage: sendErr.message
        });

        return {
          success: false,
          status: 'failed',
          error: sendErr.message
        };
      }
    } finally {
      inFlightLocks.delete(lockKey);
    }
  } catch (err) {
    console.error('[WhatsApp Service Dispatch Fatal Exception]', err);
    return {
      success: false,
      status: 'error',
      error: err.message
    };
  }
}

/**
 * 1. Order Confirmation Trigger
 * Strictly checks that payment_status is 'paid'.
 * Pending and failed payments MUST NOT receive order confirmation!
 */
async function notifyOrderConfirmation({ order, orderId, storeId = 2, isCustomForge = false, paymentUpdated = false }) {
  try {
    const sId = parseInt(storeId, 10);
    if (sId !== 2) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    if (!order) return { success: false, status: 'skipped', reason: 'ORDER_DATA_MISSING' };

    // STRICT PAYMENT REQUIREMENT: Pending or Failed orders NEVER receive order confirmation
    const paymentStatus = String(order.payment_status || '').trim().toLowerCase();
    if (paymentStatus !== 'paid') {
      return {
        success: true,
        status: 'skipped',
        reason: 'PAYMENT_NOT_PAID',
        message: `Order payment status is '${paymentStatus}'. Confirmation message withheld until verified payment.`
      };
    }

    return dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.ORDER_CONFIRMATION
    });
  } catch (err) {
    console.warn('[WhatsApp notifyOrderConfirmation Non-blocking Error]', err.message);
    return { success: false, status: 'error', error: err.message };
  }
}

/**
 * 2. Shipping Update Trigger
 * Triggered when order is marked shipped with tracking details
 */
async function notifyShippingUpdate({ order, orderId, storeId = 2, isCustomForge = false, trackingInfo = {} }) {
  try {
    const sId = parseInt(storeId, 10);
    if (sId !== 2) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    return dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.SHIPPING_UPDATE,
      extraData: trackingInfo
    });
  } catch (err) {
    console.warn('[WhatsApp notifyShippingUpdate Non-blocking Error]', err.message);
    return { success: false, status: 'error', error: err.message };
  }
}

/**
 * 3. Out for Delivery Trigger
 * Triggered when courier or Admin confirms out for delivery
 */
async function notifyOutForDelivery({ order, orderId, storeId = 2, isCustomForge = false }) {
  try {
    const sId = parseInt(storeId, 10);
    if (sId !== 2) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    return dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.OUT_FOR_DELIVERY
    });
  } catch (err) {
    console.warn('[WhatsApp notifyOutForDelivery Non-blocking Error]', err.message);
    return { success: false, status: 'error', error: err.message };
  }
}

/**
 * 4. Order Delivered Trigger
 * Triggered when delivery is confirmed. Also automatically schedules 24h feedback request.
 */
async function notifyOrderDelivered({ order, orderId, storeId = 2, isCustomForge = false, deliveryDate = null }) {
  try {
    const sId = parseInt(storeId, 10);
    if (sId !== 2) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    const deliveryResult = await dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.ORDER_DELIVERED,
      extraData: { delivery_date: deliveryDate }
    });

    // Automatically schedule feedback request for 24 hours later
    try {
      if (order) {
        const scheduledAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const customerName = resolveCustomerName(order);
        const candidatePhone = order.customer_phone ||
          (order.shipping_address && typeof order.shipping_address === 'object' && (order.shipping_address.phone || order.shipping_address.phoneNumber));
        const recipientPhone = resolveWhatsAppRecipientPhone(candidatePhone);

        if (recipientPhone) {
          const numOrderId = parseInt(orderId || order.id, 10);
          const orderNumber = String(order.order_number || '');
          const cfg = getConfig();
          const templateName = cfg.templates[EVENT_TYPES.CUSTOMER_FEEDBACK];

          await logNotificationRecord({
            storeId: sId,
            orderId: numOrderId,
            orderNumber,
            isCustomForge,
            eventType: EVENT_TYPES.CUSTOMER_FEEDBACK,
            recipientPhone,
            customerName,
            templateName,
            templateLanguage: cfg.languageCode,
            templateStatus: cfg.approvalStatus,
            status: 'scheduled',
            scheduledAt
          });
        }
      }
    } catch (schedErr) {
      console.warn('[WhatsApp Schedule Feedback Warning]', schedErr.message);
    }

    return deliveryResult;
  } catch (err) {
    console.warn('[WhatsApp notifyOrderDelivered Non-blocking Error]', err.message);
    return { success: false, status: 'error', error: err.message };
  }
}

/**
 * 5. Customer Feedback Trigger
 * Dispatches customer feedback request ~24h after delivery
 */
async function notifyCustomerFeedback({ order, orderId, storeId = 2, isCustomForge = false }) {
  try {
    const sId = parseInt(storeId, 10);
    if (sId !== 2) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    return dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.CUSTOMER_FEEDBACK
    });
  } catch (err) {
    console.warn('[WhatsApp notifyCustomerFeedback Non-blocking Error]', err.message);
    return { success: false, status: 'error', error: err.message };
  }
}

/**
 * Worker: Process all feedback notifications that are due (scheduled_at <= NOW())
 */
async function processDueFeedbackNotifications() {
  const hasTable = await checkTableExists();
  if (!hasTable) return { processed: 0, errors: [] };

  try {
    const [dueRows] = await pool.execute(`
      SELECT
        id, store_id, order_id, order_number, is_custom_forge, recipient_phone, customer_name
      FROM whatsapp_notification_logs
      WHERE event_type = ? AND status = 'scheduled' AND scheduled_at <= NOW()
      ORDER BY scheduled_at ASC
      LIMIT 50
    `, [EVENT_TYPES.CUSTOMER_FEEDBACK]);

    let processed = 0;
    const errors = [];

    for (const row of dueRows) {
      try {
        let order = null;
        if (row.is_custom_forge) {
          const { getCustomForgeOrderByIdInternal } = require('./customForgeService');
          order = await getCustomForgeOrderByIdInternal(row.order_id);
        } else {
          const { getOrderById } = require('./orderService');
          order = await getOrderById(row.order_id, 2);
        }

        if (order) {
          await dispatchNotification({
            order,
            orderId: row.order_id,
            storeId: 2,
            isCustomForge: Boolean(row.is_custom_forge),
            eventType: EVENT_TYPES.CUSTOMER_FEEDBACK
          });
          processed++;
        }
      } catch (itemErr) {
        errors.push({ order_id: row.order_id, error: itemErr.message });
      }
    }

    return { processed, errors };
  } catch (err) {
    console.warn('[WhatsApp processDueFeedbackNotifications Warning]', err.message);
    return { processed: 0, errors: [err.message] };
  }
}

/**
 * Returns safe diagnostic information for the Admin Panel
 */
async function getWhatsAppStatus() {
  const cfg = getConfig();
  let recentLogs = [];
  const hasTable = await checkTableExists();

  if (hasTable) {
    try {
      const [rows] = await pool.execute(`
        SELECT
          id, store_id, order_number, is_custom_forge, event_type,
          CONCAT(SUBSTRING(recipient_phone, 1, 4), '****', SUBSTRING(recipient_phone, 9)) AS masked_phone,
          customer_name, template_name, status, error_message, scheduled_at, sent_at, created_at
        FROM whatsapp_notification_logs
        ORDER BY id DESC
        LIMIT 25
      `);
      recentLogs = rows;
    } catch (_) {}
  }

  return {
    service: 'marshans-whatsapp-cloud-api',
    store_id: 2,
    store_name: 'THE MARSHANS',
    activation_state: cfg.activationState,
    is_active: cfg.isSendingActive,
    template_approval_status: cfg.approvalStatus,
    is_enabled: cfg.isEnabled,
    phone_number_id_configured: Boolean(cfg.phoneNumberId),
    access_token_configured: Boolean(cfg.accessToken),
    waba_id_configured: Boolean(cfg.wabaId),
    webhook_verify_token_configured: Boolean(cfg.webhookVerifyToken),
    app_secret_configured: Boolean(cfg.appSecret),
    language_code: cfg.languageCode,
    storefront_url: cfg.storefrontUrl,
    templates: cfg.templates,
    notification_table_available: hasTable,
    recent_logs: recentLogs
  };
}

/**
 * Constant-time SHA-256 string equality helper (prevents length/timing leaks)
 */
function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Tracks webhook event fingerprints in a bounded LRU-style map to suppress at-least-once retries.
 */
function rememberWebhookEvent(fingerprint) {
  if (processedWebhookEvents.has(fingerprint)) {
    return false;
  }
  if (processedWebhookEvents.size >= MAX_WEBHOOK_EVENT_CACHE_SIZE) {
    const oldestKey = processedWebhookEvents.keys().next().value;
    if (oldestKey !== undefined) {
      processedWebhookEvents.delete(oldestKey);
    }
  }
  processedWebhookEvents.set(fingerprint, Date.now());
  return true;
}

function clearWebhookEventCache() {
  processedWebhookEvents.clear();
}

/**
 * Verifies Meta WhatsApp Cloud API GET webhook challenge for THE MARSHANS (Store ID 2).
 */
function verifyWebhookChallenge({ mode, verifyToken, challenge }) {
  const cfg = getConfig();
  if (!cfg.webhookVerifyToken) {
    return {
      ok: false,
      statusCode: 503,
      code: 'WHATSAPP_WEBHOOK_UNCONFIGURED',
      message: 'WhatsApp webhook verification token is not configured on the server.'
    };
  }

  const cleanMode = typeof mode === 'string' ? mode.trim() : '';
  const cleanToken = typeof verifyToken === 'string' ? verifyToken.trim() : '';
  const cleanChallenge = challenge !== undefined && challenge !== null ? String(challenge) : '';

  if (
    cleanMode !== 'subscribe' ||
    !cleanToken ||
    !cleanChallenge ||
    !timingSafeEqualString(cleanToken, cfg.webhookVerifyToken)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'WHATSAPP_WEBHOOK_VERIFICATION_FAILED',
      message: 'Invalid WhatsApp webhook verification parameters.'
    };
  }

  return {
    ok: true,
    statusCode: 200,
    challenge: cleanChallenge
  };
}

/**
 * Validates Meta X-Hub-Signature-256 HMAC SHA-256 signature against unparsed rawBody bytes.
 */
function verifyWebhookSignature({ rawBody, signatureHeader }) {
  const cfg = getConfig();
  if (!cfg.appSecret) {
    return {
      valid: false,
      statusCode: 503,
      code: 'WHATSAPP_APP_SECRET_UNCONFIGURED',
      message: 'WhatsApp Meta App Secret (MARSHANS_WHATSAPP_APP_SECRET) is not configured on the server.'
    };
  }

  if (typeof rawBody !== 'string' || rawBody.length === 0 || typeof signatureHeader !== 'string') {
    return {
      valid: false,
      statusCode: 401,
      code: 'WHATSAPP_INVALID_SIGNATURE',
      message: 'Missing raw payload or X-Hub-Signature-256 header.'
    };
  }

  const sigMatch = signatureHeader.trim().match(/^sha256=([a-f0-9]{64})$/i);
  if (!sigMatch) {
    return {
      valid: false,
      statusCode: 401,
      code: 'WHATSAPP_INVALID_SIGNATURE',
      message: 'Malformed X-Hub-Signature-256 header.'
    };
  }

  const expectedHex = crypto
    .createHmac('sha256', cfg.appSecret)
    .update(rawBody, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(sigMatch[1], 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return {
      valid: false,
      statusCode: 401,
      code: 'WHATSAPP_INVALID_SIGNATURE',
      message: 'Webhook signature verification failed.'
    };
  }

  return { valid: true };
}

/**
 * Extracts safe diagnostic error summary from Meta webhook status.errors array.
 */
function formatWebhookStatusError(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const first = errors[0] || {};
  const parts = [];
  if (first.code !== undefined && first.code !== null) parts.push(`[${first.code}]`);
  if (first.title) parts.push(String(first.title));
  const detail = first.error_data?.details || first.message;
  if (detail) parts.push(String(detail));
  const joined = parts.join(' ').trim();
  return joined ? joined.slice(0, 500) : 'Delivery failed at Meta WhatsApp Cloud API';
}

/**
 * Safely parses Meta UNIX epoch seconds string into Date (or null).
 */
function parseMetaTimestamp(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return null;
  const date = new Date(num * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Processes a single Meta status update item (sent, delivered, read, failed) strictly for Store ID 2.
 */
async function processWebhookStatusItem(statusItem, accountMeta = {}) {
  if (!statusItem || typeof statusItem !== 'object') {
    return { outcome: 'ignored' };
  }

  const wamid = typeof statusItem.id === 'string' ? statusItem.id.trim() : '';
  const incomingStatus = typeof statusItem.status === 'string' ? statusItem.status.trim().toLowerCase() : '';
  const eventTs = statusItem.timestamp ? String(statusItem.timestamp).trim() : '';

  if (!wamid || !VALID_WEBHOOK_STATUSES.has(incomingStatus)) {
    return { outcome: 'ignored' };
  }

  const fingerprint = `status:${accountMeta.wabaId || ''}:${accountMeta.phoneNumberId || ''}:${wamid}:${incomingStatus}:${eventTs}`;
  if (!rememberWebhookEvent(fingerprint)) {
    return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
  }

  const hasTable = await checkTableExists();
  if (!hasTable) {
    return { outcome: 'processed_no_table', meta_message_id: wamid, status: incomingStatus };
  }

  try {
    const [rows] = await pool.execute(
      `SELECT id, status, error_message, sent_at
       FROM whatsapp_notification_logs
       WHERE meta_message_id = ? AND store_id = 2
       LIMIT 1`,
      [wamid]
    );

    if (!rows || rows.length === 0) {
      return { outcome: 'unmatched_message', meta_message_id: wamid, status: incomingStatus };
    }

    const existing = rows[0];
    const currentStatus = String(existing.status || '').trim().toLowerCase();

    if (currentStatus === incomingStatus) {
      return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
    }

    // Prevent stale out-of-order regression (e.g. delivered/read -> sent)
    if (incomingStatus === 'failed') {
      if (currentStatus === 'read') {
        return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
      }
    } else if (currentStatus === 'failed' || (STATUS_RANK[incomingStatus] ?? -1) <= (STATUS_RANK[currentStatus] ?? -1)) {
      return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
    }

    const errorMessage = incomingStatus === 'failed'
      ? (formatWebhookStatusError(statusItem.errors) || existing.error_message)
      : existing.error_message;
    const sentAtValue = incomingStatus === 'sent'
      ? (parseMetaTimestamp(eventTs) || new Date())
      : null;

    if (sentAtValue) {
      await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET status = ?, error_message = ?, sent_at = COALESCE(sent_at, ?), updated_at = NOW()
         WHERE id = ? AND store_id = 2`,
        [incomingStatus, errorMessage, sentAtValue, existing.id]
      );
    } else {
      await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET status = ?, error_message = ?, updated_at = NOW()
         WHERE id = ? AND store_id = 2`,
        [incomingStatus, errorMessage, existing.id]
      );
    }

    return { outcome: 'updated', meta_message_id: wamid, status: incomingStatus };
  } catch (err) {
    console.warn('[WhatsApp Webhook] Status log update warning:', err.message);
    return { outcome: 'error', meta_message_id: wamid, status: incomingStatus };
  }
}

/**
 * Processes an inbound WhatsApp message notification idempotently for Store ID 2.
 */
function processInboundMessageItem(messageItem, accountMeta = {}) {
  if (!messageItem || typeof messageItem !== 'object') {
    return { outcome: 'ignored' };
  }

  const wamid = typeof messageItem.id === 'string' ? messageItem.id.trim() : '';
  const msgType = typeof messageItem.type === 'string' ? messageItem.type.trim().toLowerCase() : 'unknown';

  if (!wamid) {
    return { outcome: 'ignored' };
  }

  const fingerprint = `message:${accountMeta.wabaId || ''}:${accountMeta.phoneNumberId || ''}:${wamid}`;
  if (!rememberWebhookEvent(fingerprint)) {
    return { outcome: 'duplicate', meta_message_id: wamid, type: msgType };
  }

  return { outcome: 'processed', meta_message_id: wamid, type: msgType };
}

/**
 * Handles verified Meta WhatsApp Cloud API POST webhook events for THE MARSHANS (Store ID 2) only.
 * Enforces WABA ID / phone_number_id isolation so CHIPAKK or foreign accounts are never processed.
 */
async function handleWebhookEvent({ payload }) {
  const summary = {
    store_id: 2,
    object: payload?.object || null,
    statuses_updated: 0,
    statuses_unmatched: 0,
    messages_processed: 0,
    duplicates_skipped: 0,
    ignored_stale: 0,
    ignored_foreign_accounts: 0,
    ignored_non_messages_fields: 0
  };

  if (!payload || typeof payload !== 'object' || payload.object !== 'whatsapp_business_account') {
    return summary;
  }

  const cfg = getConfig();
  const configuredWabaId = cfg.wabaId;
  const configuredPhoneNumberId = cfg.phoneNumberId;

  // Fail closed for account attribution if neither THE MARSHANS WABA ID nor Phone Number ID is configured
  if (!configuredWabaId && !configuredPhoneNumberId) {
    summary.account_unconfigured = true;
    return summary;
  }

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    const entryWabaId = entry && entry.id !== undefined && entry.id !== null ? String(entry.id).trim() : '';

    if (configuredWabaId && entryWabaId !== configuredWabaId) {
      summary.ignored_foreign_accounts++;
      continue;
    }

    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (!change || change.field !== 'messages') {
        summary.ignored_non_messages_fields++;
        continue;
      }

      const value = change.value;
      if (!value || typeof value !== 'object' || value.messaging_product !== 'whatsapp') {
        summary.ignored_non_messages_fields++;
        continue;
      }

      const eventPhoneNumberId = value.metadata?.phone_number_id !== undefined && value.metadata?.phone_number_id !== null
        ? String(value.metadata.phone_number_id).trim()
        : '';

      if (configuredPhoneNumberId && eventPhoneNumberId !== configuredPhoneNumberId) {
        summary.ignored_foreign_accounts++;
        continue;
      }

      const accountMeta = {
        wabaId: entryWabaId || configuredWabaId,
        phoneNumberId: eventPhoneNumberId || configuredPhoneNumberId
      };

      const statuses = Array.isArray(value.statuses) ? value.statuses : [];
      for (const statusItem of statuses) {
        const res = await processWebhookStatusItem(statusItem, accountMeta);
        if (res.outcome === 'updated' || res.outcome === 'processed_no_table') {
          summary.statuses_updated++;
        } else if (res.outcome === 'unmatched_message') {
          summary.statuses_unmatched++;
        } else if (res.outcome === 'duplicate') {
          summary.duplicates_skipped++;
        } else if (res.outcome === 'ignored_stale') {
          summary.ignored_stale++;
        }
      }

      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const msgItem of messages) {
        const res = processInboundMessageItem(msgItem, accountMeta);
        if (res.outcome === 'processed') {
          summary.messages_processed++;
        } else if (res.outcome === 'duplicate') {
          summary.duplicates_skipped++;
        }
      }
    }
  }

  return summary;
}

module.exports = {
  EVENT_TYPES,
  STATUS_RANK,
  VALID_WEBHOOK_STATUSES,
  getConfig,
  isSendingActive,
  resolveWhatsAppRecipientPhone,
  buildTemplateBodyParameters,
  buildMetaMessagePayload,
  dispatchNotification,
  notifyOrderConfirmation,
  notifyShippingUpdate,
  notifyOutForDelivery,
  notifyOrderDelivered,
  notifyCustomerFeedback,
  processDueFeedbackNotifications,
  getWhatsAppStatus,
  verifyWebhookChallenge,
  verifyWebhookSignature,
  handleWebhookEvent,
  clearWebhookEventCache
};
