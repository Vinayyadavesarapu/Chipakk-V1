/**
 * Admin Push Notification Service (FCM) — THE MARSHANS (Store ID 2 ONLY)
 *
 * Security & Reliability Guarantees:
 * - Strictly scoped to Store ID 2 (THE MARSHANS). Never dispatches for Store ID 1 (CHIPAKK).
 * - Only dispatches for confirmed COD or verified paid prepaid orders.
 * - Rejects failed, cancelled, refunded, abandoned, and historical (>24h) orders.
 * - Shared admin model: all active admins in `admins` table receive alerts on all active devices.
 * - Durable order-level idempotency via `admin_order_push_events` UNIQUE KEY.
 * - Durable per-device retry state machine via `admin_order_push_deliveries`:
 *   - Snapshots eligible devices ONLY at initial order dispatch (no replay to newly registered devices).
 *   - Retries ONLY transiently failed deliveries (never re-sends to already-sent devices).
 *   - Atomic lease claiming (`lease_expires_at`) prevents concurrent retry races & survives restarts.
 *   - Exponential backoff up to `max_attempts` (default 5: 30s, 2m, 5m, 15m, 30m).
 *   - Permanently invalid/unregistered tokens are disabled immediately and NEVER retried.
 *   - Rechecks `admins.active = 1` AND `admin_device_tokens.enabled = 1` before every retry.
 *   - Chunks multicast payloads into batches of <= 500 tokens (FCM HTTP v1 limit).
 * - Lock-screen notification payloads contain ZERO sensitive customer PII.
 * - Respects `MARSHANS_FCM_ENABLED=false` for BOTH initial dispatch AND retries.
 * - Non-blocking and independent of checkout, WhatsApp, Razorpay, or Shiprocket flows.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { getMessaging, isMessagingConfigured, describeFirebaseReadiness } = require('../config/firebase');

const STORE_2_ID = 2;
const DEFAULT_CHANNEL_ID = 'marshans_orders_buzzer';
const DEFAULT_SOUND_NAME = 'buzzer';
const DEFAULT_MAX_ORDER_AGE_MINUTES = 24 * 60; // 24 hours — prevents historical order replay
const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const DEFAULT_RETRY_INTERVAL_MS = 30 * 1000; // 30 seconds
const LEASE_DURATION_SECONDS = 60;
const FCM_MULTICAST_LIMIT = 500;
const BACKOFF_SECONDS_SCHEDULE = [30, 120, 300, 900, 1800]; // 30s, 2m, 5m, 15m, 30m

const PERMANENT_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
  'messaging/invalid-recipient'
]);

// Optional test overrides (never set in production runtime)
let messagingOverride = null;
let dbOverride = null;
let clockOverride = null;

// Retry worker handle
let retryTimer = null;
let retryCycleInFlight = false;

function getDb() {
  return dbOverride || pool;
}

function getNowMs() {
  return typeof clockOverride === 'function' ? clockOverride() : Date.now();
}

function getActiveMessaging() {
  if (messagingOverride !== null) return messagingOverride;
  return getMessaging();
}

function __setTestAdapters({ db = null, messaging = null, nowFn = null } = {}) {
  dbOverride = db;
  messagingOverride = messaging;
  clockOverride = nowFn;
}

function __resetTestAdapters() {
  dbOverride = null;
  messagingOverride = null;
  clockOverride = null;
  stopRetryWorker();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token).trim()).digest('hex');
}

function isPushEnabled() {
  const raw = process.env.MARSHANS_FCM_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  return String(raw).trim().toLowerCase() !== 'false' && String(raw).trim() !== '0';
}

function getMaxOrderAgeMs() {
  const raw = parseInt(process.env.MARSHANS_PUSH_MAX_ORDER_AGE_MINUTES, 10);
  const mins = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_ORDER_AGE_MINUTES;
  return mins * 60 * 1000;
}

function getMaxRetryAttempts() {
  const raw = parseInt(process.env.MARSHANS_PUSH_MAX_RETRIES, 10);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_MAX_RETRY_ATTEMPTS;
  return Math.min(raw, 10);
}

function getRetryIntervalMs() {
  const raw = parseInt(process.env.MARSHANS_PUSH_RETRY_INTERVAL_MS, 10);
  if (!Number.isFinite(raw) || raw < 5000) return DEFAULT_RETRY_INTERVAL_MS;
  return Math.min(raw, 5 * 60 * 1000);
}

function getBackoffDelaySeconds(attemptNumber) {
  const idx = Math.max(0, Math.min(BACKOFF_SECONDS_SCHEDULE.length - 1, attemptNumber - 1));
  return BACKOFF_SECONDS_SCHEDULE[idx];
}

function validateFcmToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const clean = rawToken.trim();
  if (clean.length < 32 || clean.length > 512) return null;
  if (/\s/.test(clean)) return null;
  return clean;
}

function toSqlDatetime(dateMs) {
  return new Date(dateMs).toISOString().slice(0, 19).replace('T', ' ');
}

function isPermanentErrorCode(code) {
  return PERMANENT_TOKEN_ERROR_CODES.has(String(code || '').trim());
}

/**
 * Check whether an order is eligible to trigger a Store 2 admin push alert.
 */
function evaluateOrderEligibility({
  storeId,
  orderId,
  orderKind,
  paymentMethod,
  paymentStatus,
  fulfillmentStatus,
  productionStatus,
  createdAt,
  enforceFreshness = true,
  nowMs = getNowMs()
} = {}) {
  const sId = parseInt(storeId, 10);
  if (sId !== STORE_2_ID) {
    return { eligible: false, reason: 'NON_STORE_2' };
  }

  const numOrderId = parseInt(orderId, 10);
  if (!Number.isFinite(numOrderId) || numOrderId <= 0) {
    return { eligible: false, reason: 'INVALID_ORDER_ID' };
  }

  const normalizedKind = orderKind === 'custom_forge' ? 'custom_forge' : 'retail';
  const payMethod = String(paymentMethod || '').trim().toUpperCase();
  const payStatus = String(paymentStatus || '').trim().toLowerCase();
  const lifeStatus = String(fulfillmentStatus || productionStatus || '').trim().toLowerCase();

  if (['failed', 'refunded', 'cancelled', 'abandoned'].includes(payStatus)) {
    return { eligible: false, reason: `PAYMENT_STATUS_${payStatus.toUpperCase()}` };
  }
  if (['cancelled', 'returned', 'refunded', 'failed', 'payment_failed'].includes(lifeStatus)) {
    return { eligible: false, reason: `ORDER_STATUS_${lifeStatus.toUpperCase()}` };
  }

  const isPaidPrepaid = payStatus === 'paid';
  const isConfirmedCod = payMethod === 'COD' && !['failed', 'refunded', 'cancelled', 'abandoned'].includes(payStatus);

  if (!isPaidPrepaid && !isConfirmedCod) {
    return { eligible: false, reason: 'UNPAID_NON_COD' };
  }

  if (enforceFreshness && createdAt) {
    const createdDate = createdAt instanceof Date ? createdAt : new Date(createdAt);
    if (!isNaN(createdDate.getTime())) {
      const ageMs = nowMs - createdDate.getTime();
      if (ageMs > getMaxOrderAgeMs()) {
        return { eligible: false, reason: 'HISTORICAL_ORDER' };
      }
    }
  }

  return {
    eligible: true,
    orderKind: normalizedKind,
    orderId: numOrderId,
    paymentLabel: isConfirmedCod ? 'COD' : 'Prepaid'
  };
}

/**
 * Build a privacy-safe FCM multicast payload (no customer PII on lock screen).
 */
function buildOrderPushMessage({
  tokens,
  orderKind,
  orderId,
  orderNumber,
  paymentMethod,
  paymentLabel
}) {
  const isCf = orderKind === 'custom_forge';
  const feedId = isCf ? `custom_forge_${orderId}` : `retail_${orderId}`;
  const displayOrderNo = String(orderNumber || `#${orderId}`);
  const methodTag = paymentLabel || (String(paymentMethod || '').toUpperCase() === 'COD' ? 'COD' : 'Prepaid');
  const title = isCf ? 'New Custom Forge Order' : 'New THE MARSHANS Order';
  const body = `Order ${displayOrderNo} • ${methodTag} • Tap to view details`;

  return {
    tokens,
    notification: {
      title,
      body
    },
    data: {
      type: 'new_order',
      store_id: String(STORE_2_ID),
      order_kind: isCf ? 'custom_forge' : 'retail',
      feed_id: feedId,
      order_id: String(orderId),
      order_number: displayOrderNo,
      payment_mode: methodTag.toUpperCase(),
      channel_id: DEFAULT_CHANNEL_ID
    },
    android: {
      priority: 'high',
      ttl: 60 * 60 * 1000,
      notification: {
        channelId: DEFAULT_CHANNEL_ID,
        sound: DEFAULT_SOUND_NAME,
        tag: feedId,
        visibility: 'private',
        defaultVibrateTimings: false,
        vibrateTimingsMillis: [0, 500, 200, 500, 200, 500]
      }
    }
  };
}

async function checkPushTablesExist() {
  try {
    const db = getDb();
    const [rows] = await db.execute(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN ('admin_device_tokens', 'admin_order_push_events', 'admin_order_push_deliveries')`
    );
    const names = new Set((rows || []).map(r => r.TABLE_NAME));
    return (
      names.has('admin_device_tokens') &&
      names.has('admin_order_push_events') &&
      names.has('admin_order_push_deliveries')
    );
  } catch (_) {
    return false;
  }
}

async function registerDeviceToken({
  adminId,
  fcmToken,
  platform = 'android',
  deviceLabel = null,
  appVersion = null,
  channelId = DEFAULT_CHANNEL_ID
}) {
  const cleanAdminId = parseInt(adminId, 10);
  if (!Number.isFinite(cleanAdminId) || cleanAdminId <= 0) {
    const err = new Error('Authenticated admin ID is required.');
    err.statusCode = 401;
    throw err;
  }

  const cleanToken = validateFcmToken(fcmToken);
  if (!cleanToken) {
    const err = new Error('A valid FCM registration token is required.');
    err.statusCode = 400;
    throw err;
  }

  const allowedPlatforms = new Set(['android', 'ios', 'web']);
  const cleanPlatform = allowedPlatforms.has(String(platform || '').toLowerCase())
    ? String(platform).toLowerCase()
    : 'android';
  const cleanLabel = deviceLabel ? String(deviceLabel).trim().slice(0, 120) : null;
  const cleanVersion = appVersion ? String(appVersion).trim().slice(0, 40) : null;
  const cleanChannel = String(channelId || DEFAULT_CHANNEL_ID).trim().slice(0, 80) || DEFAULT_CHANNEL_ID;
  const tokenHash = hashToken(cleanToken);

  const db = getDb();
  await db.execute(
    `INSERT INTO admin_device_tokens (
       admin_id, store_id, token_hash, fcm_token, platform, device_label, app_version, channel_id,
       enabled, failure_count, last_error_code, last_seen_at, invalidated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NOW(), NULL)
     ON DUPLICATE KEY UPDATE
       admin_id = VALUES(admin_id),
       store_id = VALUES(store_id),
       fcm_token = VALUES(fcm_token),
       platform = VALUES(platform),
       device_label = VALUES(device_label),
       app_version = VALUES(app_version),
       channel_id = VALUES(channel_id),
       enabled = 1,
       failure_count = 0,
       last_error_code = NULL,
       last_seen_at = NOW(),
       invalidated_at = NULL,
       updated_at = NOW()`,
    [cleanAdminId, STORE_2_ID, tokenHash, cleanToken, cleanPlatform, cleanLabel, cleanVersion, cleanChannel]
  );

  return {
    registered: true,
    store_id: STORE_2_ID,
    platform: cleanPlatform,
    channel_id: cleanChannel,
    token_id: tokenHash.slice(0, 12)
  };
}

async function unregisterDeviceToken({ adminId, fcmToken }) {
  const cleanAdminId = parseInt(adminId, 10);
  if (!Number.isFinite(cleanAdminId) || cleanAdminId <= 0) {
    const err = new Error('Authenticated admin ID is required.');
    err.statusCode = 401;
    throw err;
  }

  const cleanToken = validateFcmToken(fcmToken);
  if (!cleanToken) {
    const err = new Error('A valid FCM registration token is required.');
    err.statusCode = 400;
    throw err;
  }

  const tokenHash = hashToken(cleanToken);
  const db = getDb();
  const [result] = await db.execute(
    `UPDATE admin_device_tokens
     SET enabled = 0, invalidated_at = NOW(), updated_at = NOW()
     WHERE token_hash = ? AND admin_id = ? AND store_id = ?`,
    [tokenHash, cleanAdminId, STORE_2_ID]
  );

  return {
    unregistered: Boolean(result && result.affectedRows > 0),
    store_id: STORE_2_ID,
    token_id: tokenHash.slice(0, 12)
  };
}

async function getAdminDeviceStatus(adminId) {
  const cleanAdminId = parseInt(adminId, 10);
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT token_hash, platform, device_label, app_version, channel_id, enabled,
            failure_count, last_error_code, last_seen_at, invalidated_at
     FROM admin_device_tokens
     WHERE admin_id = ? AND store_id = ?
     ORDER BY last_seen_at DESC
     LIMIT 20`,
    [cleanAdminId, STORE_2_ID]
  );

  const devices = (rows || []).map(r => ({
    token_id: String(r.token_hash || '').slice(0, 12),
    platform: r.platform,
    device_label: r.device_label || null,
    app_version: r.app_version || null,
    channel_id: r.channel_id,
    enabled: Boolean(r.enabled),
    failure_count: Number(r.failure_count || 0),
    last_error_code: r.last_error_code || null,
    last_seen_at: r.last_seen_at,
    invalidated_at: r.invalidated_at
  }));

  return {
    store_id: STORE_2_ID,
    active_count: devices.filter(d => d.enabled).length,
    total_count: devices.length,
    devices
  };
}

async function describePushReadiness() {
  const fb = describeFirebaseReadiness();
  const tablesReady = await checkPushTablesExist();
  let activeDeviceCount = 0;
  let pendingRetryCount = 0;

  if (tablesReady) {
    try {
      const db = getDb();
      const [devRows] = await db.execute(
        'SELECT COUNT(*) AS cnt FROM admin_device_tokens dt INNER JOIN admins a ON a.id = dt.admin_id AND a.active = 1 WHERE dt.store_id = ? AND dt.enabled = 1',
        [STORE_2_ID]
      );
      activeDeviceCount = Number(devRows?.[0]?.cnt || 0);

      const [retryRows] = await db.execute(
        "SELECT COUNT(*) AS cnt FROM admin_order_push_deliveries WHERE store_id = ? AND status IN ('pending', 'sending')",
        [STORE_2_ID]
      );
      pendingRetryCount = Number(retryRows?.[0]?.cnt || 0);
    } catch (_) {}
  }

  return {
    store_id: STORE_2_ID,
    enabled: isPushEnabled(),
    tables_ready: tablesReady,
    firebase: fb,
    active_device_count: activeDeviceCount,
    pending_retry_count: pendingRetryCount,
    max_retry_attempts: getMaxRetryAttempts(),
    retry_interval_ms: getRetryIntervalMs(),
    channel_id: DEFAULT_CHANNEL_ID,
    sound_name: DEFAULT_SOUND_NAME,
    ready: Boolean(isPushEnabled() && tablesReady && fb.messaging_ready && activeDeviceCount > 0)
  };
}

/**
 * Recompute parent push event summary status from its persisted per-device delivery rows.
 */
async function refreshEventSummary(pushEventId) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT status, attempt_count, next_retry_at, last_error_code
     FROM admin_order_push_deliveries
     WHERE push_event_id = ?`,
    [pushEventId]
  );

  const list = rows || [];
  if (list.length === 0) {
    return { status: 'skipped_no_devices', sentCount: 0, failureCount: 0, pendingCount: 0 };
  }

  let sentCount = 0;
  let pendingCount = 0;
  let permFailCount = 0;
  let exhaustedCount = 0;
  let skippedInactiveCount = 0;
  let maxAttempt = 0;
  let earliestNextRetry = null;
  let lastError = null;

  for (const r of list) {
    const att = Number(r.attempt_count || 0);
    if (att > maxAttempt) maxAttempt = att;
    if (r.last_error_code) lastError = r.last_error_code;

    if (r.status === 'sent') {
      sentCount++;
    } else if (r.status === 'pending' || r.status === 'sending') {
      pendingCount++;
      if (r.next_retry_at) {
        const dt = r.next_retry_at instanceof Date ? r.next_retry_at : new Date(r.next_retry_at);
        if (!isNaN(dt.getTime()) && (!earliestNextRetry || dt.getTime() < earliestNextRetry.getTime())) {
          earliestNextRetry = dt;
        }
      }
    } else if (r.status === 'failed_permanent') {
      permFailCount++;
    } else if (r.status === 'exhausted') {
      exhaustedCount++;
    } else if (r.status === 'skipped_inactive') {
      skippedInactiveCount++;
    }
  }

  const failureCount = permFailCount + exhaustedCount;
  let status;
  if (pendingCount > 0) {
    status = 'retry_pending';
  } else if (sentCount > 0 && failureCount === 0) {
    status = 'sent';
  } else if (sentCount > 0 && failureCount > 0) {
    status = 'partial';
  } else if (skippedInactiveCount === list.length) {
    status = 'skipped_no_devices';
  } else {
    status = 'failed';
  }

  const nextRetrySql = pendingCount > 0 && earliestNextRetry ? toSqlDatetime(earliestNextRetry.getTime()) : null;
  const dispatchedSql = sentCount > 0 ? toSqlDatetime(getNowMs()) : null;

  await db.execute(
    `UPDATE admin_order_push_events
     SET status = ?,
         sent_count = ?,
         failure_count = ?,
         attempt_count = ?,
         next_retry_at = ?,
         last_error = ?,
         dispatched_at = COALESCE(dispatched_at, ?),
         updated_at = NOW()
     WHERE id = ?`,
    [
      status,
      sentCount,
      failureCount,
      maxAttempt,
      nextRetrySql,
      lastError ? String(lastError).slice(0, 250) : null,
      dispatchedSql,
      pushEventId
    ]
  ).catch(() => {});

  return {
    status,
    sentCount,
    failureCount,
    pendingCount,
    exhaustedCount,
    permFailCount,
    skippedInactiveCount,
    nextRetryAt: nextRetrySql
  };
}

/**
 * Send a batch of claimed delivery rows (chunked <= 500 tokens per FCM call) and persist
 * per-device outcomes atomically (sent, failed_permanent, exhausted, or pending w/ backoff).
 */
async function executeClaimedDeliveries(claimedRows, maxAttempts = getMaxRetryAttempts()) {
  const db = getDb();
  const messaging = getActiveMessaging();
  if (!messaging || !Array.isArray(claimedRows) || claimedRows.length === 0) {
    return { sent_count: 0, retry_scheduled_count: 0, permanent_fail_count: 0, exhausted_count: 0, invalidated_count: 0 };
  }

  // Group by push_event_id so each multicast payload carries exact order metadata
  const byEvent = new Map();
  for (const row of claimedRows) {
    if (!byEvent.has(row.push_event_id)) byEvent.set(row.push_event_id, []);
    byEvent.get(row.push_event_id).push(row);
  }

  let sentTotal = 0;
  let retryScheduledTotal = 0;
  let permanentFailTotal = 0;
  let exhaustedTotal = 0;
  let invalidatedTotal = 0;

  for (const [pushEventId, eventRows] of byEvent.entries()) {
    const sample = eventRows[0];
    // Chunk into <= 500 tokens (FCM HTTP v1 multicast ceiling)
    for (let offset = 0; offset < eventRows.length; offset += FCM_MULTICAST_LIMIT) {
      const chunk = eventRows.slice(offset, offset + FCM_MULTICAST_LIMIT);
      const payload = buildOrderPushMessage({
        tokens: chunk.map(r => r.fcm_token),
        orderKind: sample.order_kind,
        orderId: sample.order_id,
        orderNumber: sample.order_number,
        paymentMethod: sample.payment_method,
        paymentLabel: String(sample.payment_method || '').toUpperCase() === 'COD' ? 'COD' : 'Prepaid'
      });

      let responses = [];
      let batchError = null;
      try {
        const batchResponse = await messaging.sendEachForMulticast(payload);
        responses = Array.isArray(batchResponse?.responses) ? batchResponse.responses : [];
      } catch (err) {
        batchError = err;
      }

      for (let i = 0; i < chunk.length; i++) {
        const row = chunk[i];
        const attemptNum = Number(row.attempt_count || 1);
        const resp = batchError
          ? { success: false, error: { code: batchError.code || 'messaging/internal-error', message: batchError.message } }
          : responses[i];

        if (resp && resp.success) {
          sentTotal++;
          await db.execute(
            `UPDATE admin_order_push_deliveries
             SET status = 'sent',
                 lease_expires_at = NULL,
                 next_retry_at = NULL,
                 fcm_message_id = ?,
                 last_error_code = NULL,
                 last_error_message = NULL,
                 sent_at = NOW(),
                 updated_at = NOW()
             WHERE id = ?`,
            [resp.messageId ? String(resp.messageId).slice(0, 255) : null, row.id]
          ).catch(() => {});

          await db.execute(
            `UPDATE admin_device_tokens
             SET failure_count = 0, last_error_code = NULL, updated_at = NOW()
             WHERE id = ?`,
            [row.device_token_id]
          ).catch(() => {});
          continue;
        }

        const errCode = String(resp?.error?.code || 'messaging/unknown-error').slice(0, 120);
        const errMsg = String(resp?.error?.message || 'FCM delivery failure').slice(0, 250);

        if (isPermanentErrorCode(errCode)) {
          permanentFailTotal++;
          invalidatedTotal++;
          await db.execute(
            `UPDATE admin_order_push_deliveries
             SET status = 'failed_permanent',
                 lease_expires_at = NULL,
                 next_retry_at = NULL,
                 last_error_code = ?,
                 last_error_message = ?,
                 updated_at = NOW()
             WHERE id = ?`,
            [errCode, errMsg, row.id]
          ).catch(() => {});

          await db.execute(
            `UPDATE admin_device_tokens
             SET enabled = 0, invalidated_at = NOW(), last_error_code = ?, failure_count = failure_count + 1, updated_at = NOW()
             WHERE id = ?`,
            [errCode, row.device_token_id]
          ).catch(() => {});
          continue;
        }

        // Transient error: increment token failure counter without disabling token
        await db.execute(
          `UPDATE admin_device_tokens
           SET last_error_code = ?, failure_count = failure_count + 1, updated_at = NOW()
           WHERE id = ?`,
          [errCode, row.device_token_id]
        ).catch(() => {});

        if (attemptNum >= maxAttempts) {
          exhaustedTotal++;
          await db.execute(
            `UPDATE admin_order_push_deliveries
             SET status = 'exhausted',
                 lease_expires_at = NULL,
                 next_retry_at = NULL,
                 last_error_code = ?,
                 last_error_message = ?,
                 updated_at = NOW()
             WHERE id = ?`,
            [errCode, errMsg, row.id]
          ).catch(() => {});
        } else {
          retryScheduledTotal++;
          const delaySec = getBackoffDelaySeconds(attemptNum);
          const nextRetrySql = toSqlDatetime(getNowMs() + delaySec * 1000);
          await db.execute(
            `UPDATE admin_order_push_deliveries
             SET status = 'pending',
                 lease_expires_at = NULL,
                 next_retry_at = ?,
                 last_error_code = ?,
                 last_error_message = ?,
                 updated_at = NOW()
             WHERE id = ?`,
            [nextRetrySql, errCode, errMsg, row.id]
          ).catch(() => {});
        }
      }
    }

    await refreshEventSummary(pushEventId);
  }

  return {
    sent_count: sentTotal,
    retry_scheduled_count: retryScheduledTotal,
    permanent_fail_count: permanentFailTotal,
    exhausted_count: exhaustedTotal,
    invalidated_count: invalidatedTotal
  };
}

/**
 * Atomically claim eligible delivery rows (by ID list or pending retry query) with a lease.
 * Prevents duplicate concurrent sends across multiple workers or restarts.
 */
async function claimDeliveryRow(rowId) {
  const db = getDb();
  const nowSql = toSqlDatetime(getNowMs());
  const leaseSql = toSqlDatetime(getNowMs() + LEASE_DURATION_SECONDS * 1000);
  const [res] = await db.execute(
    `UPDATE admin_order_push_deliveries
     SET status = 'sending',
         lease_expires_at = ?,
         attempt_count = attempt_count + 1,
         updated_at = NOW()
     WHERE id = ?
       AND store_id = 2
       AND (
         (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
         OR (status = 'sending' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
       )`,
    [leaseSql, rowId, nowSql, nowSql]
  );
  return Boolean(res && res.affectedRows > 0);
}

/**
 * Dispatch an idempotent, non-blocking FCM new-order alert to Store ID 2 admin devices.
 * Snapshots eligible active devices at initial dispatch time into `admin_order_push_deliveries`.
 */
async function notifyNewMarshansOrder({
  order = null,
  orderId = null,
  orderNumber = null,
  storeId = STORE_2_ID,
  isCustomForge = false,
  paymentMethod = null,
  paymentStatus = null,
  fulfillmentStatus = null,
  productionStatus = null,
  createdAt = null,
  eventType = 'new_order',
  enforceFreshness = true
} = {}) {
  const resolvedStoreId = parseInt(order?.store_id ?? storeId, 10);
  const resolvedOrderId = order?.id ?? orderId;
  const resolvedOrderNumber = order?.order_number ?? orderNumber;
  const resolvedKind = isCustomForge || Boolean(order?.is_custom_forge) || String(resolvedOrderNumber || '').startsWith('CF-')
    ? 'custom_forge'
    : 'retail';
  const resolvedPayMethod = order?.payment_method ?? paymentMethod;
  const resolvedPayStatus = order?.payment_status ?? paymentStatus;
  const resolvedFulfill = order?.fulfillment_status ?? fulfillmentStatus;
  const resolvedProd = order?.production_status ?? productionStatus;
  const resolvedCreatedAt = order?.created_at ?? createdAt;

  // 1. Strict eligibility gate (Store 2 only, paid or confirmed COD, non-historical)
  const check = evaluateOrderEligibility({
    storeId: resolvedStoreId,
    orderId: resolvedOrderId,
    orderKind: resolvedKind,
    paymentMethod: resolvedPayMethod,
    paymentStatus: resolvedPayStatus,
    fulfillmentStatus: resolvedFulfill,
    productionStatus: resolvedProd,
    createdAt: resolvedCreatedAt,
    enforceFreshness
  });

  if (!check.eligible) {
    return { dispatched: false, status: 'skipped', reason: check.reason };
  }

  // 2. Kill-switch check (respects MARSHANS_FCM_ENABLED=false before any DB write)
  if (!isPushEnabled()) {
    return { dispatched: false, status: 'skipped', reason: 'PUSH_DISABLED' };
  }

  const db = getDb();
  const maxAttempts = getMaxRetryAttempts();

  // 3. Durable order-level idempotency lock via admin_order_push_events UNIQUE KEY
  let insertResult;
  try {
    const [res] = await db.execute(
      `INSERT IGNORE INTO admin_order_push_events (
         store_id, order_kind, order_id, order_number, event_type,
         payment_method, payment_status, status, max_attempts
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [
        STORE_2_ID,
        check.orderKind,
        check.orderId,
        resolvedOrderNumber ? String(resolvedOrderNumber).slice(0, 64) : null,
        String(eventType || 'new_order').slice(0, 40),
        resolvedPayMethod ? String(resolvedPayMethod).toUpperCase().slice(0, 32) : null,
        resolvedPayStatus ? String(resolvedPayStatus).toLowerCase().slice(0, 32) : null,
        maxAttempts
      ]
    );
    insertResult = res;
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(err.message || ''))) {
      console.warn('[AdminPush] Migration 024 tables missing; skipping FCM dispatch.');
      return { dispatched: false, status: 'skipped_migration_missing', reason: err.code || 'NO_SUCH_TABLE' };
    }
    console.warn('[AdminPush] Failed to acquire idempotency lock:', err.message);
    return { dispatched: false, status: 'error', reason: err.message };
  }

  if (!insertResult || !insertResult.affectedRows) {
    return { dispatched: false, status: 'duplicate', reason: 'ALREADY_DISPATCHED' };
  }

  const pushEventId = insertResult.insertId;

  // 4. Verify Firebase Messaging is configured
  const messaging = getActiveMessaging();
  if (!messaging) {
    await db.execute(
      `UPDATE admin_order_push_events
       SET status = 'skipped_unconfigured', last_error = 'Firebase messaging credentials not configured', updated_at = NOW()
       WHERE id = ?`,
      [pushEventId]
    ).catch(() => {});
    return { dispatched: false, status: 'skipped_unconfigured', reason: 'FIREBASE_NOT_CONFIGURED' };
  }

  // 5. Snapshot active Store ID 2 admin devices at dispatch time (prevents replay to future devices)
  let deviceRows = [];
  try {
    const [rows] = await db.execute(
      `SELECT dt.id, dt.admin_id, dt.token_hash, dt.fcm_token
       FROM admin_device_tokens dt
       INNER JOIN admins a ON a.id = dt.admin_id AND a.active = 1
       WHERE dt.store_id = ? AND dt.enabled = 1`,
      [STORE_2_ID]
    );
    deviceRows = rows || [];
  } catch (err) {
    await db.execute(
      `UPDATE admin_order_push_events SET status = 'failed', last_error = ?, updated_at = NOW() WHERE id = ?`,
      [String(err.message || 'Device query error').slice(0, 250), pushEventId]
    ).catch(() => {});
    return { dispatched: false, status: 'failed', reason: err.message };
  }

  if (deviceRows.length === 0) {
    await db.execute(
      `UPDATE admin_order_push_events
       SET status = 'skipped_no_devices', last_error = 'No active Store 2 devices registered', updated_at = NOW()
       WHERE id = ?`,
      [pushEventId]
    ).catch(() => {});
    return { dispatched: false, status: 'skipped_no_devices', reason: 'NO_ACTIVE_DEVICES' };
  }

  // Insert one durable delivery row per active device
  const claimedRows = [];
  const leaseSql = toSqlDatetime(getNowMs() + LEASE_DURATION_SECONDS * 1000);
  for (const dev of deviceRows) {
    try {
      const [dRes] = await db.execute(
        `INSERT IGNORE INTO admin_order_push_deliveries (
           push_event_id, device_token_id, admin_id, store_id, status, attempt_count, lease_expires_at
         ) VALUES (?, ?, ?, ?, 'sending', 1, ?)`,
        [pushEventId, dev.id, dev.admin_id, STORE_2_ID, leaseSql]
      );
      if (dRes && dRes.affectedRows > 0) {
        claimedRows.push({
          id: dRes.insertId,
          push_event_id: pushEventId,
          device_token_id: dev.id,
          admin_id: dev.admin_id,
          fcm_token: dev.fcm_token,
          order_kind: check.orderKind,
          order_id: check.orderId,
          order_number: resolvedOrderNumber,
          payment_method: resolvedPayMethod,
          attempt_count: 1
        });
      }
    } catch (err) {
      if (err && (err.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(err.message || ''))) {
        console.warn('[AdminPush] admin_order_push_deliveries table missing; aborting dispatch.');
        return { dispatched: false, status: 'skipped_migration_missing', reason: err.code || 'NO_SUCH_TABLE' };
      }
    }
  }

  if (claimedRows.length === 0) {
    return { dispatched: false, status: 'duplicate', reason: 'ALREADY_CLAIMED' };
  }

  // 6. Execute per-device delivery and persist outcomes
  const execResult = await executeClaimedDeliveries(claimedRows, maxAttempts);
  const summary = await refreshEventSummary(pushEventId);

  const feedId = check.orderKind === 'custom_forge'
    ? `custom_forge_${check.orderId}`
    : `retail_${check.orderId}`;

  return {
    dispatched: execResult.sent_count > 0,
    status: summary.status,
    sent_count: execResult.sent_count,
    failure_count: execResult.permanent_fail_count + execResult.exhausted_count + execResult.retry_scheduled_count,
    retry_scheduled_count: execResult.retry_scheduled_count,
    invalidated_count: execResult.invalidated_count,
    exhausted_count: execResult.exhausted_count,
    feed_id: feedId,
    payment_mode: check.paymentLabel.toUpperCase()
  };
}

/**
 * Background / recoverable retry processor for transiently failed Store 2 deliveries.
 * - Respects MARSHANS_FCM_ENABLED=false.
 * - Claims rows atomically via lease so concurrent workers never double-send.
 * - Rechecks admins.active = 1 and admin_device_tokens.enabled = 1 before every retry.
 * - Refuses to replay orders older than MAX_ORDER_AGE_MINUTES (historical protection).
 * - Never creates delivery rows for newly registered devices.
 */
async function processPendingRetries({ limit = 100 } = {}) {
  if (!isPushEnabled()) {
    return { skipped: true, reason: 'PUSH_DISABLED', processed: 0, sent_count: 0 };
  }

  const messaging = getActiveMessaging();
  if (!messaging) {
    return { skipped: true, reason: 'FIREBASE_NOT_CONFIGURED', processed: 0, sent_count: 0 };
  }

  const db = getDb();
  const maxAttempts = getMaxRetryAttempts();
  const nowMs = getNowMs();
  const nowSql = toSqlDatetime(nowMs);
  const maxAgeMs = getMaxOrderAgeMs();
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);

  let candidates = [];
  try {
    const [rows] = await db.execute(
      `SELECT d.id, d.push_event_id, d.device_token_id, d.admin_id, d.status,
              d.attempt_count, d.next_retry_at, d.lease_expires_at,
              e.order_kind, e.order_id, e.order_number, e.payment_method, e.payment_status, e.created_at AS event_created_at,
              dt.fcm_token, dt.enabled AS device_enabled,
              a.active AS admin_active
       FROM admin_order_push_deliveries d
       INNER JOIN admin_order_push_events e ON e.id = d.push_event_id
       LEFT JOIN admin_device_tokens dt ON dt.id = d.device_token_id
       LEFT JOIN admins a ON a.id = d.admin_id
       WHERE d.store_id = ?
         AND (
           (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?))
           OR (d.status = 'sending' AND d.lease_expires_at IS NOT NULL AND d.lease_expires_at <= ?)
         )
       ORDER BY d.id ASC
       LIMIT ?`,
      [STORE_2_ID, nowSql, nowSql, safeLimit]
    );
    candidates = rows || [];
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(err.message || ''))) {
      return { skipped: true, reason: 'MIGRATION_MISSING', processed: 0, sent_count: 0 };
    }
    console.warn('[AdminPush Retry] Query failed:', err.message);
    return { skipped: true, reason: err.message, processed: 0, sent_count: 0 };
  }

  if (candidates.length === 0) {
    return { skipped: false, processed: 0, sent_count: 0, retry_scheduled_count: 0, skipped_inactive: 0, exhausted_count: 0 };
  }

  const claimedForSend = [];
  const touchedEvents = new Set();
  let skippedInactive = 0;
  let expiredHistorical = 0;

  for (const row of candidates) {
    touchedEvents.add(row.push_event_id);

    // Atomic lease claim prevents concurrent worker duplicate sends
    const claimed = await claimDeliveryRow(row.id);
    if (!claimed) continue;

    // Historical order protection on retries
    if (row.event_created_at) {
      const eventDate = row.event_created_at instanceof Date ? row.event_created_at : new Date(row.event_created_at);
      if (!isNaN(eventDate.getTime()) && (nowMs - eventDate.getTime()) > maxAgeMs) {
        expiredHistorical++;
        await db.execute(
          `UPDATE admin_order_push_deliveries
           SET status = 'exhausted', lease_expires_at = NULL, next_retry_at = NULL,
               last_error_code = 'HISTORICAL_EXPIRED', last_error_message = 'Exceeded max order alert age window', updated_at = NOW()
           WHERE id = ?`,
          [row.id]
        ).catch(() => {});
        continue;
      }
    }

    // Recheck admin active status & device registration immediately before retry
    if (!row.device_enabled || !row.admin_active || !row.fcm_token) {
      skippedInactive++;
      await db.execute(
        `UPDATE admin_order_push_deliveries
         SET status = 'skipped_inactive', lease_expires_at = NULL, next_retry_at = NULL,
             last_error_code = ?, last_error_message = 'Admin revoked or device unregistered before retry', updated_at = NOW()
         WHERE id = ?`,
        [!row.admin_active ? 'ADMIN_INACTIVE' : 'DEVICE_DISABLED', row.id]
      ).catch(() => {});
      continue;
    }

    // Enforce maxAttempts ceiling
    const nextAttempt = Number(row.attempt_count || 0) + 1;
    if (nextAttempt > maxAttempts) {
      expiredHistorical++;
      await db.execute(
        `UPDATE admin_order_push_deliveries
         SET status = 'exhausted', lease_expires_at = NULL, next_retry_at = NULL,
             last_error_code = 'MAX_ATTEMPTS_EXCEEDED', last_error_message = 'Retry ceiling reached', updated_at = NOW()
         WHERE id = ?`,
        [row.id]
      ).catch(() => {});
      continue;
    }

    claimedForSend.push({
      id: row.id,
      push_event_id: row.push_event_id,
      device_token_id: row.device_token_id,
      admin_id: row.admin_id,
      fcm_token: row.fcm_token,
      order_kind: row.order_kind,
      order_id: row.order_id,
      order_number: row.order_number,
      payment_method: row.payment_method,
      attempt_count: nextAttempt
    });
  }

  let execStats = { sent_count: 0, retry_scheduled_count: 0, permanent_fail_count: 0, exhausted_count: 0, invalidated_count: 0 };
  if (claimedForSend.length > 0) {
    execStats = await executeClaimedDeliveries(claimedForSend, maxAttempts);
  }

  for (const evId of touchedEvents) {
    await refreshEventSummary(evId);
  }

  return {
    skipped: false,
    processed: claimedForSend.length + skippedInactive + expiredHistorical,
    sent_count: execStats.sent_count,
    retry_scheduled_count: execStats.retry_scheduled_count,
    permanent_fail_count: execStats.permanent_fail_count,
    invalidated_count: execStats.invalidated_count,
    exhausted_count: execStats.exhausted_count + expiredHistorical,
    skipped_inactive: skippedInactive
  };
}

/**
 * Start background retry worker (uses unref'd timer so process shutdown isn't blocked).
 */
function startRetryWorker() {
  if (retryTimer) return;
  if (!isPushEnabled()) {
    console.log('[AdminPush] Retry worker not started (MARSHANS_FCM_ENABLED=false).');
    return;
  }

  const intervalMs = getRetryIntervalMs();
  retryTimer = setInterval(async () => {
    if (retryCycleInFlight) return;
    retryCycleInFlight = true;
    try {
      await processPendingRetries();
    } catch (err) {
      console.warn('[AdminPush Retry Worker Error]', err.message);
    } finally {
      retryCycleInFlight = false;
    }
  }, intervalMs);

  if (typeof retryTimer.unref === 'function') {
    retryTimer.unref();
  }
}

function stopRetryWorker() {
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}

module.exports = {
  STORE_2_ID,
  DEFAULT_CHANNEL_ID,
  DEFAULT_SOUND_NAME,
  DEFAULT_MAX_RETRY_ATTEMPTS,
  BACKOFF_SECONDS_SCHEDULE,
  FCM_MULTICAST_LIMIT,
  PERMANENT_TOKEN_ERROR_CODES,
  hashToken,
  validateFcmToken,
  isPushEnabled,
  isMessagingConfigured,
  getMaxRetryAttempts,
  getBackoffDelaySeconds,
  evaluateOrderEligibility,
  buildOrderPushMessage,
  checkPushTablesExist,
  registerDeviceToken,
  unregisterDeviceToken,
  getAdminDeviceStatus,
  describePushReadiness,
  notifyNewMarshansOrder,
  processPendingRetries,
  startRetryWorker,
  stopRetryWorker,
  __setTestAdapters,
  __resetTestAdapters
};
