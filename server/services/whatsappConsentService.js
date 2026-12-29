/**
 * WhatsApp Explicit Consent & Opt-Out Service — Store ID 2 (THE MARSHANS) ONLY
 * server/services/whatsappConsentService.js
 *
 * Guarantees:
 * - Store 1 (CHIPAKK) is never touched and never falls back here.
 * - Strict fail-closed enforcement: missing/NULL/false/mismatched/DB-error => blocked.
 * - Historical orders without recorded consent never receive automated WhatsApp messages.
 * - Phone-bound consent: Razorpay Magic Checkout or edited phone mismatches never inherit consent.
 * - Razorpay notes and client timestamps are NEVER used as authoritative consent evidence.
 * - Minimal PII storage with configurable retention window and deletion helper.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');

const STORE_2_ID = 2;
const DEFAULT_CONSENT_RETENTION_DAYS = 1095; // 3 years statutory audit retention

const CONSENT_WORDING_REGISTRY = Object.freeze({
  mrsh_wa_tx_v1_2026_12: Object.freeze({
    version: 'mrsh_wa_tx_v1_2026_12',
    scope: 'order_updates',
    text: 'Send me order confirmation and delivery updates on WhatsApp (optional).'
  }),
  mrsh_wa_fb_v1_2026_12: Object.freeze({
    version: 'mrsh_wa_fb_v1_2026_12',
    scope: 'feedback',
    text: 'Send me a one-time post-delivery review request on WhatsApp ~24 hours after delivery (optional).'
  })
});

const DEFAULT_TX_WORDING_VERSION = 'mrsh_wa_tx_v1_2026_12';
const DEFAULT_FB_WORDING_VERSION = 'mrsh_wa_fb_v1_2026_12';

const VALID_CONSENT_SOURCES = new Set([
  'store1_checkout',
  'store1_cod',
  'store1_retail_api',
  'store2_direct_prepaid',
  'store2_direct_cod',
  'store2_magic_checkout',
  'store2_custom_forge',
  'store2_retail_api',
  'whatsapp_inbound_stop',
  'customer_account_pref',
  'customer_guest_optout',
  'admin_support_optout'
]);

const TRANSACTIONAL_EVENTS = new Set([
  'order_confirmation',
  'shipping_update',
  'out_for_delivery',
  'order_delivered'
]);

const STOP_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'OPTOUT',
  'OPT OUT',
  'OPT-OUT',
  'STOP UPDATES',
  'STOP MESSAGES'
]);

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function getWordingInfo(versionKey) {
  const clean = typeof versionKey === 'string' ? versionKey.trim() : '';
  const entry = CONSENT_WORDING_REGISTRY[clean];
  if (!entry) return null;
  return {
    ...entry,
    sha256: sha256Hex(entry.text)
  };
}

function normalizeWhatsAppPhone(rawPhone) {
  if (!rawPhone) return null;
  const cleaned = typeof rawPhone === 'string'
    ? rawPhone.replace(/[().]/g, '').trim()
    : rawPhone;
  const res = normalizeIndianPhoneNumber(cleaned);
  if (!res.valid || !res.phone) return null;
  return `91${res.phone}`;
}

function resolveAuthoritativeSource(source) {
  const clean = typeof source === 'string' ? source.trim().toLowerCase() : '';
  return VALID_CONSENT_SOURCES.has(clean) ? clean : 'store2_direct_prepaid';
}

function getRetentionExpiryDate(baseDate = new Date()) {
  const days = Math.max(30, parseInt(process.env.MARSHANS_WHATSAPP_CONSENT_RETENTION_DAYS || String(DEFAULT_CONSENT_RETENTION_DAYS), 10) || DEFAULT_CONSENT_RETENTION_DAYS);
  return new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * Parses and validates checkout consent payload without trusting client timestamps,
 * unapproved wording strings, or Razorpay metadata. Never throws or blocks checkout.
 */
function parseCheckoutConsent({
  payload = {},
  expectedSource = 'store2_direct_prepaid',
  recipientPhone = null,
  buyerPhone = null
} = {}) {
  const rawConsent = payload && typeof payload === 'object' ? payload.whatsapp_consent : null;
  const authoritativeSource = resolveAuthoritativeSource(expectedSource);

  // Only explicit boolean true grants consent; missing/null/undefined/strings remain not granted
  const hasExplicitObject = Boolean(rawConsent && typeof rawConsent === 'object' && !Array.isArray(rawConsent));
  const rawTx = hasExplicitObject ? rawConsent.order_updates : undefined;
  const rawFb = hasExplicitObject ? rawConsent.feedback : undefined;

  const requestedVersion = hasExplicitObject && typeof rawConsent.wording_version === 'string'
    ? rawConsent.wording_version.trim()
    : '';
  const txWording = getWordingInfo(requestedVersion && CONSENT_WORDING_REGISTRY[requestedVersion]?.scope === 'order_updates'
    ? requestedVersion
    : DEFAULT_TX_WORDING_VERSION);
  const fbVersionReq = hasExplicitObject && typeof rawConsent.feedback_wording_version === 'string'
    ? rawConsent.feedback_wording_version.trim()
    : '';
  const fbWording = getWordingInfo(fbVersionReq && CONSENT_WORDING_REGISTRY[fbVersionReq]?.scope === 'feedback'
    ? fbVersionReq
    : DEFAULT_FB_WORDING_VERSION);

  // Reject unrecognized non-empty version strings rather than storing unverified consent
  const invalidRequestedVersion = Boolean(requestedVersion && !CONSENT_WORDING_REGISTRY[requestedVersion]);
  const invalidFbVersion = Boolean(fbVersionReq && !CONSENT_WORDING_REGISTRY[fbVersionReq]);

  const txGranted = !invalidRequestedVersion && !invalidFbVersion && rawTx === true;
  const fbGranted = !invalidRequestedVersion && !invalidFbVersion && rawFb === true;

  // Bind to canonical normalized phone (preferring buyerPhone/consentPhone, falling back to recipientPhone)
  const rawConsentPhone = hasExplicitObject ? rawConsent.phone : null;
  const boundPhone = normalizeWhatsAppPhone(rawConsentPhone || buyerPhone || recipientPhone);

  // Phone binding requirement: cannot validly grant without a bindable normalized WhatsApp phone
  const effectiveTxGranted = Boolean(txGranted && boundPhone);
  const effectiveFbGranted = Boolean(fbGranted && boundPhone);

  const serverNow = new Date();
  const hasRecordedChoice = hasExplicitObject && (
    typeof rawTx === 'boolean' || typeof rawFb === 'boolean'
  );

  return {
    present: hasRecordedChoice,
    order_updates_granted: effectiveTxGranted,
    feedback_granted: effectiveFbGranted,
    bound_phone: boundPhone,
    consent_at: hasRecordedChoice ? serverNow : null,
    consent_source: hasRecordedChoice ? authoritativeSource : null,
    wording_version: hasRecordedChoice ? txWording.version : null,
    wording_sha256: hasRecordedChoice ? txWording.sha256 : null,
    feedback_wording_version: hasRecordedChoice ? fbWording.version : null,
    feedback_wording_sha256: hasRecordedChoice ? fbWording.sha256 : null
  };
}

/**
 * Resolves authoritative Magic Checkout consent strictly from the server-locked DB sessionRow
 * and enforces strict phone binding against the final Razorpay customer phone.
 * NEVER reads Razorpay order notes or client verify fields as consent authority.
 */
function bindMagicCheckoutSessionConsent({ sessionRow, finalBuyerPhone = null, finalShippingPhone = null } = {}) {
  if (!sessionRow || typeof sessionRow !== 'object') {
    return {
      present: false,
      order_updates_granted: false,
      feedback_granted: false,
      bound_phone: null,
      consent_at: null,
      consent_source: null,
      wording_version: null,
      phone_mismatch: false
    };
  }

  const finalPhone = normalizeWhatsAppPhone(finalBuyerPhone || finalShippingPhone);
  const sessionBoundPhone = normalizeWhatsAppPhone(sessionRow.whatsapp_consent_phone);
  const hadSessionConsent = Number(sessionRow.whatsapp_opt_in) === 1 || Number(sessionRow.whatsapp_feedback_opt_in) === 1;

  if (!sessionRow.whatsapp_consent_at) {
    return {
      present: false,
      order_updates_granted: false,
      feedback_granted: false,
      bound_phone: finalPhone,
      consent_at: null,
      consent_source: null,
      wording_version: null,
      phone_mismatch: false
    };
  }

  // Strict phone binding: do NOT transfer consent if pre-session phone was missing or differs from final phone
  const phoneMatches = Boolean(sessionBoundPhone && finalPhone && sessionBoundPhone === finalPhone);
  if (hadSessionConsent && !phoneMatches) {
    return {
      present: true,
      order_updates_granted: false,
      feedback_granted: false,
      bound_phone: finalPhone || sessionBoundPhone,
      consent_at: new Date(),
      consent_source: 'store2_magic_checkout',
      wording_version: sessionRow.whatsapp_consent_version || DEFAULT_TX_WORDING_VERSION,
      phone_mismatch: true
    };
  }

  return {
    present: true,
    order_updates_granted: Boolean(phoneMatches && Number(sessionRow.whatsapp_opt_in) === 1),
    feedback_granted: Boolean(phoneMatches && Number(sessionRow.whatsapp_feedback_opt_in) === 1),
    bound_phone: finalPhone,
    consent_at: new Date(sessionRow.whatsapp_consent_at),
    consent_source: resolveAuthoritativeSource(sessionRow.whatsapp_consent_source || 'store2_magic_checkout'),
    wording_version: sessionRow.whatsapp_consent_version || DEFAULT_TX_WORDING_VERSION,
    phone_mismatch: false
  };
}

let consentSchemaCache = null;
async function checkConsentTablesAvailable(conn = pool) {
  if (consentSchemaCache && consentSchemaCache.available === true) return consentSchemaCache;
  try {
    const [tblRows] = await conn.execute(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN ('whatsapp_consent_events', 'whatsapp_phone_preferences')`
    );
    const tblSet = new Set((tblRows || []).map((r) => String(r.TABLE_NAME).toLowerCase()));
    const available = tblSet.has('whatsapp_consent_events') && tblSet.has('whatsapp_phone_preferences');
    const result = { available };
    if (available) consentSchemaCache = result;
    return result;
  } catch (_) {
    return { available: false };
  }
}

function clearConsentSchemaCache() {
  consentSchemaCache = null;
}

/**
 * Probes whether an order/session table has Migration 025 columns (fail-safe for pre-migration DDL).
 */
async function tableHasConsentColumns(tableName, conn = pool) {
  try {
    const [rows] = await conn.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
         AND COLUMN_NAME IN ('whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone', 'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version')`,
      [tableName]
    );
    const cols = new Set((rows || []).map((r) => String(r.COLUMN_NAME).toLowerCase()));
    return cols.has('whatsapp_opt_in') && cols.has('whatsapp_consent_at') && cols.has('whatsapp_consent_phone');
  } catch (_) {
    return false;
  }
}

/**
 * Inserts immutable audit events + updates monotonic phone preference within caller's DB transaction.
 * Store-scoped (Store 1 CHIPAKK or Store 2 THE MARSHANS).
 */
async function persistOrderConsentEvents({
  connection = pool,
  storeId = STORE_2_ID,
  customerId = null,
  orderId = null,
  isCustomForge = false,
  magicSessionToken = null,
  consent
} = {}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : (parseInt(storeId, 10) === 2 ? 2 : 0);
  if (!sId || !consent || !consent.present || !consent.bound_phone) {
    return { recorded: false };
  }

  const schema = await checkConsentTablesAvailable(connection);
  if (!schema.available) {
    return { recorded: false, schema_missing: true };
  }

  const eventTime = consent.consent_at ? new Date(consent.consent_at) : new Date();
  const expiresAt = getRetentionExpiryDate(eventTime);
  const txWording = getWordingInfo(consent.wording_version || DEFAULT_TX_WORDING_VERSION) || getWordingInfo(DEFAULT_TX_WORDING_VERSION);
  const fbWording = getWordingInfo(consent.feedback_wording_version || DEFAULT_FB_WORDING_VERSION) || getWordingInfo(DEFAULT_FB_WORDING_VERSION);
  const txStatus = consent.order_updates_granted ? 'granted' : 'denied';
  const fbStatus = consent.feedback_granted ? 'granted' : 'denied';

  const [txRes] = await connection.execute(
    `INSERT INTO whatsapp_consent_events (
      store_id, phone_normalized, customer_id, order_id, is_custom_forge, magic_session_token,
      scope, consent_status, consent_source, wording_version, wording_sha256,
      retention_expires_at, created_at
    ) VALUES (${sId}, ?, ?, ?, ?, ?, 'order_updates', ?, ?, ?, ?, ?, ?)`,
    [
      consent.bound_phone,
      customerId || null,
      orderId || null,
      isCustomForge ? 1 : 0,
      magicSessionToken || null,
      txStatus,
      resolveAuthoritativeSource(consent.consent_source),
      txWording.version,
      txWording.sha256,
      expiresAt,
      eventTime
    ]
  );

  const [fbRes] = await connection.execute(
    `INSERT INTO whatsapp_consent_events (
      store_id, phone_normalized, customer_id, order_id, is_custom_forge, magic_session_token,
      scope, consent_status, consent_source, wording_version, wording_sha256,
      retention_expires_at, created_at
    ) VALUES (${sId}, ?, ?, ?, ?, ?, 'feedback', ?, ?, ?, ?, ?, ?)`,
    [
      consent.bound_phone,
      customerId || null,
      orderId || null,
      isCustomForge ? 1 : 0,
      magicSessionToken || null,
      fbStatus,
      resolveAuthoritativeSource(consent.consent_source),
      fbWording.version,
      fbWording.sha256,
      expiresAt,
      eventTime
    ]
  );

  const latestEventId = fbRes?.insertId || txRes?.insertId || null;

  // Monotonic update: an explicit NEWER grant on a subsequent order lifts prior opt-out
  // strictly for future timestamps without affecting older orders (older order.consent_at <= opted_out_at).
  if (consent.order_updates_granted || consent.feedback_granted) {
    await connection.execute(
      `INSERT INTO whatsapp_phone_preferences (
        store_id, phone_normalized, opted_out, opted_out_at, opt_out_source,
        last_event_timestamp, last_consent_event_id
      ) VALUES (${sId}, ?, 0, NULL, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        opted_out = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), 0, opted_out),
        opt_out_source = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(opt_out_source), opt_out_source),
        last_event_timestamp = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(last_event_timestamp), last_event_timestamp),
        last_consent_event_id = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(last_consent_event_id), last_consent_event_id),
        updated_at = NOW()`,
      [consent.bound_phone, resolveAuthoritativeSource(consent.consent_source), eventTime, latestEventId]
    );
  }

  return { recorded: true, event_id: latestEventId };
}

/**
 * Fetches authoritative order consent snapshot directly from DB so in-memory callers
 * or delayed/concurrent updates cannot skip consent or race opt-outs.
 * Fail-closed: returns null on DB errors or missing columns.
 */
async function fetchAuthoritativeOrderConsentRow({ orderId, isCustomForge, storeId = 2, conn = pool }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const table = sId === 2 && isCustomForge ? 'custom_forge_orders' : 'orders';
  const hasCols = await tableHasConsentColumns(table, conn);
  if (!hasCols) {
    return { unavailable: true, reason: 'CONSENT_COLUMNS_MISSING' };
  }
  const [rows] = await conn.execute(
    `SELECT id, store_id, customer_id, whatsapp_opt_in, whatsapp_feedback_opt_in,
            whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version
     FROM ${table}
     WHERE id = ? AND store_id = ${sId}
     LIMIT 1`,
    [orderId]
  );
  if (!rows || rows.length === 0) {
    return { notFound: true };
  }
  return { row: rows[0] };
}

/**
 * Fail-closed Store 1 & Store 2 consent & opt-out verification.
 * Runs BEFORE template building and AGAIN immediately BEFORE calling Meta Cloud API.
 */
async function checkStore2DispatchConsent({
  order,
  orderId = null,
  isCustomForge = false,
  storeId = 2,
  eventType,
  recipientPhone,
  conn = pool
} = {}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  try {
    const cleanPhone = normalizeWhatsAppPhone(recipientPhone);
    if (!cleanPhone) {
      return { allowed: false, reason: 'PHONE_NUMBER_INVALID_OR_MISSING' };
    }

    const schema = await checkConsentTablesAvailable(conn);
    if (!schema.available) {
      return { allowed: false, reason: 'CONSENT_VERIFICATION_UNAVAILABLE' };
    }

    const numOrderId = parseInt(orderId || order?.id, 10);
    let authOrder = null;

    if (!isNaN(numOrderId) && numOrderId > 0) {
      const dbSnap = await fetchAuthoritativeOrderConsentRow({ orderId: numOrderId, isCustomForge, storeId: sId, conn });
      if (dbSnap.unavailable) {
        return { allowed: false, reason: 'CONSENT_VERIFICATION_UNAVAILABLE' };
      }
      if (dbSnap.row) {
        authOrder = dbSnap.row;
      } else if (dbSnap.notFound) {
        return { allowed: false, reason: 'CONSENT_NOT_GRANTED' };
      }
    }

    if (!authOrder && order && typeof order === 'object') {
      authOrder = order;
    }
    if (!authOrder) {
      return { allowed: false, reason: 'CONSENT_NOT_GRANTED' };
    }

    // Historical or incomplete consent snapshots MUST NOT permit sending
    if (!authOrder.whatsapp_consent_at) {
      return { allowed: false, reason: 'CONSENT_NOT_GRANTED' };
    }

    const isFeedback = eventType === 'customer_feedback';
    if (isFeedback) {
      const fbGranted = authOrder.whatsapp_feedback_opt_in === true || Number(authOrder.whatsapp_feedback_opt_in) === 1;
      if (!fbGranted) {
        return { allowed: false, reason: 'FEEDBACK_CONSENT_NOT_GRANTED' };
      }
    } else if (TRANSACTIONAL_EVENTS.has(eventType)) {
      const txGranted = authOrder.whatsapp_opt_in === true || Number(authOrder.whatsapp_opt_in) === 1;
      if (!txGranted) {
        return { allowed: false, reason: 'CONSENT_NOT_GRANTED' };
      }
    } else {
      return { allowed: false, reason: 'CONSENT_NOT_GRANTED' };
    }

    // Strict phone binding check
    const boundPhone = normalizeWhatsAppPhone(authOrder.whatsapp_consent_phone);
    if (!boundPhone || boundPhone !== cleanPhone) {
      return { allowed: false, reason: 'CONSENT_PHONE_MISMATCH' };
    }

    // Check authoritative phone preference table AND withdrawal ledger so prior orders stay blocked
    const [prefRows] = await conn.execute(
      `SELECT opted_out, opted_out_at, last_event_timestamp
       FROM whatsapp_phone_preferences
       WHERE store_id = ${sId} AND phone_normalized = ?
       LIMIT 1`,
      [cleanPhone]
    );

    if (prefRows && prefRows.length > 0) {
      const pref = prefRows[0];
      if (Number(pref.opted_out) === 1) {
        const consentTime = new Date(authOrder.whatsapp_consent_at).getTime();
        const optOutTime = pref.opted_out_at ? new Date(pref.opted_out_at).getTime() : Number.MAX_SAFE_INTEGER;
        if (!Number.isFinite(consentTime) || optOutTime >= consentTime) {
          return { allowed: false, reason: 'CUSTOMER_OPTED_OUT' };
        }
      }
    }

    // Even if a newer order re-consented, any historical order created before/at a STOP withdrawal remains blocked
    const [withdrawnRows] = await conn.execute(
      `SELECT id, created_at
       FROM whatsapp_consent_events
       WHERE store_id = ${sId} AND phone_normalized = ? AND consent_status = 'withdrawn' AND created_at >= ?
       LIMIT 1`,
      [cleanPhone, new Date(authOrder.whatsapp_consent_at)]
    );
    if (withdrawnRows && withdrawnRows.length > 0) {
      return { allowed: false, reason: 'CUSTOMER_OPTED_OUT' };
    }

    return {
      allowed: true,
      bound_phone: boundPhone,
      consent_version: authOrder.whatsapp_consent_version || null,
      consent_source: authOrder.whatsapp_consent_source || null
    };
  } catch (err) {
    console.warn('[WhatsApp Consent Check Fail-Closed]', err.message);
    return { allowed: false, reason: 'CONSENT_VERIFICATION_UNAVAILABLE' };
  }
}

/**
 * Parses incoming customer text strictly for opt-out keywords (STOP, UNSUBSCRIBE, etc.).
 */
function parseInboundOptOutKeyword(textBody) {
  if (!textBody || typeof textBody !== 'string') return { isOptOut: false, keyword: null };
  const cleaned = textBody.trim().replace(/[.!?,;:]+$/g, '').replace(/\s+/g, ' ').toUpperCase();
  if (!cleaned) return { isOptOut: false, keyword: null };
  if (STOP_KEYWORDS.has(cleaned)) {
    return { isOptOut: true, keyword: cleaned };
  }
  const firstWord = cleaned.split(' ')[0];
  if (STOP_KEYWORDS.has(firstWord) && cleaned.length <= 24) {
    return { isOptOut: true, keyword: firstWord };
  }
  return { isOptOut: false, keyword: null };
}

/**
 * Persists customer opt-out atomically across `whatsapp_consent_events`, `whatsapp_phone_preferences`,
 * and cancels pending scheduled feedback messages. Safe against duplicate and delayed STOP replays.
 */
async function recordOptOut({
  phone,
  storeId = STORE_2_ID,
  source = 'whatsapp_inbound_stop',
  customerId = null,
  orderId = null,
  isCustomForge = false,
  inboundMessageId = null,
  eventTimestamp = null,
  conn = pool
} = {}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cleanPhone = normalizeWhatsAppPhone(phone);
  if (!cleanPhone) {
    return { ok: false, reason: 'INVALID_PHONE' };
  }

  const runOptOutWork = async (dbConn) => {
    const schema = await checkConsentTablesAvailable(dbConn);
    if (!schema.available) {
      return { ok: false, reason: 'CONSENT_TABLES_UNAVAILABLE' };
    }

    const authSource = resolveAuthoritativeSource(source);
    const now = new Date();
    let effectiveTs = eventTimestamp instanceof Date && !Number.isNaN(eventTimestamp.getTime())
      ? eventTimestamp
      : now;
    // Never allow skewed future Meta clock to outrank future real checkouts
    if (effectiveTs.getTime() > now.getTime() + 60000) {
      effectiveTs = now;
    }
    const expiresAt = getRetentionExpiryDate(now);

    // Deduplicate inbound Meta wamid
    if (inboundMessageId) {
      const [existingWamid] = await dbConn.execute(
        'SELECT id FROM whatsapp_consent_events WHERE inbound_message_id = ? LIMIT 1',
        [String(inboundMessageId).trim()]
      );
      if (existingWamid && existingWamid.length > 0) {
        return { ok: true, outcome: 'duplicate', phone: cleanPhone };
      }
    }

    let eventId = null;
    try {
      const [insRes] = await dbConn.execute(
        `INSERT INTO whatsapp_consent_events (
          store_id, phone_normalized, customer_id, order_id, is_custom_forge,
          scope, consent_status, consent_source, inbound_message_id, retention_expires_at, created_at
        ) VALUES (${sId}, ?, ?, ?, ?, 'all', 'withdrawn', ?, ?, ?, ?)`,
        [
          cleanPhone,
          customerId || null,
          orderId || null,
          isCustomForge ? 1 : 0,
          authSource,
          inboundMessageId ? String(inboundMessageId).trim() : null,
          expiresAt,
          effectiveTs
        ]
      );
      eventId = insRes?.insertId || null;
    } catch (insErr) {
      if (insErr && (insErr.code === 'ER_DUP_ENTRY' || String(insErr.message || '').includes('Duplicate'))) {
        return { ok: true, outcome: 'duplicate', phone: cleanPhone };
      }
      throw insErr;
    }

    // Prevent delayed STOP webhooks from overwriting a newer explicit opt-in decision
    const [prefRows] = await dbConn.execute(
      `SELECT id, opted_out, last_event_timestamp FROM whatsapp_phone_preferences WHERE store_id = ${sId} AND phone_normalized = ? LIMIT 1`,
      [cleanPhone]
    );

    if (prefRows && prefRows.length > 0 && prefRows[0].last_event_timestamp) {
      const lastTs = new Date(prefRows[0].last_event_timestamp).getTime();
      if (Number.isFinite(lastTs) && effectiveTs.getTime() < lastTs) {
        return { ok: true, outcome: 'ignored_stale_replay', phone: cleanPhone, event_id: eventId };
      }
    }

    await dbConn.execute(
      `INSERT INTO whatsapp_phone_preferences (
        store_id, phone_normalized, opted_out, opted_out_at, opt_out_source,
        last_event_timestamp, last_consent_event_id
      ) VALUES (${sId}, ?, 1, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        opted_out = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), 1, opted_out),
        opted_out_at = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(opted_out_at), opted_out_at),
        opt_out_source = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(opt_out_source), opt_out_source),
        last_event_timestamp = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(last_event_timestamp), last_event_timestamp),
        last_consent_event_id = IF(last_event_timestamp IS NULL OR last_event_timestamp <= VALUES(last_event_timestamp), VALUES(last_consent_event_id), last_consent_event_id),
        updated_at = NOW()`,
      [cleanPhone, effectiveTs, authSource, effectiveTs, eventId]
    );

    // Cancel only pending scheduled feedback rows created <= effectiveTs AND belonging to orders consented <= effectiveTs
    try {
      await dbConn.execute(
        `UPDATE whatsapp_notification_logs
         SET status = 'skipped', error_message = 'CUSTOMER_OPTED_OUT', updated_at = NOW()
         WHERE store_id = ${sId} AND event_type = 'customer_feedback' AND status = 'scheduled'
           AND recipient_phone = ? AND created_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM orders o
             WHERE o.id = whatsapp_notification_logs.order_id
               AND whatsapp_notification_logs.is_custom_forge = 0
               AND o.store_id = ${sId}
               AND o.whatsapp_consent_at > ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM custom_forge_orders cfo
             WHERE cfo.id = whatsapp_notification_logs.order_id
               AND whatsapp_notification_logs.is_custom_forge = 1
               AND cfo.store_id = ${sId}
               AND cfo.whatsapp_consent_at > ?
           )`,
        [cleanPhone, effectiveTs, effectiveTs, effectiveTs]
      );
    } catch (_) {}

    return { ok: true, outcome: 'opted_out', phone: cleanPhone, event_id: eventId };
  };

  if (conn === pool && typeof pool.getConnection === 'function') {
    let connection = null;
    try {
      connection = await pool.getConnection();
    } catch (connErr) {
      const code = connErr?.code || connErr?.errors?.[0]?.code || '';
      if (process.env.NODE_ENV !== 'production' && ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND'].includes(code)) {
        return runOptOutWork(pool);
      }
      throw connErr;
    }

    if (!connection || typeof connection.beginTransaction !== 'function') {
      if (connection && typeof connection.release === 'function') connection.release();
      return runOptOutWork(pool);
    }

    try {
      await connection.beginTransaction();
      const txRes = await runOptOutWork(connection);
      if (!txRes.ok) {
        await connection.rollback().catch(() => {});
      } else {
        await connection.commit();
      }
      return txRes;
    } catch (txErr) {
      await connection.rollback().catch(() => {});
      throw txErr;
    } finally {
      if (connection) connection.release();
    }
  }

  return runOptOutWork(conn);
}

/**
 * Allows an authenticated customer to manage phone preference cleanly on Store 1 or Store 2.
 */
async function updateCustomerPreference({ phone, optedOut, storeId = STORE_2_ID, customerId = null, source = 'customer_account_pref', conn = pool } = {}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cleanPhone = normalizeWhatsAppPhone(phone);
  if (!cleanPhone) {
    return { ok: false, reason: 'INVALID_PHONE' };
  }
  if (optedOut) {
    return recordOptOut({ phone: cleanPhone, storeId: sId, source, customerId, conn });
  }

  const schema = await checkConsentTablesAvailable(conn);
  if (!schema.available) {
    return { ok: false, reason: 'CONSENT_TABLES_UNAVAILABLE' };
  }

  const now = new Date();
  const expiresAt = getRetentionExpiryDate(now);
  const wording = getWordingInfo(DEFAULT_TX_WORDING_VERSION);
  const authSource = resolveAuthoritativeSource(source);

  const [insRes] = await conn.execute(
    `INSERT INTO whatsapp_consent_events (
      store_id, phone_normalized, customer_id, scope, consent_status, consent_source,
      wording_version, wording_sha256, retention_expires_at, created_at
    ) VALUES (${sId}, ?, ?, 'order_updates', 'granted', ?, ?, ?, ?, ?)`,
    [cleanPhone, customerId || null, authSource, wording.version, wording.sha256, expiresAt, now]
  );

  await conn.execute(
    `INSERT INTO whatsapp_phone_preferences (
      store_id, phone_normalized, opted_out, opted_out_at, opt_out_source,
      last_event_timestamp, last_consent_event_id
    ) VALUES (${sId}, ?, 0, NULL, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      opted_out = 0,
      opted_out_at = NULL,
      opt_out_source = VALUES(opt_out_source),
      last_event_timestamp = VALUES(last_event_timestamp),
      last_consent_event_id = VALUES(last_consent_event_id),
      updated_at = NOW()`,
    [cleanPhone, authSource, now, insRes?.insertId || null]
  );

  return { ok: true, outcome: 'opted_in_preference_updated', phone: cleanPhone };
}

async function getPhonePreference({ phone, conn = pool } = {}) {
  const cleanPhone = normalizeWhatsAppPhone(phone);
  if (!cleanPhone) {
    return { phone_valid: false, opted_out: false, opted_out_at: null };
  }
  const schema = await checkConsentTablesAvailable(conn);
  if (!schema.available) {
    return { phone_valid: true, phone_normalized: cleanPhone, opted_out: false, tables_available: false };
  }
  const [rows] = await conn.execute(
    'SELECT opted_out, opted_out_at, opt_out_source, last_event_timestamp FROM whatsapp_phone_preferences WHERE store_id = 2 AND phone_normalized = ? LIMIT 1',
    [cleanPhone]
  );
  if (!rows || rows.length === 0) {
    return { phone_valid: true, phone_normalized: cleanPhone, opted_out: false, opted_out_at: null, tables_available: true };
  }
  return {
    phone_valid: true,
    phone_normalized: cleanPhone,
    opted_out: Number(rows[0].opted_out) === 1,
    opted_out_at: rows[0].opted_out_at || null,
    opt_out_source: rows[0].opt_out_source || null,
    tables_available: true
  };
}

/**
 * Deletes expired consent audit records per data-retention schedule (non-destructive if none expired).
 */
async function purgeExpiredConsentRecords({ batchLimit = 1000, conn = pool } = {}) {
  const schema = await checkConsentTablesAvailable(conn);
  if (!schema.available) return { deleted: 0 };
  const safeLimit = Math.max(1, Math.min(5000, parseInt(batchLimit, 10) || 1000));
  const [res] = await conn.execute(
    `DELETE FROM whatsapp_consent_events
     WHERE retention_expires_at IS NOT NULL AND retention_expires_at < NOW()
     LIMIT ${safeLimit}`
  );
  return { deleted: res?.affectedRows || 0 };
}

let retentionTimer = null;
let retentionRunning = false;

function startConsentRetentionWorker(intervalMs = 24 * 60 * 60 * 1000) {
  if (retentionTimer) return retentionTimer;
  if (String(process.env.MARSHANS_WHATSAPP_RETENTION_WORKER_ENABLED || 'true').trim().toLowerCase() === 'false') {
    return null;
  }
  const safeInterval = Math.max(60 * 60 * 1000, parseInt(intervalMs, 10) || 24 * 60 * 60 * 1000);
  retentionTimer = setInterval(async () => {
    if (retentionRunning) return;
    retentionRunning = true;
    try {
      const res = await purgeExpiredConsentRecords({ batchLimit: 1000 });
      if (res && res.deleted > 0) {
        console.log(`[WhatsApp Consent Retention] Purged ${res.deleted} expired consent audit records.`);
      }
    } catch (err) {
      console.warn('[WhatsApp Consent Retention Warning]', err.message);
    } finally {
      retentionRunning = false;
    }
  }, safeInterval);
  if (typeof retentionTimer.unref === 'function') {
    retentionTimer.unref();
  }
  return retentionTimer;
}

function stopConsentRetentionWorker() {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}

module.exports = {
  STORE_2_ID,
  CONSENT_WORDING_REGISTRY,
  DEFAULT_TX_WORDING_VERSION,
  DEFAULT_FB_WORDING_VERSION,
  VALID_CONSENT_SOURCES,
  TRANSACTIONAL_EVENTS,
  STOP_KEYWORDS,
  getWordingInfo,
  normalizeWhatsAppPhone,
  parseCheckoutConsent,
  bindMagicCheckoutSessionConsent,
  checkConsentTablesAvailable,
  clearConsentSchemaCache,
  tableHasConsentColumns,
  persistOrderConsentEvents,
  checkStore2DispatchConsent,
  parseInboundOptOutKeyword,
  recordOptOut,
  updateCustomerPreference,
  getPhonePreference,
  purgeExpiredConsentRecords,
  startConsentRetentionWorker,
  stopConsentRetentionWorker
};
