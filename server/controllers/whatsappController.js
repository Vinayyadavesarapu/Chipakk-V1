/**
 * WhatsApp Controller
 * server/controllers/whatsappController.js
 *
 * Exposes safe diagnostic and notification status endpoints for the Admin Panel.
 */

const { sendSuccess, sendError } = require('../utils/responseHandler');
const {
  getWhatsAppStatus,
  processDueFeedbackNotifications,
  verifyWebhookChallenge,
  verifyWebhookSignature,
  handleWebhookEvent,
  dispatchInternalQaTestMessage
} = require('../services/whatsappNotificationService');
const whatsappConsentService = require('../services/whatsappConsentService');
const { writeAuditLog } = require('../services/auditService');
const { pool } = require('../config/database');

/**
 * GET /api/admin/whatsapp/status
 * Returns safe status and diagnostic information for the Admin Panel without exposing secrets.
 */
const getWhatsAppStatusHandler = async (req, res) => {
  try {
    const status = await getWhatsAppStatus();
    return sendSuccess(res, status, 'WhatsApp integration status retrieved successfully');
  } catch (error) {
    console.error('[WhatsApp Controller] Error in getWhatsAppStatusHandler:', error);
    return sendError(
      res,
      'Failed to retrieve WhatsApp status',
      500,
      process.env.NODE_ENV === 'development' ? error.stack : null
    );
  }
};

/**
 * GET /api/admin/orders/:id/notifications
 * Returns notification logs for a specific order (masked phone, zero secrets).
 */
const getOrderNotificationHistoryHandler = async (req, res) => {
  try {
    const { id } = req.params;
    const isCustomForge = req.query.is_custom_forge === 'true' || req.query.is_custom_forge === '1';
    const numId = parseInt(id, 10);

    if (isNaN(numId)) {
      return sendError(res, 'Invalid order ID format', 400);
    }

    const [rows] = await pool.execute(`
      SELECT
        id, store_id, order_number, is_custom_forge, event_type,
        CONCAT(SUBSTRING(recipient_phone, 1, 4), '****', SUBSTRING(recipient_phone, 9)) AS masked_phone,
        customer_name, template_name, status, error_message, scheduled_at, sent_at, created_at
      FROM whatsapp_notification_logs
      WHERE order_id = ? AND is_custom_forge = ?
      ORDER BY id DESC
    `, [numId, isCustomForge ? 1 : 0]).catch(() => [[]]);

    const enriched = (rows || []).map((row) => ({
      ...row,
      api_accepted: ['queued', 'accepted', 'sent', 'delivered', 'read'].includes(String(row.status || '').toLowerCase()),
      delivery_confirmed: ['delivered', 'read'].includes(String(row.status || '').toLowerCase())
    }));

    return sendSuccess(res, { notifications: enriched }, 'Order notification history retrieved');
  } catch (error) {
    console.error('[WhatsApp Controller] Error in getOrderNotificationHistoryHandler:', error);
    return sendError(res, 'Failed to retrieve order notification history', 500);
  }
};

/**
 * POST /api/admin/whatsapp/process-due-feedback
 * Manual or scheduled trigger to process due 24h customer feedback notifications.
 */
const processDueFeedbackHandler = async (req, res) => {
  try {
    const result = await processDueFeedbackNotifications();
    return sendSuccess(res, result, 'Due feedback notifications processed successfully');
  } catch (error) {
    console.error('[WhatsApp Controller] Error in processDueFeedbackHandler:', error);
    return sendError(res, 'Failed to process feedback notifications', 500);
  }
};

/**
 * Rejects requests that explicitly request Store 1 (CHIPAKK) or any unknown store,
 * while allowing Store 2 (THE MARSHANS) or headerless Meta Cloud API webhook callbacks.
 */
function hasExplicitUnsupportedStoreRequest(req) {
  const headerStore = req.headers['x-store-id'] || req.headers['x-store'];
  if (headerStore !== undefined && headerStore !== null && String(headerStore).trim() !== '') {
    const parsed = parseInt(headerStore, 10);
    if (parsed !== 2) return true;
  }

  const headerCode = req.headers['x-store-code'];
  if (headerCode && typeof headerCode === 'string') {
    const clean = headerCode.trim().toLowerCase();
    if (clean !== 'marshans' && clean !== 'themarshans') return true;
  }

  const qStore = req.query?.store ?? req.query?.store_id;
  if (qStore !== undefined && qStore !== null && String(qStore).trim() !== '') {
    const cleanQ = String(qStore).trim().toLowerCase();
    if (cleanQ !== '2' && cleanQ !== 'marshans' && cleanQ !== 'themarshans') return true;
  }

  return false;
}

/**
 * GET /api/whatsapp/webhook
 * Public Meta WhatsApp Cloud API webhook verification endpoint for THE MARSHANS (Store ID 2).
 */
const verifyWhatsAppWebhookHandler = (req, res) => {
  if (hasExplicitUnsupportedStoreRequest(req)) {
    return sendError(res, 'WhatsApp webhook is exclusively active for Store ID 2 (THE MARSHANS).', 403);
  }

  const mode = req.query?.['hub.mode'] ?? req.query?.hub?.mode;
  const verifyToken = req.query?.['hub.verify_token'] ?? req.query?.hub?.verify_token;
  const challenge = req.query?.['hub.challenge'] ?? req.query?.hub?.challenge;

  const result = verifyWebhookChallenge({ mode, verifyToken, challenge });
  if (!result.ok) {
    return sendError(res, result.message, result.statusCode, { code: result.code });
  }

  return res.status(200).type('text/plain').send(result.challenge);
};

/**
 * POST /api/whatsapp/webhook
 * Public Meta WhatsApp Cloud API webhook receiver for THE MARSHANS (Store ID 2).
 * Verifies X-Hub-Signature-256 against rawBody using MARSHANS_WHATSAPP_APP_SECRET before processing.
 */
const handleWhatsAppWebhookHandler = async (req, res) => {
  try {
    if (hasExplicitUnsupportedStoreRequest(req)) {
      return sendError(res, 'WhatsApp webhook is exclusively active for Store ID 2 (THE MARSHANS).', 403);
    }

    const signatureHeader = req.headers['x-hub-signature-256'];
    const rawBody = req.rawBody;

    const sigCheck = verifyWebhookSignature({ rawBody, signatureHeader });
    if (!sigCheck.valid) {
      return sendError(res, sigCheck.message, sigCheck.statusCode, { code: sigCheck.code });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (_) {
      return sendError(res, 'Malformed JSON payload.', 400);
    }

    const summary = await handleWebhookEvent({ payload });
    return res.status(200).json({
      success: true,
      received: true,
      data: summary,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const statusCode = Number(error?.statusCode) || 500;
    console.error('[WhatsApp Webhook] Handler error:', error.message);
    return sendError(res, error.message || 'Failed to process WhatsApp webhook event', statusCode, {
      code: error.code || 'WHATSAPP_WEBHOOK_ERROR',
      retryable: Boolean(error.retryable || statusCode >= 500)
    });
  }
};

/**
 * GET /api/whatsapp/chipakk/webhook & POST /api/whatsapp/chipakk/webhook (Store ID 1 only)
 */
const verifyChipakkWhatsAppWebhookHandler = (req, res) => {
  const mode = req.query?.['hub.mode'] ?? req.query?.hub?.mode;
  const verifyToken = req.query?.['hub.verify_token'] ?? req.query?.hub?.verify_token;
  const challenge = req.query?.['hub.challenge'] ?? req.query?.hub?.challenge;

  const result = verifyWebhookChallenge({ mode, verifyToken, challenge, storeId: 1 });
  if (!result.ok) {
    return sendError(res, result.message, result.statusCode, { code: result.code });
  }
  return res.status(200).type('text/plain').send(result.challenge);
};

const handleChipakkWhatsAppWebhookHandler = async (req, res) => {
  try {
    const signatureHeader = req.headers['x-hub-signature-256'];
    const rawBody = req.rawBody;

    const sigCheck = verifyWebhookSignature({ rawBody, signatureHeader, storeId: 1 });
    if (!sigCheck.valid) {
      return sendError(res, sigCheck.message, sigCheck.statusCode, { code: sigCheck.code });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (_) {
      return sendError(res, 'Malformed JSON payload.', 400);
    }

    const summary = await handleWebhookEvent({ payload, storeId: 1 });
    return res.status(200).json({
      success: true,
      received: true,
      data: summary,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    const statusCode = Number(error?.statusCode) || 500;
    console.error('[CHIPAKK WhatsApp Webhook] Handler error:', error.message);
    return sendError(res, error.message || 'Failed to process WhatsApp webhook event', statusCode, {
      code: error.code || 'WHATSAPP_WEBHOOK_ERROR',
      retryable: Boolean(error.retryable || statusCode >= 500)
    });
  }
};

// Bounded rate limiter for internal Admin QA test sends (max 10 per 15 min per actor)
const qaRateBuckets = new Map();
function checkQaTestRateLimit(actorKey) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  let entry = qaRateBuckets.get(actorKey);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    qaRateBuckets.set(actorKey, entry);
  }
  entry.count += 1;
  if (qaRateBuckets.size > 500) {
    for (const [k, v] of qaRateBuckets.entries()) {
      if (now > v.resetAt) qaRateBuckets.delete(k);
    }
  }
  return entry.count <= 10;
}

/**
 * POST /api/admin/whatsapp/opt-out
 * Allows authorized Store 2 Admin support staff to record a customer opt-out request.
 */
const adminWhatsAppOptOutHandler = async (req, res) => {
  try {
    if (hasExplicitUnsupportedStoreRequest(req)) {
      return sendError(res, 'WhatsApp opt-out management is restricted exclusively to Store 2 (THE MARSHANS).', 403);
    }
    const { phone, order_id, is_custom_forge } = req.body || {};
    const optOutRes = await whatsappConsentService.recordOptOut({
      phone,
      source: 'admin_support_optout',
      orderId: order_id ? parseInt(order_id, 10) : null,
      isCustomForge: Boolean(is_custom_forge)
    });

    if (!optOutRes.ok) {
      const status = optOutRes.reason === 'CONSENT_TABLES_UNAVAILABLE' ? 503 : 400;
      return sendError(res, `Failed to record opt-out (${optOutRes.reason}).`, status);
    }

    const actorUid = req.admin?.firebase_uid || req.user?.uid;
    if (actorUid) {
      await writeAuditLog(
        actorUid,
        req.admin?.email || req.user?.email || null,
        'whatsapp.admin_opt_out',
        'whatsapp_phone_preferences',
        optOutRes.event_id || null,
        { outcome: optOutRes.outcome }
      ).catch(() => {});
    }

    return sendSuccess(res, {
      opted_out: true,
      outcome: optOutRes.outcome,
      masked_phone: `${optOutRes.phone.slice(0, 4)}****${optOutRes.phone.slice(-2)}`
    }, 'Customer WhatsApp opt-out recorded successfully');
  } catch (error) {
    console.error('[WhatsApp Controller] Error in adminWhatsAppOptOutHandler:', error.message);
    return sendError(res, 'Failed to record WhatsApp opt-out', 500);
  }
};

/**
 * POST /api/admin/whatsapp/test-send
 * Sends a synthetic QA template message ONLY when MARSHANS_WHATSAPP_TEST_MODE=true
 * and ONLY to a recipient listed in MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST.
 */
const adminWhatsAppQaTestSendHandler = async (req, res) => {
  try {
    if (hasExplicitUnsupportedStoreRequest(req)) {
      return sendError(res, 'Internal QA WhatsApp test-send is restricted exclusively to Store 2 (THE MARSHANS).', 403);
    }
    const actorUid = req.admin?.firebase_uid || req.user?.uid || 'admin';
    if (!checkQaTestRateLimit(actorUid)) {
      return sendError(res, 'Too many QA test-send requests. Please wait before retrying.', 429);
    }

    const { recipient_phone, event_type, idempotency_key } = req.body || {};
    const result = await dispatchInternalQaTestMessage({
      recipientPhone: recipient_phone,
      eventType: event_type || 'order_confirmation',
      actorUid,
      actorEmail: req.admin?.email || req.user?.email || null,
      idempotencyKey: idempotency_key || null
    });

    await writeAuditLog(
      actorUid,
      req.admin?.email || req.user?.email || null,
      'whatsapp.qa_test_send',
      'whatsapp_qa_test_logs',
      result.data?.test_reference || result.test_reference || null,
      {
        ok: result.ok,
        code: result.code || 'OK',
        event_type: event_type || 'order_confirmation'
      }
    ).catch(() => {});

    if (!result.ok) {
      return sendError(res, result.message, result.statusCode || 403, { code: result.code });
    }

    return sendSuccess(res, result.data, 'Internal QA WhatsApp message queued cleanly at Meta Cloud API');
  } catch (error) {
    console.error('[WhatsApp Controller] Error in adminWhatsAppQaTestSendHandler:', error.message);
    return sendError(res, 'Failed to execute internal QA WhatsApp send', 500);
  }
};

/**
 * GET /api/admin/whatsapp/qa-logs
 * Returns recent internal QA test log entries without exposing sensitive secrets.
 */
const adminWhatsAppQaLogsHandler = async (req, res) => {
  try {
    if (hasExplicitUnsupportedStoreRequest(req)) {
      return sendError(res, 'Internal QA WhatsApp logs are restricted exclusively to Store 2 (THE MARSHANS).', 403);
    }
    const [rows] = await pool.execute(`
      SELECT
        id, test_reference, event_type,
        CONCAT(SUBSTRING(recipient_phone, 1, 4), '****', SUBSTRING(recipient_phone, 9)) AS masked_phone,
        template_name, template_language, graph_api_version, meta_message_id, status, error_message, sent_at, created_at
      FROM whatsapp_qa_test_logs
      WHERE store_id = 2
      ORDER BY id DESC
      LIMIT 25
    `).catch(() => [[]]);

    return sendSuccess(res, { qa_logs: rows || [] }, 'QA test logs retrieved successfully');
  } catch (error) {
    return sendError(res, 'Failed to retrieve QA test logs', 500);
  }
};

module.exports = {
  getWhatsAppStatusHandler,
  getOrderNotificationHistoryHandler,
  processDueFeedbackHandler,
  verifyWhatsAppWebhookHandler,
  handleWhatsAppWebhookHandler,
  verifyChipakkWhatsAppWebhookHandler,
  handleChipakkWhatsAppWebhookHandler,
  adminWhatsAppOptOutHandler,
  adminWhatsAppQaTestSendHandler,
  adminWhatsAppQaLogsHandler
};
