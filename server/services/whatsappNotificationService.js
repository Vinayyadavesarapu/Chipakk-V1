/**
 * WhatsApp Notification Service — Multi-Store (Store ID 1: CHIPAKK, Store ID 2: THE MARSHANS)
 * server/services/whatsappNotificationService.js
 *
 * Implements server-side Meta WhatsApp Cloud API integration using the shared
 * WhatsApp Business Phone Number & approved Meta templates for both stores.
 *
 * Supported Approved Meta Templates:
 * 1. marshans_order_confirmation  (Triggered on verified Razorpay payment)
 * 2. marshans_shipping_update      (Triggered when order actually shipped)
 * 3. marshans_out_for_delivery     (Triggered when courier/admin marks out for delivery)
 * 4. marshans_order_delivered      (Triggered when delivery is confirmed)
 * 5. marshans_customer_feedback    (Triggered ~24h after confirmed delivery)
 *
 * Architectural & Safety Guarantees:
 * - Multi-Store Isolation: Supports Store ID 1 (CHIPAKK) and Store ID 2 (THE MARSHANS)
 *   on shared Meta Cloud API credentials while preventing cross-store order/customer leaks
 *   and enforcing brand-specific URLs, currency units, and labels.
 * - Payment Gate: Order confirmation is sent ONLY for verified PAID payments.
 *   Pending and failed payments NEVER receive the order-placed confirmation.
 * - Meta Template Approval Gating: Gated by MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS.
 *   Live API calls are withheld unless status is 'APPROVED' and store WhatsApp toggle is active.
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
const whatsappConsentService = require('./whatsappConsentService');

// Supported Store IDs (Store 1 requires explicit independent CHIPAKK_WHATSAPP_* config and defaults to disabled)
const SUPPORTED_WHATSAPP_STORES = new Set([1, 2]);

// Verified Meta Graph API versions (empirically checked read-only: v21.0..v27.0 supported; v28.0 unsupported)
const DEFAULT_GRAPH_API_VERSION = 'v21.0';
const SUPPORTED_GRAPH_API_VERSIONS = new Set(['v21.0', 'v22.0', 'v23.0', 'v24.0', 'v25.0', 'v26.0', 'v27.0']);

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

// Durable cross-worker pre-send claim lease duration (seconds)
const CLAIM_LEASE_SECONDS = 30;

// Valid status transitions (failed may follow queued/sent/delivered/acceptance_uncertain/sending, never overwrite read)
const STATUS_RANK = {
  scheduled: 0,
  gated: 0,
  skipped: 0,
  rejected: 0,
  failed_definite: 0,
  sending: 1,
  acceptance_uncertain: 1,
  queued: 1,
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  failed: 4
};
const VALID_WEBHOOK_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);
// 'sending' is intentionally evaluated by acquireNotificationSendClaim() so expired worker leases
// are promoted to 'acceptance_uncertain' and active leases return IN_FLIGHT_DB_CLAIMED.
const NON_RESENDABLE_STATUSES = new Set([
  'acceptance_uncertain',
  'queued',
  'accepted',
  'sent',
  'delivered',
  'read',
  'failed'
]);
const CLAIMABLE_RETRY_STATUSES = new Set(['scheduled', 'gated', 'skipped', 'failed_definite', 'rejected']);

// Placeholder strings and order-number prefixes that must NEVER be treated as shipment AWBs
const TRACKING_PLACEHOLDER_VALUES = new Set([
  'null', 'undefined', 'none', 'na', 'n/a', 'pending', 'tbd', 'unknown', 'nil', 'shipped', 'delivered', 'tracking'
]);
const TRACKING_ORDER_ID_PATTERN = /^(?:CF-MRSH-|MRSH-\d{4}|CF-\d{4}|CHP-\d{4}|ORD-\d{4})/i;

// Later or terminal fulfillment stages for stale Store 2 shipping / out-for-delivery guards
// Unexported process-local set marking ONLY synthetic QA objects created inside dispatchInternalQaTestMessage.
// Never forgeable via JSON payloads or customer/admin HTTP requests.
const internalQaSyntheticOrders = new WeakSet();

// Trusted courier & Shiprocket tracking domains (subdomains supported)
const TRUSTED_TRACKING_DOMAINS = new Set([
  'shiprocket.co',
  'shiprocket.in',
  'delhivery.com',
  'bluedart.com',
  'dtdc.in',
  'dtdc.com',
  'xpressbees.com',
  'ekartlogistics.com',
  'shadowfax.in',
  'ecomexpress.in',
  'indiapost.gov.in',
  'fedex.com',
  'dhl.com',
  'trackon.in',
  'gati.com',
  'safexpress.com',
  'aramex.com',
  'shreemaruticourier.com',
  'tirupaticourier.net',
  'tpcindia.com',
  'professionalcourier.in',
  'shipway.com',
  'shipway.in',
  'clickpost.in',
  'pickrr.com',
  'shyplite.com',
  'aftership.com',
  '17track.net'
]);

const LATER_OR_TERMINAL_FULFILLMENT_FOR_CONFIRMATION = new Set([
  'SHIPPED',
  'IN_TRANSIT',
  'IN TRANSIT',
  'OUT_FOR_DELIVERY',
  'OUT FOR DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'CANCELED',
  'RETURNED',
  'REFUNDED',
  'RTO_DELIVERED',
  'RTO DELIVERED',
  'RTO INITIATED',
  'RTO_INITIATED'
]);
const LATER_OR_TERMINAL_FULFILLMENT_FOR_SHIPPING = new Set([
  'OUT_FOR_DELIVERY',
  'OUT FOR DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'CANCELED',
  'RETURNED',
  'REFUNDED',
  'RTO_DELIVERED',
  'RTO DELIVERED',
  'RTO INITIATED',
  'RTO_INITIATED'
]);
const LATER_OR_TERMINAL_FULFILLMENT_FOR_OFD = new Set([
  'DELIVERED',
  'CANCELLED',
  'CANCELED',
  'RETURNED',
  'REFUNDED',
  'RTO_DELIVERED',
  'RTO DELIVERED',
  'RTO INITIATED',
  'RTO_INITIATED'
]);

// Validated strict UTC ISO-8601 activation cutoff regex & optional per-event cutoff env overrides
const STRICT_UTC_ISO_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const ACTIVATION_CUTOFF_EVENT_ENV_VARS = {
  [EVENT_TYPES.ORDER_CONFIRMATION]: 'MARSHANS_WHATSAPP_ORDER_CONFIRMATION_CUTOFF_AT',
  [EVENT_TYPES.SHIPPING_UPDATE]: 'MARSHANS_WHATSAPP_SHIPPING_UPDATE_CUTOFF_AT',
  [EVENT_TYPES.OUT_FOR_DELIVERY]: 'MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_CUTOFF_AT',
  [EVENT_TYPES.ORDER_DELIVERED]: 'MARSHANS_WHATSAPP_ORDER_DELIVERED_CUTOFF_AT',
  [EVENT_TYPES.CUSTOMER_FEEDBACK]: 'MARSHANS_WHATSAPP_FEEDBACK_CUTOFF_AT'
};
const CHIPAKK_ACTIVATION_CUTOFF_EVENT_ENV_VARS = {
  [EVENT_TYPES.ORDER_CONFIRMATION]: 'CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_CUTOFF_AT',
  [EVENT_TYPES.SHIPPING_UPDATE]: 'CHIPAKK_WHATSAPP_SHIPPING_UPDATE_CUTOFF_AT',
  [EVENT_TYPES.OUT_FOR_DELIVERY]: 'CHIPAKK_WHATSAPP_OUT_FOR_DELIVERY_CUTOFF_AT',
  [EVENT_TYPES.ORDER_DELIVERED]: 'CHIPAKK_WHATSAPP_ORDER_DELIVERED_CUTOFF_AT',
  [EVENT_TYPES.CUSTOMER_FEEDBACK]: 'CHIPAKK_WHATSAPP_FEEDBACK_CUTOFF_AT'
};

/**
 * Validates and resolves the Meta Graph API version, safely falling back to v21.0.
 */
function resolveGraphApiVersion(rawVersion) {
  if (rawVersion === undefined || rawVersion === null || String(rawVersion).trim() === '') {
    return DEFAULT_GRAPH_API_VERSION;
  }
  let clean = String(rawVersion).trim().toLowerCase();
  if (/^\d+\.\d+$/.test(clean)) {
    clean = `v${clean}`;
  }
  if (SUPPORTED_GRAPH_API_VERSIONS.has(clean)) {
    return clean;
  }
  console.warn(`[WhatsApp Config] Unsupported Graph API version '${rawVersion}'. Falling back to ${DEFAULT_GRAPH_API_VERSION}.`);
  return DEFAULT_GRAPH_API_VERSION;
}

/**
 * Strictly parses a UTC ISO-8601 timestamp (e.g., 2026-12-26T05:30:00Z).
 * Rejects timezone-less timestamps, non-UTC offsets, and invalid calendar dates.
 */
function parseStrictUtcCutoffTimestamp(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return { configured: false, valid: false, raw: null, iso: null, epochMs: null, errorReason: 'ACTIVATION_CUTOFF_MISSING' };
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return { configured: false, valid: false, raw: null, iso: null, epochMs: null, errorReason: 'ACTIVATION_CUTOFF_MISSING' };
  }

  const m = STRICT_UTC_ISO_REGEX.exec(trimmed);
  if (!m) {
    return { configured: true, valid: false, raw: trimmed, iso: null, epochMs: null, errorReason: 'ACTIVATION_CUTOFF_INVALID' };
  }

  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);
  const d = new Date(trimmed);
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() + 1 !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return { configured: true, valid: false, raw: trimmed, iso: null, epochMs: null, errorReason: 'ACTIVATION_CUTOFF_INVALID' };
  }

  return {
    configured: true,
    valid: true,
    raw: trimmed,
    iso: d.toISOString(),
    epochMs: d.getTime(),
    errorReason: null
  };
}

/**
 * Resolves the effective strict UTC activation cutoff for a Store 2 event.
 * Supports global MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT plus stricter optional per-event overrides.
 */
function resolveEffectiveEventCutoff(globalCutoff, eventType, storeId = 2) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const evMap = sId === 1 ? CHIPAKK_ACTIVATION_CUTOFF_EVENT_ENV_VARS : ACTIVATION_CUTOFF_EVENT_ENV_VARS;
  const evEnvVar = evMap[eventType];
  const evCutoff = evEnvVar
    ? parseStrictUtcCutoffTimestamp(process.env[evEnvVar])
    : { configured: false, valid: false, iso: null, epochMs: null, errorReason: 'ACTIVATION_CUTOFF_MISSING' };

  if ((globalCutoff.configured && !globalCutoff.valid) || (evCutoff.configured && !evCutoff.valid)) {
    return {
      configured: true,
      valid: false,
      iso: null,
      epochMs: null,
      errorReason: 'ACTIVATION_CUTOFF_INVALID'
    };
  }

  if (!globalCutoff.valid && !evCutoff.valid) {
    return {
      configured: false,
      valid: false,
      iso: null,
      epochMs: null,
      errorReason: 'ACTIVATION_CUTOFF_MISSING'
    };
  }

  const effectiveMs = Math.max(
    globalCutoff.valid ? globalCutoff.epochMs : -Infinity,
    evCutoff.valid ? evCutoff.epochMs : -Infinity
  );
  return {
    configured: true,
    valid: true,
    iso: new Date(effectiveMs).toISOString(),
    epochMs: effectiveMs,
    errorReason: null
  };
}

/**
 * Builds the unique lock key for an event
 */
function getLockKey(storeId, eventType, orderId, isCustomForge) {
  return `${storeId}:${eventType}:${orderId}:${isCustomForge ? 1 : 0}`;
}

/**
 * Resolves store metadata for Store ID 1 (CHIPAKK) or Store ID 2 (THE MARSHANS)
 */
function resolveStoreMeta(storeId = 2) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (sId === 1) {
    const storefrontUrl = (process.env.CHIPAKK_STOREFRONT_URL || 'https://chipakk.shop').replace(/\/$/, '');
    return {
      storeId: 1,
      storeName: 'CHIPAKK',
      storefrontUrl,
      orderUrl: `${storefrontUrl}/account.html`,
      buildReviewUrl: (orderNumber) => `${storefrontUrl}/account.html?review_order=${encodeURIComponent(orderNumber)}`
    };
  }
  const storefrontUrl = (process.env.MARSHANS_STOREFRONT_URL || 'https://themarshans.shop').replace(/\/$/, '');
  return {
    storeId: 2,
    storeName: 'THE MARSHANS',
    storefrontUrl,
    orderUrl: `${storefrontUrl}/account/orders`,
    buildReviewUrl: (orderNumber) => `${storefrontUrl}/review?order=${encodeURIComponent(orderNumber)}`
  };
}

function buildStoreEventActivation({ storeId, eventFlags, globalCutoff, baseSendingActive, baseActivationState }) {
  const eventActivation = {};
  const eventCutoffs = {};
  for (const ev of Object.values(EVENT_TYPES)) {
    const evEnabled = Boolean(eventFlags[ev]);
    const evCutoff = resolveEffectiveEventCutoff(globalCutoff, ev, storeId);
    eventCutoffs[ev] = evCutoff;
    const evSendingActive = baseSendingActive && evEnabled && evCutoff.valid;
    let evActivationState = baseActivationState;
    if (baseActivationState === 'ACTIVE') {
      if (!evEnabled) {
        evActivationState = 'EVENT_DISABLED';
      } else if (!evCutoff.valid) {
        evActivationState = evCutoff.errorReason || 'ACTIVATION_CUTOFF_MISSING';
      } else {
        evActivationState = 'ACTIVE';
      }
    }
    eventActivation[ev] = {
      enabled: evEnabled,
      sending_active: evSendingActive,
      activation_state: evActivationState,
      activation_cutoff_configured: evCutoff.configured,
      activation_cutoff_valid: evCutoff.valid,
      activation_cutoff_at: evCutoff.iso
    };
  }
  const anyEventSendingActive = Object.values(eventActivation).some((entry) => entry.sending_active);
  const isSendingActive = baseSendingActive && anyEventSendingActive;
  let activationState = baseActivationState;
  if (baseActivationState === 'ACTIVE' && !anyEventSendingActive) {
    const enabledStates = Object.values(eventActivation)
      .filter((entry) => entry.enabled)
      .map((entry) => entry.activation_state);
    if (enabledStates.includes('ACTIVATION_CUTOFF_INVALID')) {
      activationState = 'ACTIVATION_CUTOFF_INVALID';
    } else if (enabledStates.includes('ACTIVATION_CUTOFF_MISSING')) {
      activationState = 'ACTIVATION_CUTOFF_MISSING';
    } else {
      activationState = 'NO_EVENTS_ENABLED';
    }
  } else if (baseActivationState === 'ACTIVE') {
    activationState = 'ACTIVE';
  }
  return { eventActivation, eventCutoffs, isSendingActive, activationState };
}

/**
 * Resolves current WhatsApp configuration from environment variables with strict Store 1 / Store 2 isolation.
 * Store ID 1 (CHIPAKK) NEVER inherits credentials, toggles, approval state, cutoffs, or templates from Store ID 2 (THE MARSHANS).
 */
function getConfig(storeId = 2) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const storeMeta = resolveStoreMeta(sId);

  if (sId === 1) {
    const isEnabled = process.env.CHIPAKK_WHATSAPP_ENABLED === 'true' || process.env.CHIPAKK_WHATSAPP_ENABLED === true;
    const rawApproval = (process.env.CHIPAKK_WHATSAPP_TEMPLATE_APPROVAL_STATUS || 'PENDING').trim().toUpperCase();
    const isApproved = rawApproval === 'APPROVED';

    const phoneNumberId = (process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID || '').trim();
    const accessToken = (process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN || '').trim();
    const wabaId = (process.env.CHIPAKK_WHATSAPP_WABA_ID || process.env.CHIPAKK_WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
    const webhookVerifyToken = (process.env.CHIPAKK_WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
    const appSecret = (process.env.CHIPAKK_WHATSAPP_APP_SECRET || '').trim();
    const languageCode = (process.env.CHIPAKK_WHATSAPP_TEMPLATE_LANG || 'en').trim();
    const rawGraphEnv = process.env.CHIPAKK_WHATSAPP_GRAPH_API_VERSION || process.env.CHIPAKK_WHATSAPP_API_VERSION;
    const cleanRawGraph = rawGraphEnv ? String(rawGraphEnv).trim().toLowerCase().replace(/^(\d+\.\d+)$/, 'v$1') : '';
    const graphApiVersionValid = !cleanRawGraph || SUPPORTED_GRAPH_API_VERSIONS.has(cleanRawGraph);
    const graphApiVersion = resolveGraphApiVersion(rawGraphEnv);

    const isFeedbackEnabled =
      process.env.CHIPAKK_WHATSAPP_FEEDBACK_ENABLED === 'true' ||
      process.env.CHIPAKK_WHATSAPP_FEEDBACK_ENABLED === true;
    const eventFlags = {
      [EVENT_TYPES.ORDER_CONFIRMATION]:
        process.env.CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_ENABLED === 'true' ||
        process.env.CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_ENABLED === true,
      [EVENT_TYPES.SHIPPING_UPDATE]:
        process.env.CHIPAKK_WHATSAPP_SHIPPING_UPDATE_ENABLED === 'true' ||
        process.env.CHIPAKK_WHATSAPP_SHIPPING_UPDATE_ENABLED === true,
      [EVENT_TYPES.OUT_FOR_DELIVERY]:
        process.env.CHIPAKK_WHATSAPP_OUT_FOR_DELIVERY_ENABLED === 'true' ||
        process.env.CHIPAKK_WHATSAPP_OUT_FOR_DELIVERY_ENABLED === true,
      [EVENT_TYPES.ORDER_DELIVERED]:
        process.env.CHIPAKK_WHATSAPP_ORDER_DELIVERED_ENABLED === 'true' ||
        process.env.CHIPAKK_WHATSAPP_ORDER_DELIVERED_ENABLED === true,
      [EVENT_TYPES.CUSTOMER_FEEDBACK]: isFeedbackEnabled
    };

    const templates = {
      [EVENT_TYPES.ORDER_CONFIRMATION]: (process.env.CHIPAKK_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION || '').trim(),
      [EVENT_TYPES.SHIPPING_UPDATE]: (process.env.CHIPAKK_WHATSAPP_TEMPLATE_SHIPPING_UPDATE || '').trim(),
      [EVENT_TYPES.OUT_FOR_DELIVERY]: (process.env.CHIPAKK_WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY || '').trim(),
      [EVENT_TYPES.ORDER_DELIVERED]: (process.env.CHIPAKK_WHATSAPP_TEMPLATE_ORDER_DELIVERED || '').trim(),
      [EVENT_TYPES.CUSTOMER_FEEDBACK]: (process.env.CHIPAKK_WHATSAPP_TEMPLATE_CUSTOMER_FEEDBACK || '').trim()
    };

    const globalCutoff = parseStrictUtcCutoffTimestamp(process.env.CHIPAKK_WHATSAPP_ACTIVATION_CUTOFF_AT);
    const globalCutoffInvalid = globalCutoff.configured && !globalCutoff.valid;
    const hasCredentials = Boolean(phoneNumberId && accessToken);
    const baseSendingActive = isEnabled && isApproved && hasCredentials && graphApiVersionValid && !globalCutoffInvalid;

    let baseActivationState = 'ACTIVE';
    if (!isEnabled) baseActivationState = 'DISABLED';
    else if (!hasCredentials) baseActivationState = 'CREDENTIALS_MISSING';
    else if (!isApproved) baseActivationState = 'PENDING_APPROVAL';
    else if (!graphApiVersionValid) baseActivationState = 'UNSUPPORTED_GRAPH_API_VERSION';
    else if (globalCutoffInvalid) baseActivationState = 'ACTIVATION_CUTOFF_INVALID';

    const evState = buildStoreEventActivation({
      storeId: 1,
      eventFlags,
      globalCutoff,
      baseSendingActive,
      baseActivationState
    });

    const missingEnvVars = [];
    if (!phoneNumberId) missingEnvVars.push('CHIPAKK_WHATSAPP_PHONE_NUMBER_ID');
    if (!wabaId) missingEnvVars.push('CHIPAKK_WHATSAPP_WABA_ID');
    if (!accessToken) missingEnvVars.push('CHIPAKK_WHATSAPP_ACCESS_TOKEN');
    if (!appSecret) missingEnvVars.push('CHIPAKK_WHATSAPP_APP_SECRET');
    if (!webhookVerifyToken) missingEnvVars.push('CHIPAKK_WHATSAPP_WEBHOOK_VERIFY_TOKEN');
    if (!templates[EVENT_TYPES.ORDER_CONFIRMATION]) missingEnvVars.push('CHIPAKK_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION');
    if (!globalCutoff.valid) missingEnvVars.push('CHIPAKK_WHATSAPP_ACTIVATION_CUTOFF_AT');

    return {
      storeId: 1,
      storeName: storeMeta.storeName,
      isEnabled,
      isFeedbackEnabled,
      eventFlags,
      eventActivation: evState.eventActivation,
      eventCutoffs: evState.eventCutoffs,
      activationCutoffConfigured: globalCutoff.configured,
      activationCutoffValid: globalCutoff.valid,
      activationCutoffAt: globalCutoff.iso,
      baseSendingActive,
      baseActivationState,
      approvalStatus: rawApproval,
      isApproved,
      hasCredentials,
      isSendingActive: evState.isSendingActive,
      activationState: evState.activationState,
      missingEnvVars,
      phoneNumberId,
      accessToken,
      wabaId,
      webhookVerifyToken,
      appSecret,
      languageCode,
      graphApiVersion,
      graphApiVersionValid,
      storefrontUrl: storeMeta.storefrontUrl,
      orderUrl: storeMeta.orderUrl,
      buildReviewUrl: storeMeta.buildReviewUrl,
      templates
    };
  }

  const isEnabled = process.env.MARSHANS_WHATSAPP_ENABLED === 'true' || process.env.MARSHANS_WHATSAPP_ENABLED === true;
  const rawApproval = (process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS || 'PENDING').trim().toUpperCase();
  const isApproved = rawApproval === 'APPROVED';

  const phoneNumberId = (process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN || '').trim();
  const wabaId = (process.env.MARSHANS_WHATSAPP_WABA_ID || process.env.MARSHANS_WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
  const webhookVerifyToken = (process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
  const appSecret = (process.env.MARSHANS_WHATSAPP_APP_SECRET || '').trim();
  const languageCode = (process.env.MARSHANS_WHATSAPP_TEMPLATE_LANG || 'en').trim();
  const rawGraphEnv = process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION || process.env.MARSHANS_WHATSAPP_API_VERSION;
  const cleanRawGraph = rawGraphEnv ? String(rawGraphEnv).trim().toLowerCase().replace(/^(\d+\.\d+)$/, 'v$1') : '';
  const graphApiVersionValid = !cleanRawGraph || SUPPORTED_GRAPH_API_VERSIONS.has(cleanRawGraph);
  const graphApiVersion = resolveGraphApiVersion(rawGraphEnv);

  const isFeedbackEnabled =
    process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED === 'true' ||
    process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED === true;
  const eventFlags = {
    [EVENT_TYPES.ORDER_CONFIRMATION]:
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED === 'true' ||
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED === true,
    [EVENT_TYPES.SHIPPING_UPDATE]:
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED === 'true' ||
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED === true,
    [EVENT_TYPES.OUT_FOR_DELIVERY]:
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED === 'true' ||
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED === true,
    [EVENT_TYPES.ORDER_DELIVERED]:
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED === 'true' ||
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED === true,
    [EVENT_TYPES.CUSTOMER_FEEDBACK]: isFeedbackEnabled
  };
  const testModeEnabled =
    process.env.MARSHANS_WHATSAPP_TEST_MODE === 'true' ||
    process.env.MARSHANS_WHATSAPP_TEST_MODE === true;
  const testRecipientAllowlist = Array.from(new Set(
    String(process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST || '')
      .split(',')
      .map((raw) => whatsappConsentService.normalizeWhatsAppPhone(raw))
      .filter(Boolean)
  ));

  const templates = {
    [EVENT_TYPES.ORDER_CONFIRMATION]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION || process.env.MARSHANS_WHATSAPP_TEMPLATE_NAME || 'marshans_order_confirmation').trim(),
    [EVENT_TYPES.SHIPPING_UPDATE]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_SHIPPING_UPDATE || 'marshans_shipping_update').trim(),
    [EVENT_TYPES.OUT_FOR_DELIVERY]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY || 'marshans_out_for_delivery').trim(),
    [EVENT_TYPES.ORDER_DELIVERED]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_ORDER_DELIVERED || 'marshans_order_delivered').trim(),
    [EVENT_TYPES.CUSTOMER_FEEDBACK]: (process.env.MARSHANS_WHATSAPP_TEMPLATE_CUSTOMER_FEEDBACK || 'marshans_customer_feedback').trim()
  };

  const globalCutoff = parseStrictUtcCutoffTimestamp(process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT);
  const globalCutoffInvalid = globalCutoff.configured && !globalCutoff.valid;
  const hasCredentials = Boolean(phoneNumberId && accessToken);
  const baseSendingActive = isEnabled && isApproved && hasCredentials && graphApiVersionValid && !globalCutoffInvalid;

  let baseActivationState = 'ACTIVE';
  if (!isEnabled) {
    baseActivationState = 'DISABLED';
  } else if (!hasCredentials) {
    baseActivationState = 'CREDENTIALS_MISSING';
  } else if (!isApproved) {
    baseActivationState = 'PENDING_APPROVAL';
  } else if (!graphApiVersionValid) {
    baseActivationState = 'UNSUPPORTED_GRAPH_API_VERSION';
  } else if (globalCutoffInvalid) {
    baseActivationState = 'ACTIVATION_CUTOFF_INVALID';
  }

  const eventActivation = {};
  const eventCutoffs = {};
  for (const ev of Object.values(EVENT_TYPES)) {
    const evEnabled = Boolean(eventFlags[ev]);
    const evCutoff = resolveEffectiveEventCutoff(globalCutoff, ev);
    eventCutoffs[ev] = evCutoff;
    const evSendingActive = baseSendingActive && evEnabled && evCutoff.valid;
    let evActivationState = baseActivationState;
    if (baseActivationState === 'ACTIVE') {
      if (!evEnabled) {
        evActivationState = 'EVENT_DISABLED';
      } else if (!evCutoff.valid) {
        evActivationState = evCutoff.errorReason || 'ACTIVATION_CUTOFF_MISSING';
      } else {
        evActivationState = 'ACTIVE';
      }
    }
    eventActivation[ev] = {
      enabled: evEnabled,
      sending_active: evSendingActive,
      activation_state: evActivationState,
      activation_cutoff_configured: evCutoff.configured,
      activation_cutoff_valid: evCutoff.valid,
      activation_cutoff_at: evCutoff.iso
    };
  }

  const anyEventSendingActive = Object.values(eventActivation).some((entry) => entry.sending_active);
  const isSendingActive = baseSendingActive && anyEventSendingActive;
  let activationState = baseActivationState;
  if (baseActivationState === 'ACTIVE' && !anyEventSendingActive) {
    const enabledStates = Object.values(eventActivation)
      .filter((entry) => entry.enabled)
      .map((entry) => entry.activation_state);
    if (enabledStates.includes('ACTIVATION_CUTOFF_INVALID')) {
      activationState = 'ACTIVATION_CUTOFF_INVALID';
    } else if (enabledStates.includes('ACTIVATION_CUTOFF_MISSING')) {
      activationState = 'ACTIVATION_CUTOFF_MISSING';
    } else {
      activationState = 'NO_EVENTS_ENABLED';
    }
  } else if (baseActivationState === 'ACTIVE') {
    activationState = 'ACTIVE';
  }

  return {
    storeId: 2,
    storeName: storeMeta.storeName,
    isEnabled,
    isFeedbackEnabled,
    eventFlags,
    eventActivation,
    eventCutoffs,
    activationCutoffConfigured: globalCutoff.configured,
    activationCutoffValid: globalCutoff.valid,
    activationCutoffAt: globalCutoff.iso,
    baseSendingActive,
    baseActivationState,
    testModeEnabled,
    testRecipientAllowlist,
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
    graphApiVersion,
    graphApiVersionValid,
    storefrontUrl: storeMeta.storefrontUrl,
    orderUrl: storeMeta.orderUrl,
    buildReviewUrl: storeMeta.buildReviewUrl,
    templates
  };
}

/**
 * Checks if live outbound sending is active for Store 1 (CHIPAKK) or Store 2 (THE MARSHANS).
 * Optional eventType queries a specific Store 2 event activation switch alongside master gates.
 */
function isSendingActive(storeId, eventType = null) {
  const sId = parseInt(storeId, 10);
  if (!SUPPORTED_WHATSAPP_STORES.has(sId)) return false;
  const cfg = getConfig(sId);
  if (eventType) {
    return Boolean(cfg.eventActivation?.[eventType]?.sending_active);
  }
  return Boolean(cfg.isSendingActive);
}

let metaApiTransportOverride = null;
function setMetaApiTransportForTest(fn) {
  metaApiTransportOverride = typeof fn === 'function' ? fn : null;
}

/**
 * Safely parses shipping_address whether already an object, JSON string, or double-stringified JSON.
 */
function parseShippingAddress(rawAddr) {
  let addr = rawAddr;
  for (let i = 0; i < 2; i++) {
    if (typeof addr === 'string' && addr.trim()) {
      try {
        addr = JSON.parse(addr);
      } catch (_) {
        break;
      }
    }
  }
  return addr && typeof addr === 'object' ? addr : null;
}

/**
 * Sanitizes Meta template body parameter strings so Meta Cloud API never rejects
 * empty strings, newlines, tabs, or >4 consecutive spaces (#131008 / #132018).
 */
function sanitizeTemplateParam(value, fallback = 'NA', maxLen = 240) {
  const raw = value === undefined || value === null ? '' : String(value);
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

const MARSHANS_SHARED_TEMPLATE_NAMES = new Set([
  'marshans_order_confirmation',
  'marshans_shipping_update',
  'marshans_out_for_delivery',
  'marshans_order_delivered',
  'marshans_customer_feedback'
]);

/**
 * Builds a concise human-readable product summary from order items.
 */
function resolveOrderProductSummary(order, isCustomForge = false, storeId = null) {
  const sId = parseInt(storeId !== null ? storeId : (order?.store_id ?? 2), 10) === 1 ? 1 : 2;
  const fallbackBrandOrder = sId === 1 ? 'CHIPAKK Order' : 'THE MARSHANS Order';
  const fallbackItem = isCustomForge ? 'Lady Justice Statue' : (sId === 1 ? 'CHIPAKK Sticker' : fallbackBrandOrder);
  if (!order) return fallbackItem;
  if (typeof order.product_summary === 'string' && order.product_summary.trim()) {
    return sanitizeTemplateParam(order.product_summary, fallbackBrandOrder, 180);
  }
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length > 0) {
    const first = items[0] || {};
    const baseName = String(first.product_name_snapshot || first.product_name || first.name || (isCustomForge ? 'Lady Justice Statue' : (sId === 1 ? 'CHIPAKK Item' : 'Artifact'))).trim();
    const edition = String(first.size_label_snapshot || first.size_label || first.finishing || first.edition || '').trim();
    const qty = parseInt(first.quantity, 10) || 1;
    const label = edition ? `${baseName} (${edition})` : baseName;
    const withQty = qty > 1 ? `${label} x${qty}` : label;
    if (items.length === 1) {
      return sanitizeTemplateParam(withQty, fallbackItem, 180);
    }
    return sanitizeTemplateParam(`${withQty} + ${items.length - 1} more item${items.length > 2 ? 's' : ''}`, fallbackItem, 180);
  }
  if (order.product_name && String(order.product_name).trim()) {
    return sanitizeTemplateParam(order.product_name, fallbackBrandOrder, 180);
  }
  return fallbackItem;
}

/**
 * Normalizes customer phone number to WhatsApp international format (e.g. 919876543210)
 */
function resolveWhatsAppRecipientPhone(rawPhone) {
  if (!rawPhone) return null;
  const cleanedInput = typeof rawPhone === 'string'
    ? rawPhone.replace(/[().]/g, '').trim()
    : rawPhone;
  const check = normalizeIndianPhoneNumber(cleanedInput);
  if (!check.valid || !check.phone) return null;
  return `91${check.phone}`;
}

/**
 * Resolves customer name safely
 */
function resolveCustomerName(order) {
  if (!order) return 'Customer';
  const addr = parseShippingAddress(order.shipping_address);
  const name = order.customer_name || (addr && (addr.name || addr.full_name));
  if (name && typeof name === 'string' && name.trim()) {
    return name.trim();
  }
  return 'Customer';
}

/**
 * Formats rupee amount string from order data
 * Store 1 (CHIPAKK) stores total_price in whole rupees; Store 2 (THE MARSHANS) in paise.
 */
function formatOrderTotalRupees(order, isCustomForge = false, storeId = null) {
  if (!order) return '₹0';
  if (order.total_price_rupees !== undefined && order.total_price_rupees !== null) {
    return `₹${Number(order.total_price_rupees).toLocaleString('en-IN')}`;
  }
  if (order.total_price_paise !== undefined && order.total_price_paise !== null) {
    const rupees = Math.round((parseInt(order.total_price_paise, 10) || 0) / 100);
    return `₹${rupees.toLocaleString('en-IN')}`;
  }
  const sId = parseInt(storeId !== null ? storeId : (order.store_id ?? 2), 10);
  const rawTotal = parseInt(order.total_price, 10) || 0;
  const rupees = sId === 1 ? Math.round(rawTotal) : Math.round(rawTotal / 100);
  return `₹${rupees.toLocaleString('en-IN')}`;
}

/**
 * Formats payment method for customer notification, tagging CHIPAKK brand for Store 1.
 */
function formatPaymentMethod(paymentMethod, storeId = 2) {
  const method = String(paymentMethod || '').trim().toUpperCase();
  let label = 'Prepaid';
  if (method === 'COD' || method === 'CASH ON DELIVERY' || method === 'CASH_ON_DELIVERY') label = 'Cash on Delivery';
  else if (method === 'UPI') label = 'UPI (Prepaid)';
  else if (method === 'CARD') label = 'Debit/Credit Card (Prepaid)';
  else if (method === 'NETBANKING') label = 'Net Banking (Prepaid)';
  else if (method === 'RAZORPAY' || method === 'ONLINE') label = 'Online Payment (Prepaid)';
  return parseInt(storeId, 10) === 1 ? `CHIPAKK — ${label}` : label;
}

/**
 * Safe database helper to check if whatsapp_notification_logs table exists
 */
let tableChecked = false;
let tableExists = false;
let claimColsChecked = false;
let claimColsExist = false;
let qaClaimColsChecked = false;
let qaClaimColsExist = false;

function clearNotificationSchemaCache() {
  tableChecked = false;
  tableExists = false;
  claimColsChecked = false;
  claimColsExist = false;
  qaClaimColsChecked = false;
  qaClaimColsExist = false;
}

async function checkTableExists() {
  if (tableChecked) return tableExists;
  try {
    const [rows] = await pool.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' LIMIT 1"
    );
    tableExists = Array.isArray(rows) && rows.some((r) => String(r.TABLE_NAME || '').toLowerCase() === 'whatsapp_notification_logs');
    if (tableExists) tableChecked = true;
  } catch (_) {
    tableExists = false;
  }
  return tableExists;
}

async function checkClaimColumnsExist() {
  if (claimColsChecked && claimColsExist) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
    );
    const names = new Set((rows || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
    claimColsExist = names.has('claim_token') && names.has('correlation_id') && names.has('lease_expires_at');
    if (claimColsExist) claimColsChecked = true;
  } catch (_) {
    claimColsExist = false;
  }
  return claimColsExist;
}

async function checkQaClaimColumnsExist() {
  if (qaClaimColsChecked && qaClaimColsExist) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
    );
    const names = new Set((rows || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
    qaClaimColsExist = names.has('claim_token') && names.has('correlation_id') && names.has('lease_expires_at');
    if (qaClaimColsExist) qaClaimColsChecked = true;
  } catch (_) {
    qaClaimColsExist = false;
  }
  return qaClaimColsExist;
}

/**
 * Generates an outbound correlation ID sent as Meta Cloud API `biz_opaque_callback_data`
 * so delayed status webhooks can correlate and reconcile ambiguous acceptances.
 */
function buildCorrelationId(storeId, eventType, orderId, isCustomForge) {
  const rnd = crypto.randomBytes(6).toString('hex');
  return `mrsh:${storeId}:${eventType}:${orderId}:${isCustomForge ? 1 : 0}:${rnd}`.slice(0, 128);
}

/**
 * Atomically claims a notification slot BEFORE calling Meta Cloud API so concurrent
 * Node workers can never double-send the same order event or scheduled feedback row.
 * Expired 'sending' leases transition to 'acceptance_uncertain' and NEVER auto-resend.
 */
async function acquireNotificationSendClaim({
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
  payload
}) {
  const claimToken = crypto.randomBytes(16).toString('hex');
  const correlationId = buildCorrelationId(storeId, eventType, orderId, isCustomForge);
  const hasTable = await checkTableExists();
  if (!hasTable) {
    return {
      claimed: true,
      fallbackNoTable: true,
      hasClaimCols: false,
      claimToken,
      correlationId
    };
  }

  const hasClaimCols = await checkClaimColumnsExist();
  const payloadJson = payload ? JSON.stringify(payload) : null;
  const isCfFlag = isCustomForge ? 1 : 0;

  try {
    // 1. Atomic initial insert race: at most ONE worker can create the unique (store_id, event_type, order_id, is_custom_forge) row
    let insertRes;
    if (hasClaimCols) {
      [insertRes] = await pool.execute(
        `INSERT IGNORE INTO whatsapp_notification_logs (
          store_id, order_id, order_number, is_custom_forge, event_type,
          recipient_phone, customer_name, template_name, template_language,
          template_status, payload, meta_message_id, status, error_message,
          claim_token, correlation_id, lease_expires_at, attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', NULL, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), 1)`,
        [
          storeId, orderId, orderNumber, isCfFlag, eventType,
          recipientPhone, customerName, templateName, templateLanguage,
          templateStatus, payloadJson, claimToken, correlationId, CLAIM_LEASE_SECONDS
        ]
      );
    } else {
      [insertRes] = await pool.execute(
        `INSERT IGNORE INTO whatsapp_notification_logs (
          store_id, order_id, order_number, is_custom_forge, event_type,
          recipient_phone, customer_name, template_name, template_language,
          template_status, payload, meta_message_id, status, error_message, attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', NULL, 1)`,
        [
          storeId, orderId, orderNumber, isCfFlag, eventType,
          recipientPhone, customerName, templateName, templateLanguage,
          templateStatus, payloadJson
        ]
      );
    }

    if (Number(insertRes?.affectedRows || 0) === 1) {
      return { claimed: true, hasClaimCols, claimToken, correlationId };
    }

    // 2. Row already exists (e.g. 'scheduled' feedback, 'gated', 'skipped', or 'failed_definite').
    // Atomically transition ONLY claimable non-accepted states with meta_message_id IS NULL into 'sending'.
    let updRes;
    if (hasClaimCols) {
      [updRes] = await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET
           recipient_phone = ?,
           customer_name = ?,
           template_name = ?,
           template_language = ?,
           template_status = ?,
           payload = ?,
           status = 'sending',
           error_message = NULL,
           claim_token = ?,
           correlation_id = ?,
           lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND),
           attempts = attempts + 1,
           updated_at = NOW()
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           AND status IN ('scheduled', 'gated', 'skipped', 'failed_definite', 'rejected')
           AND COALESCE(error_message, '') NOT LIKE 'EVENT_DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_%'
           AND COALESCE(error_message, '') NOT LIKE 'WhatsApp notifications are inactive%'
           AND meta_message_id IS NULL`,
        [
          recipientPhone, customerName, templateName, templateLanguage, templateStatus, payloadJson,
          claimToken, correlationId, CLAIM_LEASE_SECONDS,
          storeId, eventType, orderId, isCfFlag
        ]
      );
    } else {
      [updRes] = await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET
           recipient_phone = ?,
           customer_name = ?,
           template_name = ?,
           template_language = ?,
           template_status = ?,
           payload = ?,
           status = 'sending',
           error_message = NULL,
           attempts = attempts + 1,
           updated_at = NOW()
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           AND status IN ('scheduled', 'gated', 'skipped', 'failed_definite', 'rejected')
           AND COALESCE(error_message, '') NOT LIKE 'EVENT_DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_%'
           AND COALESCE(error_message, '') NOT LIKE 'WhatsApp notifications are inactive%'
           AND meta_message_id IS NULL`,
        [
          recipientPhone, customerName, templateName, templateLanguage, templateStatus, payloadJson,
          storeId, eventType, orderId, isCfFlag
        ]
      );
    }

    if (Number(updRes?.affectedRows || 0) === 1) {
      return { claimed: true, hasClaimCols, claimToken, correlationId };
    }

    // 3. Could not claim — inspect authoritative row state cleanly
    const [existingRows] = await pool.execute(
      hasClaimCols
        ? `SELECT id, status, meta_message_id, correlation_id, lease_expires_at
           FROM whatsapp_notification_logs
           WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           LIMIT 1`
        : `SELECT id, status, meta_message_id, created_at
           FROM whatsapp_notification_logs
           WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           LIMIT 1`,
      [storeId, eventType, orderId, isCfFlag]
    );
    const existing = existingRows?.[0] || null;
    const existingStatus = String(existing?.status || '').trim().toLowerCase();

    if (existingStatus === 'sending') {
      const leaseExpired = hasClaimCols && existing?.lease_expires_at
        ? new Date(existing.lease_expires_at).getTime() <= Date.now()
        : false;
      if (leaseExpired) {
        // Worker crashed or lease elapsed without conclusive outcome -> mark acceptance_uncertain and NEVER auto-resend
        await pool.execute(
          `UPDATE whatsapp_notification_logs
           SET status = 'acceptance_uncertain',
               error_message = COALESCE(error_message, 'Previous worker claim lease expired before Meta acceptance confirmation; automatic resend blocked.'),
               lease_expires_at = NULL,
               updated_at = NOW()
           WHERE id = ? AND status = 'sending' AND lease_expires_at <= NOW()`,
          [existing.id]
        ).catch(() => {});
        return { claimed: false, reason: 'EXPIRED_CLAIM_AMBIGUOUS', existingStatus: 'acceptance_uncertain', existing };
      }
      return { claimed: false, reason: 'IN_FLIGHT_DB_CLAIMED', existingStatus: 'sending', existing };
    }

    if (existingStatus === 'acceptance_uncertain') {
      return { claimed: false, reason: 'ACCEPTANCE_UNCERTAIN_DO_NOT_RESEND', existingStatus, existing };
    }

    if (['queued', 'accepted', 'sent', 'delivered', 'read'].includes(existingStatus) || existing?.meta_message_id) {
      return { claimed: false, reason: 'ALREADY_SENT', existingStatus, existing };
    }

    return { claimed: false, reason: 'TERMINAL_NOTIFICATION_STATUS', existingStatus, existing };
  } catch (err) {
    console.warn('[WhatsApp Service] Claim acquisition failed, failing closed:', err.message);
    return { claimed: false, reason: 'CLAIM_DB_ERROR', existingStatus: 'error', error: err.message };
  }
}

/**
 * Transitions an owned 'sending' claim atomically to 'queued', 'acceptance_uncertain',
 * 'failed_definite', or 'skipped'. Never regresses webhook-advanced statuses.
 */
async function finalizeNotificationSendClaim({
  storeId,
  orderId,
  isCustomForge,
  eventType,
  claimToken,
  hasClaimCols,
  newStatus,
  metaMessageId = null,
  errorMessage = null
}) {
  const hasTable = await checkTableExists();
  if (!hasTable) return null;
  const isCfFlag = isCustomForge ? 1 : 0;

  try {
    if (hasClaimCols && claimToken) {
      if (newStatus === 'queued') {
        const [res] = await pool.execute(
          `UPDATE whatsapp_notification_logs
           SET
             meta_message_id = COALESCE(meta_message_id, ?),
             error_message = CASE WHEN status IN ('sending', 'acceptance_uncertain') THEN NULL ELSE error_message END,
             status = CASE WHEN status IN ('sending', 'acceptance_uncertain') THEN 'queued' ELSE status END,
             lease_expires_at = NULL,
             updated_at = NOW()
           WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ? AND claim_token = ?`,
          [metaMessageId, storeId, eventType, orderId, isCfFlag, claimToken]
        );
        return res.affectedRows;
      }

      const [res] = await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET
           claim_token = CASE WHEN ? = 'skipped' AND status = 'sending' THEN NULL ELSE claim_token END,
           error_message = CASE WHEN status = 'sending' THEN ? ELSE error_message END,
           status = CASE WHEN status = 'sending' THEN ? ELSE status END,
           lease_expires_at = NULL,
           updated_at = NOW()
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ? AND claim_token = ?`,
        [newStatus, errorMessage, newStatus, storeId, eventType, orderId, isCfFlag, claimToken]
      );
      return res.affectedRows;
    }

    const [res] = await pool.execute(
      `UPDATE whatsapp_notification_logs
       SET
         status = CASE WHEN status = 'sending' THEN ? ELSE status END,
         meta_message_id = COALESCE(meta_message_id, ?),
         error_message = CASE WHEN status = 'sending' THEN ? ELSE error_message END,
         updated_at = NOW()
       WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ? AND status IN ('sending', 'acceptance_uncertain')`,
      [newStatus, metaMessageId, errorMessage, storeId, eventType, orderId, isCfFlag]
    );
    return res.affectedRows;
  } catch (err) {
    console.warn('[WhatsApp Service] Failed finalizing notification claim:', err.message);
    return null;
  }
}

/**
 * Checks if an event has already been recorded/sent for this order
 */
async function hasEventBeenRecorded(storeId, eventType, orderId, isCustomForge) {
  const hasTable = await checkTableExists();
  if (!hasTable) return false;

  try {
    const [rows] = await pool.execute(
      `SELECT id, status, meta_message_id, error_message, created_at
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
        recipient_phone = CASE
          WHEN status IN ('sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed') THEN recipient_phone
          ELSE VALUES(recipient_phone)
        END,
        customer_name = COALESCE(customer_name, VALUES(customer_name)),
        template_name = CASE
          WHEN status IN ('sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed') THEN template_name
          ELSE VALUES(template_name)
        END,
        template_status = VALUES(template_status),
        payload = COALESCE(payload, VALUES(payload)),
        meta_message_id = COALESCE(meta_message_id, VALUES(meta_message_id)),
        status = CASE
          WHEN status IN ('sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed') THEN status
          ELSE VALUES(status)
        END,
        error_message = CASE
          WHEN status IN ('sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed') THEN error_message
          ELSE VALUES(error_message)
        END,
        attempts = CASE
          WHEN status IN ('sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed') THEN attempts
          ELSE attempts + 1
        END,
        scheduled_at = COALESCE(scheduled_at, VALUES(scheduled_at)),
        sent_at = COALESCE(sent_at, VALUES(sent_at)),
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
 * Builds Meta Cloud API template parameters according to template event type.
 *
 * Approved Meta WABA template schemas (5 / 5 / 6 / 4 / 2 params):
 * - marshans_order_confirmation (5 params): Name, Order ID, Product, Amount, Payment Status
 * - marshans_shipping_update     (5 params): Name, Order ID, Courier Partner, Tracking ID, Tracking URL
 * - marshans_out_for_delivery    (6 params): Name, Order ID, Courier Partner, Tracking ID, Expected Delivery, Tracking URL
 * - marshans_order_delivered     (4 params): Name, Order ID, Product, Delivered On
 * - marshans_customer_feedback   (2 params): Name, Feedback URL
 *
 * When Store 1 (CHIPAKK) reuses an approved `marshans_*` template under shared WABA ownership,
 * it reconciles Store 1 whole-INR totals, product summaries, and validated tracking data into the exact
 * 5/5/6/4/2 variable contract while keeping dedicated `chipakk_*` custom template schemas supported.
 */
function buildTemplateBodyParameters(eventType, order, isCustomForge = false, extraData = {}, storeId = null) {
  const sId = parseInt(storeId !== null ? storeId : (order?.store_id ?? 2), 10) === 1 ? 1 : 2;
  const customerName = sanitizeTemplateParam(resolveCustomerName(order), 'Customer', 100);
  const orderNumber = sanitizeTemplateParam(order?.order_number, 'ORDER', 64);
  const cfg = getConfig(sId);
  const orderUrl = cfg.orderUrl;
  const addr = parseShippingAddress(order?.shipping_address);
  const configuredTemplateName = String(extraData.template_name || cfg?.templates?.[eventType] || '').trim();
  const useMarshansTemplateSchema = (
    sId === 2 ||
    MARSHANS_SHARED_TEMPLATE_NAMES.has(configuredTemplateName) ||
    extraData?.use_marshans_template_schema === true
  );

  // Store 1 custom `chipakk_*` template schema (when not reusing approved `marshans_*` templates)
  if (sId === 1 && !useMarshansTemplateSchema) {
    switch (eventType) {
      case EVENT_TYPES.ORDER_CONFIRMATION: {
        const orderTotal = formatOrderTotalRupees(order, isCustomForge, sId);
        const paymentMethod = formatPaymentMethod(order.payment_method, sId);
        const isCod = String(order.payment_method || '').trim().toUpperCase() === 'COD' && String(order.payment_status || '').toLowerCase() !== 'paid';
        const paymentStatus = isCod ? 'Cash on Delivery' : 'Paid (CHIPAKK)';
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
        const courier = sanitizeTemplateParam(
          extraData.courier || order.courier_name || order.courier || 'Shiprocket Partner Courier',
          'Shiprocket Partner Courier',
          100
        );
        const tracking = resolveStore2ValidatedTracking({ order, extraData });
        if (!tracking.valid) {
          throw new Error(`TRACKING_NOT_AVAILABLE: ${tracking.message}`);
        }
        return [
          { type: 'text', text: customerName },
          { type: 'text', text: orderNumber },
          { type: 'text', text: courier },
          { type: 'text', text: sanitizeTemplateParam(tracking.trackingNo, tracking.trackingNo, 80) },
          { type: 'text', text: sanitizeTemplateParam(tracking.trackingUrl, tracking.trackingUrl, 240) }
        ];
      }
      case EVENT_TYPES.OUT_FOR_DELIVERY: {
        const courier = sanitizeTemplateParam(
          extraData.courier || order.courier_name || order.courier || 'Shiprocket Partner Courier',
          'Shiprocket Partner Courier',
          100
        );
        const tracking = resolveStore2ValidatedTracking({ order, extraData });
        if (!tracking.valid) {
          throw new Error(`TRACKING_NOT_AVAILABLE: ${tracking.message}`);
        }
        const deliveryCity = addr ? (addr.city || addr.state || 'your address') : 'your address';
        return [
          { type: 'text', text: customerName },
          { type: 'text', text: orderNumber },
          { type: 'text', text: `${courier} (${deliveryCity})` },
          { type: 'text', text: sanitizeTemplateParam(tracking.trackingUrl, tracking.trackingUrl, 240) }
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
        const reviewUrl = cfg.buildReviewUrl(orderNumber);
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

  // Reconciled approved Meta WABA schema (5 / 5 / 6 / 4 / 2 params)
  const courier = sanitizeTemplateParam(
    extraData.courier || order?.courier_name || order?.courier || 'Shiprocket Partner Courier',
    'Shiprocket Partner Courier',
    100
  );

  switch (eventType) {
    case EVENT_TYPES.ORDER_CONFIRMATION: {
      const productSummary = resolveOrderProductSummary(order, isCustomForge, sId);
      const orderTotal = sanitizeTemplateParam(formatOrderTotalRupees(order, isCustomForge, sId), '₹0', 60);
      const isCod = String(order?.payment_method || '').trim().toUpperCase() === 'COD' && String(order?.payment_status || '').toLowerCase() !== 'paid';
      const paymentStatus = isCod ? 'Cash on Delivery' : 'Paid';
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: productSummary },
        { type: 'text', text: orderTotal },
        { type: 'text', text: paymentStatus }
      ];
    }

    case EVENT_TYPES.SHIPPING_UPDATE: {
      let trackingNo;
      let trackingUrl;
      if (internalQaSyntheticOrders.has(order)) {
        trackingNo = sanitizeTemplateParam(extraData.tracking_no || order?.awb_code, 'QA-AWB-0001001', 80);
        trackingUrl = sanitizeTemplateParam(extraData.tracking_url, `${cfg.storefrontUrl}/track`, 240);
      } else {
        const tracking = resolveStore2ValidatedTracking({ order, extraData });
        if (!tracking.valid) {
          throw new Error(`TRACKING_NOT_AVAILABLE: ${tracking.message}`);
        }
        trackingNo = sanitizeTemplateParam(tracking.trackingNo, tracking.trackingNo, 80);
        trackingUrl = sanitizeTemplateParam(tracking.trackingUrl, tracking.trackingUrl, 240);
      }
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: courier },
        { type: 'text', text: trackingNo },
        { type: 'text', text: trackingUrl }
      ];
    }

    case EVENT_TYPES.OUT_FOR_DELIVERY: {
      let trackingNo;
      let trackingUrl;
      if (internalQaSyntheticOrders.has(order)) {
        trackingNo = sanitizeTemplateParam(extraData.tracking_no || order?.awb_code, 'QA-AWB-0001001', 80);
        trackingUrl = sanitizeTemplateParam(extraData.tracking_url, `${cfg.storefrontUrl}/track`, 240);
      } else {
        const tracking = resolveStore2ValidatedTracking({ order, extraData });
        if (!tracking.valid) {
          throw new Error(`TRACKING_NOT_AVAILABLE: ${tracking.message}`);
        }
        trackingNo = sanitizeTemplateParam(tracking.trackingNo, tracking.trackingNo, 80);
        trackingUrl = sanitizeTemplateParam(tracking.trackingUrl, tracking.trackingUrl, 240);
      }
      const expectedDelivery = sanitizeTemplateParam(
        extraData.expected_delivery ||
          order?.pickup_scheduled_date ||
          order?.etd ||
          new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
        'Today',
        80
      );
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: courier },
        { type: 'text', text: trackingNo },
        { type: 'text', text: expectedDelivery },
        { type: 'text', text: trackingUrl }
      ];
    }

    case EVENT_TYPES.ORDER_DELIVERED: {
      const productSummary = resolveOrderProductSummary(order, isCustomForge, sId);
      const deliveryDate = sanitizeTemplateParam(
        extraData.delivery_date || new Date().toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric'
        }),
        'Today',
        80
      );
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: productSummary },
        { type: 'text', text: deliveryDate }
      ];
    }

    case EVENT_TYPES.CUSTOMER_FEEDBACK: {
      const reviewUrl = sanitizeTemplateParam(cfg.buildReviewUrl(orderNumber), `${cfg.storefrontUrl}/review`, 240);
      return [
        { type: 'text', text: customerName },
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
function buildMetaMessagePayload({
  recipientPhone,
  templateName,
  languageCode,
  parameters = [],
  bizOpaqueCallbackData = null
}) {
  const payload = {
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
  if (typeof bizOpaqueCallbackData === 'string' && bizOpaqueCallbackData.trim()) {
    payload.biz_opaque_callback_data = bizOpaqueCallbackData.trim().slice(0, 512);
  }
  return payload;
}

/**
 * Validates that a Store 2 tracking identifier is a genuine shipment AWB/tracking code
 * and never a placeholder or substituted order/shipment ID.
 */
function isValidStore2TrackingIdentifier(rawCandidate, order = {}) {
  if (rawCandidate === undefined || rawCandidate === null) {
    return { valid: false, reason: 'MISSING_AWB', message: 'Shipment tracking identifier (AWB) is missing.' };
  }
  const clean = String(rawCandidate).trim();
  if (!clean) {
    return { valid: false, reason: 'EMPTY_AWB', message: 'Shipment tracking identifier (AWB) is empty.' };
  }
  if (clean.length < 4 || clean.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/.test(clean)) {
    return { valid: false, reason: 'INVALID_AWB_FORMAT', message: 'Shipment tracking identifier (AWB) format is invalid.' };
  }
  if (TRACKING_PLACEHOLDER_VALUES.has(clean.toLowerCase()) || !/\d/.test(clean) || /^0+$/.test(clean)) {
    return { valid: false, reason: 'INVALID_AWB_PLACEHOLDER', message: 'Shipment tracking identifier (AWB) cannot be a placeholder value.' };
  }

  const cleanOrderNumber = String(order?.order_number || '').trim();
  const cleanOrderId = order?.id !== undefined && order?.id !== null ? String(order.id).trim() : '';
  const cleanSrOrderId = order?.shiprocket_order_id !== undefined && order?.shiprocket_order_id !== null ? String(order.shiprocket_order_id).trim() : '';
  const cleanSrShipmentId = order?.shiprocket_shipment_id !== undefined && order?.shiprocket_shipment_id !== null ? String(order.shiprocket_shipment_id).trim() : '';

  const normalizedAwbAlnum = clean.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (cleanOrderNumber) {
    const normalizedOrderAlnum = cleanOrderNumber.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    if (
      clean.toLowerCase() === cleanOrderNumber.toLowerCase() ||
      (normalizedOrderAlnum && normalizedAwbAlnum === normalizedOrderAlnum)
    ) {
      return { valid: false, reason: 'ORDER_ID_SUBSTITUTED_AS_AWB', message: 'Order number cannot be substituted for a shipment AWB.' };
    }
  }
  if (TRACKING_ORDER_ID_PATTERN.test(clean)) {
    return { valid: false, reason: 'ORDER_ID_SUBSTITUTED_AS_AWB', message: 'Order ID pattern cannot be used as a shipment AWB.' };
  }
  if (cleanOrderId && (clean === cleanOrderId || clean.replace(/^0+/, '') === cleanOrderId)) {
    return { valid: false, reason: 'ORDER_ID_SUBSTITUTED_AS_AWB', message: 'Internal order ID cannot be substituted for a shipment AWB.' };
  }
  if (cleanSrOrderId && clean === cleanSrOrderId) {
    return { valid: false, reason: 'SHIPROCKET_ORDER_ID_SUBSTITUTED_AS_AWB', message: 'Shiprocket order ID cannot be substituted for a shipment AWB.' };
  }
  if (cleanSrShipmentId && clean === cleanSrShipmentId) {
    return { valid: false, reason: 'SHIPROCKET_SHIPMENT_ID_SUBSTITUTED_AS_AWB', message: 'Shiprocket shipment ID cannot be substituted for a shipment AWB.' };
  }

  return { valid: true, trackingNo: clean };
}

/**
 * Validates that a Store 2 tracking URL is an HTTPS external tracking link
 * (never an account-orders/storefront URL, relative path, or order-ID URL).
 */
function validateStore2TrackingUrl(rawUrl, { cleanOrderNumber = '', cleanAwb = '' } = {}) {
  if (rawUrl === undefined || rawUrl === null || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'MISSING_TRACKING_URL', message: 'Valid shipment tracking URL is missing.' };
  }
  const cleanUrl = rawUrl.trim();
  if (!cleanUrl || cleanUrl.length > 240 || /\s/.test(cleanUrl)) {
    return { valid: false, reason: 'INVALID_TRACKING_URL', message: 'Shipment tracking URL is empty or malformed.' };
  }

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch (_) {
    return { valid: false, reason: 'INVALID_TRACKING_URL', message: 'Shipment tracking URL is not a valid absolute URL.' };
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { valid: false, reason: 'INSECURE_OR_INVALID_TRACKING_URL', message: 'Shipment tracking URL must use HTTPS without credentials.' };
  }

  const host = String(parsed.hostname || '').trim().toLowerCase();
  if (!host || !host.includes('.') || host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return { valid: false, reason: 'INVALID_TRACKING_HOST', message: 'Shipment tracking URL host is invalid.' };
  }

  const blockedHosts = new Set(['themarshans.shop', 'chipakk.shop', 'api.chipakk.shop']);
  for (const sid of [1, 2]) {
    try {
      const sfUrl = new URL(resolveStoreMeta(sid).storefrontUrl);
      if (sfUrl.hostname) blockedHosts.add(sfUrl.hostname.toLowerCase().replace(/^www\./, ''));
    } catch (_) {}
  }
  for (const blocked of blockedHosts) {
    if (host === blocked || host.endsWith(`.${blocked}`)) {
      return { valid: false, reason: 'STOREFRONT_URL_NOT_ALLOWED_AS_TRACKING', message: 'Storefront/account URL cannot be used as a shipment tracking link.' };
    }
  }

  let isTrustedCourierDomain = false;
  for (const domain of TRUSTED_TRACKING_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      isTrustedCourierDomain = true;
      break;
    }
  }
  if (!isTrustedCourierDomain) {
    return { valid: false, reason: 'UNTRUSTED_TRACKING_DOMAIN', message: 'Shipment tracking URL must belong to a trusted courier or Shiprocket domain.' };
  }

  const pathname = parsed.pathname || '/';
  const pathLower = pathname.toLowerCase();
  if (/^\/(?:account|orders?|order-confirmation|checkout|cart|login)(?:\/|$)/i.test(pathLower)) {
    return { valid: false, reason: 'ACCOUNT_OR_ORDER_PATH_NOT_ALLOWED', message: 'Account or storefront path cannot be used as a shipment tracking link.' };
  }
  if (pathLower === '/' && !parsed.search) {
    return { valid: false, reason: 'INVALID_TRACKING_URL_PATH', message: 'Tracking URL must include a shipment tracking path or query.' };
  }

  let decodedLocation = `${pathname}${parsed.search}`;
  try {
    decodedLocation = decodeURIComponent(decodedLocation);
  } catch (_) {}

  if (host === 'shiprocket.co' || host.endsWith('.shiprocket.co') || host === 'shiprocket.in' || host.endsWith('.shiprocket.in')) {
    const srMatch = pathname.match(/^\/tracking\/([^/?#]+)\/?$/i);
    if (!srMatch || srMatch[1].trim().length < 4 || TRACKING_PLACEHOLDER_VALUES.has(srMatch[1].trim().toLowerCase())) {
      return { valid: false, reason: 'INVALID_SHIPROCKET_TRACKING_URL', message: 'Shiprocket tracking URL must include a valid AWB segment.' };
    }
    let srSegment = srMatch[1].trim();
    try {
      srSegment = decodeURIComponent(srSegment).trim();
    } catch (_) {}
    if (cleanAwb && srSegment.toLowerCase() !== cleanAwb.toLowerCase()) {
      return { valid: false, reason: 'TRACKING_URL_AWB_MISMATCH', message: 'Shiprocket tracking URL does not match the actual shipment AWB.' };
    }
  } else if (cleanAwb && !decodedLocation.toLowerCase().includes(cleanAwb.toLowerCase())) {
    return { valid: false, reason: 'TRACKING_URL_AWB_MISMATCH', message: 'Tracking URL does not match the actual shipment AWB.' };
  }

  if (cleanOrderNumber && decodedLocation.toLowerCase().includes(cleanOrderNumber.toLowerCase())) {
    return { valid: false, reason: 'ORDER_ID_IN_TRACKING_URL', message: 'Tracking URL cannot embed an order ID instead of a shipment tracking code.' };
  }
  if (/(?:^|[^a-z0-9])(CF-MRSH-|MRSH-\d{4}|CHP-\d{4})/i.test(decodedLocation)) {
    return { valid: false, reason: 'ORDER_ID_IN_TRACKING_URL', message: 'Tracking URL cannot reference an order number.' };
  }

  return { valid: true, trackingUrl: cleanUrl };
}

/**
 * Resolves and strictly validates Store 2 tracking identifier + URL from trusted shipment data.
 * Never falls back to order_number or account-orders links.
 */
function resolveStore2ValidatedTracking({ order = null, extraData = {} } = {}) {
  const safeOrder = order && typeof order === 'object' ? order : {};
  const safeExtra = extraData && typeof extraData === 'object' ? extraData : {};
  const cleanOrderNumber = String(safeOrder.order_number || '').trim();

  let rawCandidate;
  const extraAwbCandidates = [safeExtra.tracking_no, safeExtra.awb_code, safeExtra.awb];
  for (const val of extraAwbCandidates) {
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      rawCandidate = val;
      break;
    }
  }
  if (rawCandidate === undefined) {
    const orderAwbCandidates = [safeOrder.awb_code, safeOrder.tracking_no];
    for (const val of orderAwbCandidates) {
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        rawCandidate = val;
        break;
      }
    }
  }

  const awbCheck = isValidStore2TrackingIdentifier(rawCandidate, safeOrder);
  if (!awbCheck.valid) {
    return awbCheck;
  }

  const hasExplicitExtraTrackingUrl = Object.prototype.hasOwnProperty.call(safeExtra, 'tracking_url') && safeExtra.tracking_url !== undefined;
  const hasExplicitExtraTrackUrl = Object.prototype.hasOwnProperty.call(safeExtra, 'track_url') && safeExtra.track_url !== undefined;
  const hasExplicitOrderTrackingUrl = Object.prototype.hasOwnProperty.call(safeOrder, 'tracking_url') && safeOrder.tracking_url !== undefined;
  const hasExplicitOrderTrackUrl = Object.prototype.hasOwnProperty.call(safeOrder, 'track_url') && safeOrder.track_url !== undefined;

  let candidateUrl = null;
  if (hasExplicitExtraTrackingUrl) {
    candidateUrl = safeExtra.tracking_url;
  } else if (hasExplicitExtraTrackUrl) {
    candidateUrl = safeExtra.track_url;
  } else if (hasExplicitOrderTrackingUrl) {
    candidateUrl = safeOrder.tracking_url;
  } else if (hasExplicitOrderTrackUrl) {
    candidateUrl = safeOrder.track_url;
  } else {
    candidateUrl = `https://shiprocket.co/tracking/${encodeURIComponent(awbCheck.trackingNo)}`;
  }

  const urlCheck = validateStore2TrackingUrl(candidateUrl, {
    cleanOrderNumber,
    cleanAwb: awbCheck.trackingNo
  });
  if (!urlCheck.valid) {
    return urlCheck;
  }

  return {
    valid: true,
    trackingNo: awbCheck.trackingNo,
    trackingUrl: urlCheck.trackingUrl
  };
}

/**
 * Prevents stale Store 2 shipping / out-for-delivery WhatsApp notifications when an order
 * has already progressed to a later fulfillment stage (or terminal state).
 */
async function checkStore2FulfillmentStageFreshness({
  eventType,
  order,
  orderId,
  storeId = 2,
  isCustomForge = false
}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (
    eventType !== EVENT_TYPES.ORDER_CONFIRMATION &&
    eventType !== EVENT_TYPES.SHIPPING_UPDATE &&
    eventType !== EVENT_TYPES.OUT_FOR_DELIVERY
  ) {
    return { fresh: true };
  }

  let disallowedSet;
  if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
    disallowedSet = LATER_OR_TERMINAL_FULFILLMENT_FOR_CONFIRMATION;
  } else if (eventType === EVENT_TYPES.SHIPPING_UPDATE) {
    disallowedSet = LATER_OR_TERMINAL_FULFILLMENT_FOR_SHIPPING;
  } else {
    disallowedSet = LATER_OR_TERMINAL_FULFILLMENT_FOR_OFD;
  }

  const inspectStageFields = (row) => {
    if (!row || typeof row !== 'object') return null;
    const primaryStage = isCustomForge
      ? (row.production_status ?? row.fulfillment_status)
      : (row.fulfillment_status ?? row.production_status);
    for (const raw of [primaryStage, row.shiprocket_status]) {
      if (raw === undefined || raw === null) continue;
      const norm = String(raw).trim().toUpperCase();
      if (norm && disallowedSet.has(norm)) {
        return {
          fresh: false,
          reason: 'FULFILLMENT_STAGE_STALE',
          stage: norm,
          message: `Order has already progressed to stage '${norm}'; ${eventType} notification suppressed.`
        };
      }
    }
    return null;
  };

  const memStale = inspectStageFields(order);
  if (memStale) return memStale;

  const numId = parseInt(orderId || order?.id, 10);
  let resolvedCreatedAt = order?.created_at || null;
  let resolvedCreatedAtEpochSec = null;
  if (!isNaN(numId) && numId > 0) {
    const table = isCustomForge ? 'custom_forge_orders' : 'orders';
    const statusCol = isCustomForge ? 'production_status' : 'fulfillment_status';
    let dbRow = null;
    try {
      const [rows] = await pool.execute(
        `SELECT ${statusCol}, shiprocket_status, created_at, UNIX_TIMESTAMP(created_at) AS created_at_epoch_sec FROM ${table} WHERE id = ? AND store_id = ${sId} LIMIT 1`,
        [numId]
      );
      if (Array.isArray(rows) && rows[0]) dbRow = rows[0];
    } catch (_) {
      const [rows] = await pool.execute(
        `SELECT ${statusCol}, created_at, UNIX_TIMESTAMP(created_at) AS created_at_epoch_sec FROM ${table} WHERE id = ? AND store_id = ${sId} LIMIT 1`,
        [numId]
      ).catch(() => [[]]);
      if (Array.isArray(rows) && rows[0]) dbRow = rows[0];
    }
    if (dbRow) {
      if (dbRow.created_at_epoch_sec !== undefined && dbRow.created_at_epoch_sec !== null && Number.isFinite(Number(dbRow.created_at_epoch_sec)) && Number(dbRow.created_at_epoch_sec) > 0) {
        resolvedCreatedAtEpochSec = Number(dbRow.created_at_epoch_sec);
      }
      if (!resolvedCreatedAt && dbRow.created_at) resolvedCreatedAt = dbRow.created_at;
      const dbStale = inspectStageFields(dbRow);
      if (dbStale) return dbStale;
    }

    if (eventType === EVENT_TYPES.ORDER_CONFIRMATION && (resolvedCreatedAtEpochSec !== null || resolvedCreatedAt)) {
      const createdAtMs = resolvedCreatedAtEpochSec !== null
        ? resolvedCreatedAtEpochSec * 1000
        : new Date(resolvedCreatedAt).getTime();
      const maxAgeHoursEnv = sId === 1
        ? process.env.CHIPAKK_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS
        : process.env.MARSHANS_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS;
      const maxAgeHours = Math.max(1, parseInt(maxAgeHoursEnv || '24', 10) || 24);
      if (!isNaN(createdAtMs) && (Date.now() - createdAtMs) > maxAgeHours * 3600 * 1000) {
        return {
          fresh: false,
          reason: 'HISTORICAL_ORDER_TOO_OLD',
          stage: 'HISTORICAL_AGE_EXCEEDED',
          message: `Order created over ${maxAgeHours}h ago; unlogged historical order confirmation will not replay automatically.`
        };
      }
    }

    let laterEvents;
    if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
      laterEvents = [EVENT_TYPES.SHIPPING_UPDATE, EVENT_TYPES.OUT_FOR_DELIVERY, EVENT_TYPES.ORDER_DELIVERED];
    } else if (eventType === EVENT_TYPES.SHIPPING_UPDATE) {
      laterEvents = [EVENT_TYPES.OUT_FOR_DELIVERY, EVENT_TYPES.ORDER_DELIVERED];
    } else {
      laterEvents = [EVENT_TYPES.ORDER_DELIVERED];
    }

    for (const laterEvent of laterEvents) {
      const existingLater = await hasEventBeenRecorded(sId, laterEvent, numId, isCustomForge);
      const laterStatus = existingLater ? String(existingLater.status || '').trim().toLowerCase() : '';
      if (existingLater && (
        laterStatus === 'sending' ||
        NON_RESENDABLE_STATUSES.has(laterStatus) ||
        Boolean(existingLater.meta_message_id)
      )) {
        return {
          fresh: false,
          reason: 'FULFILLMENT_STAGE_STALE',
          stage: laterEvent.toUpperCase(),
          message: `Later notification '${laterEvent}' (${laterStatus}) already recorded; ${eventType} notification suppressed.`
        };
      }
    }
  }

  return { fresh: true };
}

/**
 * Parses a reliable timestamp value into UTC epoch milliseconds; returns null if absent or invalid.
 */
function parseOrderTimestampMs(rawTimestamp) {
  if (rawTimestamp === undefined || rawTimestamp === null || rawTimestamp === '' || typeof rawTimestamp === 'boolean') {
    return null;
  }
  if (rawTimestamp instanceof Date) {
    const ms = rawTimestamp.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof rawTimestamp === 'number') {
    return Number.isFinite(rawTimestamp) && rawTimestamp > 0 ? rawTimestamp : null;
  }
  const str = String(rawTimestamp).trim();
  if (!str) return null;
  const ms = new Date(str).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Enforces the strict Store 2 UTC activation cutoff across all automated transactional and feedback events.
 * Resolves authoritative order created_at (DB preferred when available, failing closed if missing/invalid).
 */
async function checkStore2ActivationCutoff({
  eventType,
  order,
  orderId,
  isCustomForge = false,
  cfg = getConfig(2)
}) {
  const evCutoff = cfg.eventCutoffs?.[eventType];
  if (!evCutoff || !evCutoff.valid) {
    const reason = evCutoff?.errorReason || 'ACTIVATION_CUTOFF_MISSING';
    return {
      allowed: false,
      reason,
      cutoffAtIso: null,
      orderCreatedAtIso: null,
      message: reason === 'ACTIVATION_CUTOFF_INVALID'
        ? `${reason}: Store 2 WhatsApp activation cutoff timestamp is malformed; strict UTC ISO-8601 (YYYY-MM-DDTHH:MM:SSZ) is required.`
        : `${reason}: MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT is not configured; automated dispatch failed closed.`
    };
  }

  let resolvedCreatedAt = null;
  let resolvedEpochMs = null;
  const numId = parseInt(orderId || order?.id, 10);
  const cutoffStoreId = parseInt(cfg?.storeId, 10) === 1 ? 1 : 2;
  if (!isNaN(numId) && numId > 0) {
    const table = cutoffStoreId === 2 && isCustomForge ? 'custom_forge_orders' : 'orders';
    try {
      const [rows] = await pool.execute(
        `SELECT created_at, UNIX_TIMESTAMP(created_at) AS created_at_epoch_sec FROM ${table} WHERE id = ? AND store_id = ${cutoffStoreId} LIMIT 1`,
        [numId]
      );
      if (Array.isArray(rows) && rows[0]) {
        const epochSec = Number(rows[0].created_at_epoch_sec);
        if (rows[0].created_at_epoch_sec !== undefined && rows[0].created_at_epoch_sec !== null && Number.isFinite(epochSec) && epochSec > 0) {
          resolvedEpochMs = epochSec * 1000;
        }
        if (rows[0].created_at !== undefined && rows[0].created_at !== null) {
          resolvedCreatedAt = rows[0].created_at;
        }
      }
    } catch (_) {
      // Fallback to in-memory created_at only if valid; still fails closed below when missing.
    }
  }
  if (resolvedEpochMs === null && (resolvedCreatedAt === null || resolvedCreatedAt === undefined)) {
    resolvedCreatedAt = order?.created_at ?? null;
  }

  const createdAtMs = resolvedEpochMs !== null ? resolvedEpochMs : parseOrderTimestampMs(resolvedCreatedAt);
  if (createdAtMs === null) {
    return {
      allowed: false,
      reason: 'ORDER_CREATED_AT_UNAVAILABLE',
      cutoffAtIso: evCutoff.iso,
      orderCreatedAtIso: null,
      message: `ORDER_CREATED_AT_UNAVAILABLE: Order ${order?.order_number || numId || ''} lacks a verifiable creation timestamp for cutoff ${evCutoff.iso}.`
    };
  }

  const orderCreatedAtIso = new Date(createdAtMs).toISOString();
  if (createdAtMs < evCutoff.epochMs) {
    return {
      allowed: false,
      reason: 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF',
      cutoffAtIso: evCutoff.iso,
      orderCreatedAtIso,
      message: `HISTORICAL_BEFORE_ACTIVATION_CUTOFF: Order created at ${orderCreatedAtIso} prior to Store 2 WhatsApp cutoff ${evCutoff.iso}.`
    };
  }

  return {
    allowed: true,
    cutoffAtIso: evCutoff.iso,
    orderCreatedAtIso
  };
}

/**
 * Executes an HTTPS POST request to Meta Cloud API.
 * Explicitly classifies definite 4xx rejections vs ambiguous timeouts/5xx/malformed responses.
 */
async function callMetaCloudApi(payload, cfg) {
  if (metaApiTransportOverride) {
    return metaApiTransportOverride(payload, cfg);
  }
  return new Promise((resolve, reject) => {
    const graphVer = resolveGraphApiVersion(cfg?.graphApiVersion);
    const postData = JSON.stringify(payload);
    const options = {
      hostname: 'graph.facebook.com',
      port: 443,
      path: `/${graphVer}/${cfg.phoneNumberId}/messages`,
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
            const metaErr = parsed?.error || {};
            const codePart = metaErr.code ? `(#${metaErr.code}${metaErr.error_subcode ? `/${metaErr.error_subcode}` : ''}) ` : '';
            const detailPart = metaErr.error_data?.details ? ` — ${metaErr.error_data.details}` : '';
            const errMsg = metaErr.message
              ? `${codePart}${metaErr.message}${detailPart}`.trim()
              : `Meta API returned HTTP ${res.statusCode}`;
            const err = new Error(errMsg);
            err.statusCode = res.statusCode;
            err.metaResponse = parsed;
            // HTTP 4xx with parsed Meta JSON error never queued a message at Meta.
            // HTTP 5xx (or non-JSON gateway responses) may have partially succeeded upstream.
            err.isDefiniteRejection = res.statusCode >= 400 && res.statusCode < 500 && Boolean(metaErr.message || metaErr.code);
            err.isAmbiguousAcceptance = !err.isDefiniteRejection;
            reject(err);
          }
        } catch (parseErr) {
          const err = new Error(`Failed to parse Meta API response (HTTP ${res.statusCode}): ${data.slice(0, 200)}`);
          err.statusCode = res.statusCode;
          err.isDefiniteRejection = false;
          err.isAmbiguousAcceptance = true;
          reject(err);
        }
      });
    });

    req.on('error', (networkErr) => {
      networkErr.isDefiniteRejection = false;
      networkErr.isAmbiguousAcceptance = true;
      reject(networkErr);
    });
    req.on('timeout', () => {
      req.destroy();
      const timeoutErr = new Error('Meta Cloud API request timed out (10s); acceptance outcome uncertain');
      timeoutErr.isDefiniteRejection = false;
      timeoutErr.isAmbiguousAcceptance = true;
      reject(timeoutErr);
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

    // 1. Multi-Store Isolation Gate: Only Store 2 (THE MARSHANS) or explicitly configured Store 1 (CHIPAKK)
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return {
        success: true,
        status: 'skipped',
        reason: 'STORE_ISOLATION_EXCLUDED',
        message: 'WhatsApp notifications are not enabled for this store.'
      };
    }

    if (sId === 1 && !getConfig(1).isEnabled) {
      return {
        success: true,
        status: 'skipped',
        reason: 'STORE_ISOLATION_EXCLUDED',
        message: 'WhatsApp notifications for CHIPAKK (Store ID 1) are disabled.'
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

    if (order.store_id !== undefined && order.store_id !== null && parseInt(order.store_id, 10) !== sId) {
      return {
        success: true,
        status: 'skipped',
        reason: 'STORE_ISOLATION_MISMATCH',
        message: `Order store (${order.store_id}) does not match dispatch target store (${sId}).`
      };
    }

    // Fail closed if customer explicitly opted out in memory before resolving phone
    if (order.whatsapp_opt_in === false || order.whatsapp_opt_out === true || order.whatsapp_opt_out === 1) {
      return {
        success: true,
        status: 'skipped',
        reason: 'CUSTOMER_OPTED_OUT',
        message: 'Customer opted out of WhatsApp order notifications.'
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
      // 3. Fast DB pre-check: never retry accepted, sending, ambiguous, or pre-activation disabled rows
      const existing = await hasEventBeenRecorded(sId, eventType, numOrderId, isCustomForge);
      const existingStatus = existing ? String(existing.status || '').trim().toLowerCase() : '';
      if (existing) {
        if (existingStatus === 'acceptance_uncertain') {
          return {
            success: false,
            status: 'acceptance_uncertain',
            reason: 'ACCEPTANCE_UNCERTAIN_DO_NOT_RESEND',
            accepted_by_meta: 'uncertain',
            definite_rejection: false,
            retry_allowed: false,
            delivery_confirmed: false,
            message: `Notification for ${eventType} on order ${orderNumber} has uncertain Meta acceptance status; automatic resend blocked.`
          };
        }
        const existingErrUpper = String(existing.error_message || '').trim().toUpperCase();
        if (
          existingStatus === 'skipped' &&
          (
            existingErrUpper.startsWith('EVENT_DISABLED:') ||
            existingErrUpper.startsWith('DISABLED:') ||
            existingErrUpper.includes('WHATSAPP NOTIFICATIONS ARE INACTIVE')
          )
        ) {
          return {
            success: true,
            status: 'skipped',
            reason: 'HISTORICAL_EVENT_DISABLED',
            message: `Notification for ${eventType} on order ${orderNumber} was skipped while event activation was disabled and will not replay automatically.`
          };
        }
        if (existingStatus === 'skipped' && existingErrUpper.startsWith('HISTORICAL_BEFORE_ACTIVATION_CUTOFF:')) {
          return {
            success: true,
            status: 'skipped',
            reason: 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF',
            message: `Notification for ${eventType} on order ${orderNumber} was blocked by the Store 2 activation cutoff and will not replay automatically.`
          };
        }
        const alreadyHandled =
          NON_RESENDABLE_STATUSES.has(existingStatus) ||
          (Boolean(existing.meta_message_id) && !CLAIMABLE_RETRY_STATUSES.has(existingStatus));
        if (alreadyHandled) {
          return {
            success: true,
            status: 'already_sent',
            prior_status: existingStatus,
            delivery_confirmed: existingStatus === 'delivered' || existingStatus === 'read',
            meta_message_id: existing.meta_message_id,
            message: `Notification for ${eventType} on order ${orderNumber} was already claimed/accepted (status: ${existingStatus}).`
          };
        }
      }

      // 4. Resolve customer recipient phone number
      const parsedAddr = parseShippingAddress(order.shipping_address);
      const candidatePhone = order.customer_phone ||
        (parsedAddr && (parsedAddr.phone || parsedAddr.phoneNumber)) ||
        null;

      const storeCfgForPhoneSkip = getConfig(sId);
      const recipientPhone = resolveWhatsAppRecipientPhone(candidatePhone);
      if (!recipientPhone) {
        console.warn(`[WhatsApp Service] Skipped ${eventType} for order ${orderNumber} (store ${sId}): PHONE_NUMBER_INVALID_OR_MISSING`);
        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone: candidatePhone ? 'INVALID' : 'UNKNOWN',
          customerName: resolveCustomerName(order),
          templateName: storeCfgForPhoneSkip.templates[eventType] || 'unknown',
          templateLanguage: storeCfgForPhoneSkip.languageCode,
          templateStatus: storeCfgForPhoneSkip.approvalStatus,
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

      // 4.5 Fail-Closed Explicit Consent Verification (Store 1 & Store 2 isolated)
      const consentCheck = await whatsappConsentService.checkStore2DispatchConsent({
        order,
        orderId: numOrderId,
        isCustomForge,
        storeId: sId,
        eventType,
        recipientPhone
      });
      if (!consentCheck.allowed) {
        console.warn(`[WhatsApp Service] Blocked ${eventType} for order ${orderNumber} (store ${sId}): ${consentCheck.reason}`);
        return {
          success: true,
          status: 'skipped',
          reason: consentCheck.reason,
          message: `WhatsApp notification withheld (${consentCheck.reason}).`
        };
      }

      // 5. Check configuration and gating for this store
      const cfg = storeCfgForPhoneSkip;
      const templateName = cfg.templates[eventType];
      if (!templateName) {
        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber,
          isCustomForge,
          eventType,
          recipientPhone,
          customerName: resolveCustomerName(order),
          templateName: 'UNCONFIGURED',
          templateLanguage: cfg.languageCode,
          templateStatus: cfg.approvalStatus,
          status: 'skipped',
          errorMessage: `No Meta template configured for store ${sId} event ${eventType}.`
        });
        return {
          success: true,
          status: 'skipped',
          reason: 'TEMPLATE_NOT_CONFIGURED',
          message: `No Meta template configured for store ${sId} event ${eventType}.`
        };
      }

      // Verify WABA ownership when Store 1 configures an approved Marshans template
      if (sId === 1 && MARSHANS_SHARED_TEMPLATE_NAMES.has(templateName)) {
        const marshansWaba = String(process.env.MARSHANS_WHATSAPP_WABA_ID || process.env.MARSHANS_WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
        if (!cfg.wabaId || (marshansWaba && cfg.wabaId !== marshansWaba)) {
          await logNotificationRecord({
            storeId: sId,
            orderId: numOrderId,
            orderNumber,
            isCustomForge,
            eventType,
            recipientPhone,
            customerName: resolveCustomerName(order),
            templateName,
            templateLanguage: cfg.languageCode,
            templateStatus: cfg.approvalStatus,
            status: 'skipped',
            errorMessage: `TEMPLATE_WABA_MISMATCH: Template '${templateName}' belongs to THE MARSHANS WABA and cannot be sent under Store 1 WABA configuration.`
          });
          return {
            success: true,
            status: 'skipped',
            reason: 'TEMPLATE_WABA_MISMATCH',
            message: `Template '${templateName}' requires matching Meta WABA ownership.`
          };
        }
      }

      // Separate feedback categorization / permitted-usage gate
      if (eventType === EVENT_TYPES.CUSTOMER_FEEDBACK && !cfg.isFeedbackEnabled) {
        return {
          success: true,
          status: 'skipped',
          reason: 'FEEDBACK_TEMPLATE_DISABLED',
          message: 'Post-delivery WhatsApp feedback messages are disabled pending template categorization verification.'
        };
      }

      // 5.5 Fulfillment Stage Freshness (Confirmation / Shipping / Out-for-Delivery)
      // + Strict Tracking Validation (Shipping / Out-for-Delivery only)
      if (
        eventType === EVENT_TYPES.ORDER_CONFIRMATION ||
        eventType === EVENT_TYPES.SHIPPING_UPDATE ||
        eventType === EVENT_TYPES.OUT_FOR_DELIVERY
      ) {
        const freshness = await checkStore2FulfillmentStageFreshness({
          eventType,
          order,
          orderId: numOrderId,
          storeId: sId,
          isCustomForge
        });
        if (!freshness.fresh) {
          const skipReason = freshness.reason || 'FULFILLMENT_STAGE_STALE';
          console.warn(`[WhatsApp Service] Suppressed stale ${eventType} for order ${orderNumber} (store 2): ${freshness.message}`);
          await logNotificationRecord({
            storeId: sId,
            orderId: numOrderId,
            orderNumber,
            isCustomForge,
            eventType,
            recipientPhone,
            customerName: resolveCustomerName(order),
            templateName,
            templateLanguage: cfg.languageCode,
            templateStatus: cfg.approvalStatus,
            payload: null,
            metaMessageId: null,
            status: 'skipped',
            errorMessage: `${skipReason}: ${freshness.stage || eventType}`
          });
          return {
            success: true,
            status: 'skipped',
            reason: skipReason,
            stage: freshness.stage || null,
            message: freshness.message
          };
        }

        if (eventType === EVENT_TYPES.SHIPPING_UPDATE || eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
          const trackingCheck = resolveStore2ValidatedTracking({ order, extraData });
          if (!trackingCheck.valid) {
            console.warn(`[WhatsApp Service] Skipped ${eventType} for order ${orderNumber} (store 2): TRACKING_NOT_AVAILABLE (${trackingCheck.reason})`);
            await logNotificationRecord({
              storeId: sId,
              orderId: numOrderId,
              orderNumber,
              isCustomForge,
              eventType,
              recipientPhone,
              customerName: resolveCustomerName(order),
              templateName,
              templateLanguage: cfg.languageCode,
              templateStatus: cfg.approvalStatus,
              payload: null,
              metaMessageId: null,
              status: 'skipped',
              errorMessage: `TRACKING_NOT_AVAILABLE: ${trackingCheck.reason}`
            });
            return {
              success: true,
              status: 'skipped',
              reason: 'TRACKING_NOT_AVAILABLE',
              tracking_reason: trackingCheck.reason,
              retry_allowed: true,
              message: trackingCheck.message
            };
          }
        }
      }

      const customerName = resolveCustomerName(order);
      const parameters = buildTemplateBodyParameters(eventType, order, isCustomForge, extraData, sId);
      const metaPayload = buildMetaMessagePayload({
        recipientPhone,
        templateName,
        languageCode: cfg.languageCode,
        parameters
      });

      // 6. Template Approval Gate / Master Kill Switch / Per-Event Activation Gate (Store 1 & Store 2 unified)
      const eventActivationInfo = cfg.eventActivation?.[eventType];
      const isEventActive = Boolean(eventActivationInfo?.sending_active);
      const effectiveActivationState = eventActivationInfo?.activation_state || cfg.activationState;

      if (!isEventActive) {
        const logStatus = effectiveActivationState === 'PENDING_APPROVAL' ? 'gated' : 'skipped';
        let reasonCode = effectiveActivationState;
        let reasonMsg;
        if (effectiveActivationState === 'PENDING_APPROVAL') {
          reasonMsg = `Meta template '${templateName}' is in review (${cfg.approvalStatus}). Outbound delivery held.`;
        } else if (effectiveActivationState === 'EVENT_DISABLED') {
          reasonCode = 'EVENT_DISABLED';
          reasonMsg = `EVENT_DISABLED: WhatsApp event '${eventType}' is disabled for store ${sId}.`;
        } else if (effectiveActivationState === 'ACTIVATION_CUTOFF_MISSING' || effectiveActivationState === 'ACTIVATION_CUTOFF_INVALID') {
          reasonCode = effectiveActivationState;
          reasonMsg = `${effectiveActivationState}: Store ${sId} WhatsApp requires a valid strict UTC activation cutoff before automated dispatch.`;
        } else if (effectiveActivationState === 'DISABLED') {
          reasonCode = 'DISABLED';
          reasonMsg = `DISABLED: WhatsApp notifications are inactive (state: ${effectiveActivationState}).`;
        } else {
          reasonMsg = `WhatsApp notifications are inactive (state: ${effectiveActivationState}).`;
        }
        console.warn(`[WhatsApp Service] Withheld ${eventType} for order ${orderNumber} (store ${sId}): ${reasonMsg}`);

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
          activation_state: effectiveActivationState,
          approval_status: cfg.approvalStatus,
          template_name: templateName,
          reason: reasonCode,
          message: reasonMsg
        };
      }

      // 6.2 Strict UTC Activation Cutoff Enforcement (all 5 automated events, Store 1 & Store 2)
      const cutoffCheck = await checkStore2ActivationCutoff({
        eventType,
        order,
        orderId: numOrderId,
        isCustomForge,
        cfg
      });
      if (!cutoffCheck.allowed) {
        console.warn(`[WhatsApp Service] Blocked ${eventType} for order ${orderNumber} (store ${sId}): ${cutoffCheck.message}`);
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
          payload: null,
          metaMessageId: null,
          status: 'skipped',
          errorMessage: cutoffCheck.message
        });
        return {
          success: true,
          status: 'skipped',
          reason: cutoffCheck.reason,
          activation_cutoff_at: cutoffCheck.cutoffAtIso,
          order_created_at: cutoffCheck.orderCreatedAtIso,
          message: cutoffCheck.message
        };
      }

      // 6.5 Acquire atomic DB pre-send claim BEFORE Meta Cloud API call across all workers
      const claim = await acquireNotificationSendClaim({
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
        payload: metaPayload
      });

      if (!claim.claimed) {
        const claimStatus = String(claim.existingStatus || '').toLowerCase();
        if (claimStatus === 'acceptance_uncertain') {
          return {
            success: false,
            status: 'acceptance_uncertain',
            reason: claim.reason || 'ACCEPTANCE_UNCERTAIN_DO_NOT_RESEND',
            accepted_by_meta: 'uncertain',
            definite_rejection: false,
            retry_allowed: false,
            delivery_confirmed: false,
            message: `Notification for ${eventType} on order ${orderNumber} has ambiguous/expired claim; automatic resend blocked.`
          };
        }
        if (['queued', 'accepted', 'sent', 'delivered', 'read'].includes(claimStatus) || claim.existing?.meta_message_id) {
          return {
            success: true,
            status: 'already_sent',
            prior_status: claimStatus,
            delivery_confirmed: claimStatus === 'delivered' || claimStatus === 'read',
            meta_message_id: claim.existing?.meta_message_id || null,
            message: `Notification for ${eventType} on order ${orderNumber} was already claimed/sent.`
          };
        }
        return {
          success: claimStatus === 'sending' || claimStatus === 'skipped',
          status: claimStatus === 'sending' || claimStatus === 'skipped' ? 'skipped' : 'error',
          reason: claim.reason || 'IN_FLIGHT_DB_CLAIMED',
          message: `Notification claim held or blocked (${claim.reason || claimStatus}).`
        };
      }

      // Attach correlation ID onto outbound payload for ambiguous-acceptance webhook recovery
      const outboundPayload = buildMetaMessagePayload({
        recipientPhone,
        templateName,
        languageCode: cfg.languageCode,
        parameters,
        bizOpaqueCallbackData: claim.correlationId
      });

      // 6.7 Just-In-Time (Pre-Send) Consent Re-check AFTER acquiring claim (immediately before Meta call)
      const preSendConsent = await whatsappConsentService.checkStore2DispatchConsent({
        order,
        orderId: numOrderId,
        isCustomForge,
        storeId: sId,
        eventType,
        recipientPhone
      });
      if (!preSendConsent.allowed) {
        console.warn(`[WhatsApp Service] Pre-send opt-out aborted ${eventType} for order ${orderNumber}: ${preSendConsent.reason}`);
        await finalizeNotificationSendClaim({
          storeId: sId,
          orderId: numOrderId,
          isCustomForge,
          eventType,
          claimToken: claim.claimToken,
          hasClaimCols: claim.hasClaimCols,
          newStatus: 'skipped',
          errorMessage: preSendConsent.reason
        });
        return {
          success: true,
          status: 'skipped',
          reason: preSendConsent.reason,
          message: `WhatsApp notification aborted by pre-send consent re-check (${preSendConsent.reason}).`
        };
      }

      // 7. Execute live dispatch to Meta Cloud API under exclusive DB claim ownership
      try {
        const apiRes = await callMetaCloudApi(outboundPayload, cfg);
        const metaMessageId = typeof apiRes?.body?.messages?.[0]?.id === 'string'
          ? apiRes.body.messages[0].id.trim()
          : '';
        if (!metaMessageId) {
          const missingIdErr = new Error('Meta Cloud API returned HTTP 2xx without a messages[0].id acceptance ID.');
          missingIdErr.isDefiniteRejection = false;
          missingIdErr.isAmbiguousAcceptance = true;
          throw missingIdErr;
        }

        // Meta HTTP 200 proves API queue acceptance ONLY (not handset delivery).
        // Webhook status events later transition queued -> sent -> delivered -> read (or failed).
        console.log(`[WhatsApp Service] Accepted by Meta (${cfg.graphApiVersion}) for ${eventType} (${templateName}) order ${orderNumber} (store ${sId}, msgId=${metaMessageId})`);

        await finalizeNotificationSendClaim({
          storeId: sId,
          orderId: numOrderId,
          isCustomForge,
          eventType,
          claimToken: claim.claimToken,
          hasClaimCols: claim.hasClaimCols,
          newStatus: 'queued',
          metaMessageId,
          errorMessage: null
        });

        return {
          success: true,
          status: 'queued',
          accepted_by_meta: true,
          delivery_confirmed: false,
          meta_message_id: metaMessageId,
          correlation_id: claim.correlationId,
          recipient: recipientPhone,
          template_name: templateName,
          graph_api_version: cfg.graphApiVersion
        };
      } catch (sendErr) {
        const maskedPhone = `${recipientPhone.slice(0, 4)}****${recipientPhone.slice(-2)}`;
        const isDefiniteRejection = Boolean(
          sendErr &&
          sendErr.isDefiniteRejection === true &&
          sendErr.isAmbiguousAcceptance !== true
        ) || (
          Number(sendErr?.statusCode) >= 400 &&
          Number(sendErr?.statusCode) < 500 &&
          sendErr?.isAmbiguousAcceptance !== true
        );

        const terminalStatus = isDefiniteRejection ? 'failed_definite' : 'acceptance_uncertain';
        console.error(
          `[WhatsApp Service Error] ${isDefiniteRejection ? 'Definite Meta API rejection' : 'Ambiguous Meta API outcome'} on ${eventType} for order ${orderNumber} (${maskedPhone}):`,
          sendErr.message
        );

        await finalizeNotificationSendClaim({
          storeId: sId,
          orderId: numOrderId,
          isCustomForge,
          eventType,
          claimToken: claim.claimToken,
          hasClaimCols: claim.hasClaimCols,
          newStatus: terminalStatus,
          errorMessage: sendErr.message
        });

        return {
          success: false,
          status: terminalStatus,
          accepted_by_meta: isDefiniteRejection ? false : 'uncertain',
          definite_rejection: isDefiniteRejection,
          retry_allowed: isDefiniteRejection,
          delivery_confirmed: false,
          correlation_id: claim.correlationId,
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
 * Strictly checks that online payment is verified ('paid'), or for Store 2 (THE MARSHANS)
 * allows confirmed Cash on Delivery ('COD') orders unless failed/cancelled/refunded/expired.
 * Pending and failed online payments MUST NOT receive order confirmation!
 */
async function notifyOrderConfirmation({ order, orderId, storeId = 2, isCustomForge = false, paymentUpdated = false }) {
  try {
    const sId = parseInt(storeId, 10);
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }
    if (sId === 1 && !getConfig(1).isEnabled) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    if (!order) return { success: false, status: 'skipped', reason: 'ORDER_DATA_MISSING' };

    const paymentStatus = String(order.payment_status || '').trim().toLowerCase();
    const paymentMethod = String(order.payment_method || '').trim().toUpperCase();
    const isConfirmedStore2Cod =
      sId === 2 &&
      (paymentMethod === 'COD' || paymentMethod === 'CASH ON DELIVERY' || paymentMethod === 'CASH_ON_DELIVERY') &&
      !['failed', 'cancelled', 'canceled', 'refunded', 'expired'].includes(paymentStatus);

    if (paymentStatus !== 'paid' && !isConfirmedStore2Cod) {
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
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }
    if (sId === 1 && !getConfig(1).isEnabled) {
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
 * Triggered when courier or Admin confirms out for delivery (forwards Shiprocket extraData)
 */
async function notifyOutForDelivery({ order, orderId, storeId = 2, isCustomForge = false, extraData = {}, trackingInfo = null }) {
  try {
    const sId = parseInt(storeId, 10);
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }
    if (sId === 1 && !getConfig(1).isEnabled) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }

    const forwardExtra = trackingInfo && typeof trackingInfo === 'object' ? trackingInfo : (extraData || {});

    return dispatchNotification({
      order,
      orderId,
      storeId: sId,
      isCustomForge,
      eventType: EVENT_TYPES.OUT_FOR_DELIVERY,
      extraData: forwardExtra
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
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }
    if (sId === 1 && !getConfig(1).isEnabled) {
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

    // Schedule feedback request ONLY when feedback gate + explicit feedback consent are verified
    try {
      const cfg = getConfig(sId);
      if (order && (sId !== 2 || cfg.isFeedbackEnabled)) {
        const scheduledAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const customerName = resolveCustomerName(order);
        const parsedAddr = parseShippingAddress(order.shipping_address);
        const candidatePhone = order.customer_phone ||
          (parsedAddr && (parsedAddr.phone || parsedAddr.phoneNumber));
        const recipientPhone = resolveWhatsAppRecipientPhone(candidatePhone);

        if (recipientPhone) {
          const numOrderId = parseInt(orderId || order.id, 10);
          const consentOk = sId !== 2
            ? { allowed: true }
            : await whatsappConsentService.checkStore2DispatchConsent({
                order,
                orderId: numOrderId,
                isCustomForge,
                eventType: EVENT_TYPES.CUSTOMER_FEEDBACK,
                recipientPhone
              });

          if (consentOk.allowed) {
            const orderNumber = String(order.order_number || '');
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
    if (!SUPPORTED_WHATSAPP_STORES.has(sId)) {
      return { success: true, status: 'skipped', reason: 'STORE_ISOLATION_EXCLUDED' };
    }
    if (sId === 1 && !getConfig(1).isEnabled) {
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
  const cfg = getConfig(2);
  if (!cfg.isFeedbackEnabled) {
    return { processed: 0, skipped_feedback_disabled: true, errors: [] };
  }

  const hasTable = await checkTableExists();
  if (!hasTable) return { processed: 0, errors: [] };

  try {
    const [dueRows] = await pool.execute(`
      SELECT
        id, store_id, order_id, order_number, is_custom_forge, recipient_phone, customer_name
      FROM whatsapp_notification_logs
      WHERE store_id = 2 AND event_type = ? AND status = 'scheduled' AND scheduled_at <= NOW()
      ORDER BY scheduled_at ASC
      LIMIT 50
    `, [EVENT_TYPES.CUSTOMER_FEEDBACK]);

    let processed = 0;
    const errors = [];

    for (const row of dueRows) {
      try {
        const rowStoreId = parseInt(row.store_id, 10) || 2;
        let order = null;
        if (row.is_custom_forge) {
          const { getCustomForgeOrderByIdInternal } = require('./customForgeService');
          order = await getCustomForgeOrderByIdInternal(row.order_id);
        } else {
          const { getOrderById } = require('./orderService');
          order = await getOrderById(row.order_id, rowStoreId);
        }

        if (order) {
          await dispatchNotification({
            order,
            orderId: row.order_id,
            storeId: rowStoreId,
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
  const cfg = getConfig(2);
  const chipakkCfg = getConfig(1);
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
      recentLogs = (rows || []).map((row) => ({
        ...row,
        api_accepted: ['queued', 'accepted', 'sent', 'delivered', 'read'].includes(String(row.status || '').toLowerCase()),
        delivery_confirmed: ['delivered', 'read'].includes(String(row.status || '').toLowerCase())
      }));
    } catch (_) {}
  }

    const consentTables = await whatsappConsentService.checkConsentTablesAvailable();

    return {
    service: 'marshans-whatsapp-cloud-api',
    store_id: 2,
    store_name: 'THE MARSHANS',
    supported_stores: chipakkCfg.isEnabled ? [1, 2] : [2],
    stores: {
      1: {
        store_id: 1,
        store_name: 'CHIPAKK',
        is_enabled: chipakkCfg.isEnabled,
        is_active: chipakkCfg.isSendingActive,
        feedback_enabled: Boolean(chipakkCfg.isFeedbackEnabled),
        template_approval_status: chipakkCfg.approvalStatus,
        credentials_configured: chipakkCfg.hasCredentials,
        waba_id_configured: Boolean(chipakkCfg.wabaId),
        webhook_verify_token_configured: Boolean(chipakkCfg.webhookVerifyToken),
        app_secret_configured: Boolean(chipakkCfg.appSecret),
        activation_state: chipakkCfg.activationState,
        activation_cutoff_configured: Boolean(chipakkCfg.activationCutoffConfigured),
        activation_cutoff_valid: Boolean(chipakkCfg.activationCutoffValid),
        activation_cutoff_at: chipakkCfg.activationCutoffAt || null,
        event_flags: chipakkCfg.eventFlags,
        events: chipakkCfg.eventActivation,
        missing_env_vars: chipakkCfg.missingEnvVars || [],
        graph_api_version: chipakkCfg.graphApiVersion,
        storefront_url: chipakkCfg.storefrontUrl,
        templates: chipakkCfg.templates
      },
      2: {
        store_id: 2,
        store_name: 'THE MARSHANS',
        is_enabled: cfg.isEnabled,
        is_active: cfg.isSendingActive,
        feedback_enabled: cfg.isFeedbackEnabled,
        test_mode_enabled: cfg.testModeEnabled,
        test_allowlist_configured: cfg.testRecipientAllowlist.length > 0,
        test_allowlist_count: cfg.testRecipientAllowlist.length,
        activation_state: cfg.activationState,
        activation_cutoff_configured: cfg.activationCutoffConfigured,
        activation_cutoff_valid: cfg.activationCutoffValid,
        activation_cutoff_at: cfg.activationCutoffAt,
        event_flags: cfg.eventFlags,
        events: cfg.eventActivation,
        graph_api_version: cfg.graphApiVersion,
        graph_api_version_valid: cfg.graphApiVersionValid,
        storefront_url: cfg.storefrontUrl,
        templates: cfg.templates
      }
    },
    activation_state: cfg.activationState,
    activation_cutoff_configured: cfg.activationCutoffConfigured,
    activation_cutoff_valid: cfg.activationCutoffValid,
    activation_cutoff_at: cfg.activationCutoffAt,
    is_active: cfg.isSendingActive,
    template_approval_status: cfg.approvalStatus,
    is_enabled: cfg.isEnabled,
    feedback_enabled: cfg.isFeedbackEnabled,
    event_flags: cfg.eventFlags,
    events: cfg.eventActivation,
    test_mode_enabled: cfg.testModeEnabled,
    test_allowlist_configured: cfg.testRecipientAllowlist.length > 0,
    test_allowlist_count: cfg.testRecipientAllowlist.length,
    phone_number_id_configured: Boolean(cfg.phoneNumberId),
    access_token_configured: Boolean(cfg.accessToken),
    waba_id_configured: Boolean(cfg.wabaId),
    webhook_verify_token_configured: Boolean(cfg.webhookVerifyToken),
    app_secret_configured: Boolean(cfg.appSecret),
    language_code: cfg.languageCode,
    graph_api_version: cfg.graphApiVersion,
    graph_api_version_valid: cfg.graphApiVersionValid,
    storefront_url: cfg.storefrontUrl,
    templates: cfg.templates,
    notification_table_available: hasTable,
    consent_tables_available: consentTables.available,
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
 * Verifies Meta WhatsApp Cloud API GET webhook challenge per store (Store 1 or Store 2).
 */
function verifyWebhookChallenge({ mode, verifyToken, challenge, storeId = 2 }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cfg = getConfig(sId);
  if (!cfg.webhookVerifyToken) {
    return {
      ok: false,
      statusCode: 503,
      code: 'WHATSAPP_WEBHOOK_UNCONFIGURED',
      message: `WhatsApp webhook verification token is not configured for store ${sId}.`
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
 * Validates Meta X-Hub-Signature-256 HMAC SHA-256 signature against unparsed rawBody bytes per store.
 */
function verifyWebhookSignature({ rawBody, signatureHeader, storeId = 2 }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const cfg = getConfig(sId);
  if (!cfg.appSecret) {
    return {
      valid: false,
      statusCode: 503,
      code: 'WHATSAPP_APP_SECRET_UNCONFIGURED',
      message: `WhatsApp Meta App Secret (${sId === 1 ? 'CHIPAKK_WHATSAPP_APP_SECRET' : 'MARSHANS_WHATSAPP_APP_SECRET'}) is not configured on the server.`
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
  const sId = parseInt(accountMeta.storeId, 10) === 1 ? 1 : 2;
  if (!statusItem || typeof statusItem !== 'object') {
    return { outcome: 'ignored' };
  }

  const wamid = typeof statusItem.id === 'string' ? statusItem.id.trim() : '';
  const incomingStatus = typeof statusItem.status === 'string' ? statusItem.status.trim().toLowerCase() : '';
  const eventTs = statusItem.timestamp ? String(statusItem.timestamp).trim() : '';
  const opaqueCorrelationId = typeof statusItem.biz_opaque_callback_data === 'string'
    ? statusItem.biz_opaque_callback_data.trim()
    : '';

  if (!wamid || !VALID_WEBHOOK_STATUSES.has(incomingStatus)) {
    return { outcome: 'ignored' };
  }

  const fingerprint = `status:${sId}:${accountMeta.wabaId || ''}:${accountMeta.phoneNumberId || ''}:${wamid}:${incomingStatus}:${eventTs}`;
  if (!rememberWebhookEvent(fingerprint)) {
    return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
  }

  const hasTable = await checkTableExists();
  if (!hasTable) {
    return { outcome: 'processed_no_table', meta_message_id: wamid, status: incomingStatus };
  }

  try {
    const hasClaimCols = await checkClaimColumnsExist();
    const hasQaClaimCols = await checkQaClaimColumnsExist();
    const wnlCols = hasClaimCols
      ? 'id, store_id, status, error_message, sent_at, meta_message_id, correlation_id'
      : 'id, store_id, status, error_message, sent_at, meta_message_id, NULL AS correlation_id';
    const qaCols = hasQaClaimCols
      ? 'id, store_id, status, error_message, sent_at, meta_message_id, correlation_id'
      : 'id, store_id, status, error_message, sent_at, meta_message_id, NULL AS correlation_id';

    let targetTable = 'whatsapp_notification_logs';
    let [rows] = await pool.execute(
      `SELECT ${wnlCols}
       FROM whatsapp_notification_logs
       WHERE meta_message_id = ? AND store_id = ${sId}
       LIMIT 1`,
      [wamid]
    );

    if ((!rows || rows.length === 0) && opaqueCorrelationId && hasClaimCols) {
      const [corrRows] = await pool.execute(
        `SELECT ${wnlCols}
         FROM whatsapp_notification_logs
         WHERE correlation_id = ? AND store_id = ${sId}
         LIMIT 1`,
        [opaqueCorrelationId]
      );
      if (corrRows && corrRows.length > 0) rows = corrRows;
    }

    if (!rows || rows.length === 0) {
      try {
        const [qaRows] = await pool.execute(
          `SELECT ${qaCols}
           FROM whatsapp_qa_test_logs
           WHERE meta_message_id = ? AND store_id = 2
           LIMIT 1`,
          [wamid]
        );
        if (qaRows && qaRows.length > 0) {
          rows = qaRows;
          targetTable = 'whatsapp_qa_test_logs';
        } else if (opaqueCorrelationId && hasQaClaimCols) {
          const [qaCorrRows] = await pool.execute(
            `SELECT ${qaCols}
             FROM whatsapp_qa_test_logs
             WHERE correlation_id = ? AND store_id = 2
             LIMIT 1`,
            [opaqueCorrelationId]
          );
          if (qaCorrRows && qaCorrRows.length > 0) {
            rows = qaCorrRows;
            targetTable = 'whatsapp_qa_test_logs';
          }
        }
      } catch (_) {}
    }

    if (!rows || rows.length === 0) {
      return { outcome: 'unmatched_message', meta_message_id: wamid, status: incomingStatus };
    }

    const existing = rows[0];
    const existingWamid = typeof existing.meta_message_id === 'string' ? existing.meta_message_id.trim() : '';
    const existingCorrId = typeof existing.correlation_id === 'string' ? existing.correlation_id.trim() : '';

    // Reject conflicting meta_message_id or correlation_id rather than updating the wrong record
    if (existingWamid && existingWamid !== wamid) {
      return { outcome: 'mismatched_message_id', meta_message_id: wamid, status: incomingStatus };
    }
    if (opaqueCorrelationId && existingCorrId && existingCorrId !== opaqueCorrelationId) {
      return { outcome: 'mismatched_correlation', meta_message_id: wamid, status: incomingStatus };
    }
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
      : null;
    const sentAtValue = incomingStatus === 'sent'
      ? (parseMetaTimestamp(eventTs) || new Date())
      : null;

    const useClaimColUpdate = targetTable === 'whatsapp_notification_logs' ? hasClaimCols : hasQaClaimCols;
    const corrSetSql = useClaimColUpdate
      ? ', meta_message_id = COALESCE(meta_message_id, ?), lease_expires_at = NULL'
      : '';
    const extraWamidParam = useClaimColUpdate ? [wamid] : [];

    if (sentAtValue) {
      const [updRes] = await pool.execute(
        `UPDATE ${targetTable}
         SET status = ?, error_message = ?, sent_at = COALESCE(sent_at, ?)${corrSetSql}, updated_at = NOW()
         WHERE id = ? AND store_id = 2 AND status = ?`,
        [incomingStatus, errorMessage, sentAtValue, ...extraWamidParam, existing.id, currentStatus]
      );
      if (Number(updRes?.affectedRows || 0) === 0) {
        return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
      }
    } else {
      const [updRes] = await pool.execute(
        `UPDATE ${targetTable}
         SET status = ?, error_message = ?${corrSetSql}, updated_at = NOW()
         WHERE id = ? AND store_id = 2 AND status = ?`,
        [incomingStatus, errorMessage, ...extraWamidParam, existing.id, currentStatus]
      );
      if (Number(updRes?.affectedRows || 0) === 0) {
        return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
      }
    }

    return {
      outcome: 'updated',
      meta_message_id: wamid,
      correlation_id: opaqueCorrelationId || null,
      store_id: 2,
      status: incomingStatus,
      table: targetTable
    };
  } catch (err) {
    console.warn('[WhatsApp Webhook] Status log update warning:', err.message);
    return { outcome: 'error', meta_message_id: wamid, status: incomingStatus };
  }
}

/**
 * Processes an inbound WhatsApp message notification idempotently for Store ID 2.
 * Detects customer opt-out keywords (STOP / UNSUBSCRIBE / etc.) and updates consent safely.
 */
async function processInboundMessageItem(messageItem, accountMeta = {}) {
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

  const bodyText = msgType === 'text'
    ? messageItem.text?.body
    : (msgType === 'button' ? messageItem.button?.text : null);
  const optOutMatch = whatsappConsentService.parseInboundOptOutKeyword(bodyText);

  if (optOutMatch.isOptOut && messageItem.from) {
    const eventTs = parseMetaTimestamp(messageItem.timestamp) || new Date();
    const optOutRes = await whatsappConsentService.recordOptOut({
      phone: messageItem.from,
      source: 'whatsapp_inbound_stop',
      inboundMessageId: wamid,
      eventTimestamp: eventTs
    }).catch((err) => ({ ok: false, error: err.message }));

    if (optOutRes && optOutRes.outcome === 'duplicate') {
      return { outcome: 'duplicate', meta_message_id: wamid, type: msgType, opt_out: true };
    }

    return {
      outcome: 'processed',
      meta_message_id: wamid,
      type: msgType,
      opt_out: true,
      opt_out_outcome: optOutRes?.outcome || 'error'
    };
  }

  return { outcome: 'processed', meta_message_id: wamid, type: msgType, opt_out: false };
}

/**
 * Handles verified Meta WhatsApp Cloud API POST webhook events for THE MARSHANS (Store ID 2) only.
 * Enforces WABA ID / phone_number_id isolation so CHIPAKK or foreign accounts are never processed.
 */
async function handleWebhookEvent({ payload, storeId = 2 }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const summary = {
    store_id: sId,
    object: payload?.object || null,
    statuses_updated: 0,
    statuses_unmatched: 0,
    messages_processed: 0,
    duplicates_skipped: 0,
    ignored_stale: 0,
    ignored_mismatched: 0,
    ignored_foreign_accounts: 0,
    ignored_non_messages_fields: 0
  };

  if (!payload || typeof payload !== 'object' || payload.object !== 'whatsapp_business_account') {
    return summary;
  }

  const cfg = getConfig(sId);
  const configuredWabaId = cfg.wabaId;
  const configuredPhoneNumberId = cfg.phoneNumberId;

  // Fail closed for account attribution if neither WABA ID nor Phone Number ID is configured for this store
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
        storeId: sId,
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
        } else if (res.outcome === 'mismatched_message_id' || res.outcome === 'mismatched_correlation') {
          summary.ignored_mismatched++;
        }
      }

      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const msgItem of messages) {
        const res = await processInboundMessageItem(msgItem, accountMeta);
        if (res.outcome === 'processed') {
          summary.messages_processed++;
          if (res.opt_out && res.opt_out_outcome === 'opted_out') {
            summary.opt_outs_recorded = (summary.opt_outs_recorded || 0) + 1;
          }
        } else if (res.outcome === 'duplicate') {
          summary.duplicates_skipped++;
        }
      }
    }
  }

  return summary;
}

/**
 * Dispatches a controlled internal QA test message strictly using synthetic data
 * to an allowlisted internal phone number while keeping general customer messaging disabled.
 */
async function dispatchInternalQaTestMessage({
  recipientPhone,
  eventType = EVENT_TYPES.ORDER_CONFIRMATION,
  actorUid = null,
  actorEmail = null,
  idempotencyKey = null
} = {}) {
  const cfg = getConfig(2);

  if (!cfg.testModeEnabled) {
    return {
      ok: false,
      statusCode: 403,
      code: 'QA_TEST_MODE_DISABLED',
      message: 'Internal WhatsApp QA test mode is disabled (MARSHANS_WHATSAPP_TEST_MODE must be true).'
    };
  }

  if (!cfg.testRecipientAllowlist || cfg.testRecipientAllowlist.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'QA_ALLOWLIST_EMPTY',
      message: 'No internal QA test recipients are configured (MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST is empty).'
    };
  }

  const normalizedPhone = whatsappConsentService.normalizeWhatsAppPhone(recipientPhone);
  if (!normalizedPhone) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_RECIPIENT_PHONE',
      message: 'Valid 10-digit Indian recipient phone number is required.'
    };
  }

  const isAllowlisted = cfg.testRecipientAllowlist.some((allowed) => timingSafeEqualString(normalizedPhone, allowed));
  if (!isAllowlisted) {
    return {
      ok: false,
      statusCode: 403,
      code: 'QA_RECIPIENT_NOT_ALLOWLISTED',
      message: 'Recipient phone number is not in MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST.'
    };
  }

  if (!cfg.graphApiVersionValid) {
    return {
      ok: false,
      statusCode: 400,
      code: 'UNSUPPORTED_GRAPH_API_VERSION',
      message: 'Configured Meta Graph API version is not within verified supported range.'
    };
  }

  if (!cfg.hasCredentials || !cfg.isApproved) {
    return {
      ok: false,
      statusCode: 412,
      code: cfg.hasCredentials ? 'TEMPLATE_NOT_APPROVED' : 'CREDENTIALS_MISSING',
      message: 'Store 2 Meta WhatsApp credentials and APPROVED templates are required for QA dispatch.'
    };
  }

  const templateName = cfg.templates[eventType];
  if (!templateName) {
    return {
      ok: false,
      statusCode: 400,
      code: 'UNSUPPORTED_TEMPLATE_EVENT',
      message: `Unsupported WhatsApp template event '${eventType}'.`
    };
  }

  if (eventType === EVENT_TYPES.CUSTOMER_FEEDBACK && !cfg.isFeedbackEnabled) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FEEDBACK_TEMPLATE_DISABLED',
      message: 'Feedback template QA dispatch requires MARSHANS_WHATSAPP_FEEDBACK_ENABLED=true after template category check.'
    };
  }

  // Strictly synthetic customer & order info — NEVER read or leak real customer PII
  let testRef;
  if (idempotencyKey !== undefined && idempotencyKey !== null) {
    const rawKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!rawKey) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'When provided, idempotency_key must be a non-empty string.'
      };
    }
    const safePrefix = rawKey.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safePrefix === rawKey && rawKey.length <= 64) {
      testRef = `MRSH-QA-${rawKey}`;
    } else {
      const digest = crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex').slice(0, 16);
      testRef = `MRSH-QA-${(safePrefix || 'KEY').slice(0, 48)}_${digest}`;
    }
  } else {
    testRef = `MRSH-QA-TEST-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  }
  const qaClaimToken = crypto.randomBytes(16).toString('hex');
  const qaCorrelationId = `mrsh:qa:${testRef}:${crypto.randomBytes(4).toString('hex')}`.slice(0, 128);

  const syntheticOrder = {
    store_id: 2,
    order_number: testRef,
    customer_name: 'MARSHANS QA TEST',
    product_summary: 'Lady Justice Statue (1 Foot QA Sample)',
    total_price: 249900,
    payment_method: 'ONLINE',
    payment_status: 'paid',
    courier_name: 'QA Test Courier',
    awb_code: 'QA-AWB-0001001'
  };
  const syntheticExtra = {
    courier: 'QA Test Courier',
    tracking_no: 'QA-AWB-0001001',
    expected_delivery: 'QA Sample Date',
    delivery_date: 'QA Sample Date',
    tracking_url: `${cfg.storefrontUrl}/track?ref=${encodeURIComponent(testRef)}`
  };

  let parameters;
  internalQaSyntheticOrders.add(syntheticOrder);
  try {
    parameters = buildTemplateBodyParameters(eventType, syntheticOrder, true, syntheticExtra, 2);
  } finally {
    internalQaSyntheticOrders.delete(syntheticOrder);
  }
  const metaPayload = buildMetaMessagePayload({
    recipientPhone: normalizedPhone,
    templateName,
    languageCode: cfg.languageCode || 'en',
    parameters,
    bizOpaqueCallbackData: qaCorrelationId
  });

  // Atomically claim dedicated `whatsapp_qa_test_logs` row BEFORE calling Meta Cloud API
  let qaHasTable = false;
  let qaHasClaimCols = false;
  try {
    const [tbl] = await pool.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' LIMIT 1"
    );
    qaHasTable = Array.isArray(tbl) && tbl.some((r) => String(r.TABLE_NAME || '').toLowerCase() === 'whatsapp_qa_test_logs');
    if (qaHasTable) {
      qaHasClaimCols = await checkQaClaimColumnsExist();
      const [claimRes] = qaHasClaimCols
        ? await pool.execute(
            `INSERT IGNORE INTO whatsapp_qa_test_logs (
              store_id, actor_uid, actor_email, test_reference, event_type, recipient_phone,
              template_name, template_language, graph_api_version, payload, meta_message_id, status,
              claim_token, correlation_id, lease_expires_at, error_message
            ) VALUES (2, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), NULL)`,
            [
              actorUid || null, actorEmail || null, testRef, eventType, normalizedPhone,
              templateName, cfg.languageCode || 'en', cfg.graphApiVersion,
              JSON.stringify(metaPayload), qaClaimToken, qaCorrelationId, CLAIM_LEASE_SECONDS
            ]
          )
        : await pool.execute(
            `INSERT IGNORE INTO whatsapp_qa_test_logs (
              store_id, actor_uid, actor_email, test_reference, event_type, recipient_phone,
              template_name, template_language, graph_api_version, payload, meta_message_id, status, error_message
            ) VALUES (2, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', NULL)`,
            [
              actorUid || null, actorEmail || null, testRef, eventType, normalizedPhone,
              templateName, cfg.languageCode || 'en', cfg.graphApiVersion, JSON.stringify(metaPayload)
            ]
          );

      if (Number(claimRes?.affectedRows || 0) === 0) {
        return {
          ok: false,
          statusCode: 409,
          code: 'QA_DUPLICATE_IN_FLIGHT_OR_SENT',
          message: `Duplicate QA WhatsApp dispatch blocked for reference '${testRef}'.`,
          test_reference: testRef
        };
      }
    }
  } catch (claimErr) {
    return {
      ok: false,
      statusCode: 503,
      code: 'QA_CLAIM_UNAVAILABLE',
      message: 'Unable to acquire durable QA claim before Meta API dispatch.',
      error: claimErr.message
    };
  }

  const finalizeQaLog = async ({ status, metaMessageId = null, errorMessage = null }) => {
    if (!qaHasTable) return;
    try {
      if (qaHasClaimCols) {
        if (status === 'queued') {
          await pool.execute(
            `UPDATE whatsapp_qa_test_logs
             SET
               status = CASE WHEN status IN ('sending', 'acceptance_uncertain') THEN 'queued' ELSE status END,
               meta_message_id = COALESCE(meta_message_id, ?),
               error_message = CASE WHEN status IN ('sending', 'acceptance_uncertain') THEN NULL ELSE error_message END,
               lease_expires_at = NULL,
               updated_at = NOW()
             WHERE test_reference = ? AND claim_token = ?`,
            [metaMessageId, testRef, qaClaimToken]
          );
        } else {
          await pool.execute(
            `UPDATE whatsapp_qa_test_logs
             SET
               status = CASE WHEN status = 'sending' THEN ? ELSE status END,
               error_message = CASE WHEN status = 'sending' THEN ? ELSE error_message END,
               lease_expires_at = NULL,
               updated_at = NOW()
             WHERE test_reference = ? AND claim_token = ?`,
            [status, errorMessage, testRef, qaClaimToken]
          );
        }
      } else {
        await pool.execute(
          `UPDATE whatsapp_qa_test_logs
           SET status = CASE WHEN status IN ('sending', 'acceptance_uncertain') THEN ? ELSE status END,
               meta_message_id = COALESCE(meta_message_id, ?),
               error_message = ?,
               updated_at = NOW()
           WHERE test_reference = ? AND status IN ('sending', 'acceptance_uncertain')`,
          [status, metaMessageId, errorMessage, testRef]
        );
      }
    } catch (logErr) {
      console.warn('[WhatsApp QA Log Warning]', logErr.message);
    }
  };

  try {
    const apiRes = await callMetaCloudApi(metaPayload, cfg);
    const metaMessageId = typeof apiRes?.body?.messages?.[0]?.id === 'string'
      ? apiRes.body.messages[0].id.trim()
      : '';
    if (!metaMessageId) {
      const missingIdErr = new Error('Meta Cloud API returned HTTP 2xx without messages[0].id');
      missingIdErr.isDefiniteRejection = false;
      missingIdErr.isAmbiguousAcceptance = true;
      throw missingIdErr;
    }
    await finalizeQaLog({ status: 'queued', metaMessageId });
    return {
      ok: true,
      statusCode: 200,
      data: {
        status: 'queued',
        accepted_by_meta: true,
        delivery_confirmed: false,
        test_reference: testRef,
        event_type: eventType,
        template_name: templateName,
        template_language: cfg.languageCode || 'en',
        graph_api_version: cfg.graphApiVersion,
        meta_message_id: metaMessageId,
        correlation_id: qaCorrelationId,
        masked_recipient: `${normalizedPhone.slice(0, 4)}****${normalizedPhone.slice(-2)}`
      }
    };
  } catch (err) {
    const isDefiniteRejection = Boolean(
      err && err.isDefiniteRejection === true && err.isAmbiguousAcceptance !== true
    ) || (Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 500 && err?.isAmbiguousAcceptance !== true);
    const qaStatus = isDefiniteRejection ? 'failed_definite' : 'acceptance_uncertain';
    await finalizeQaLog({ status: qaStatus, errorMessage: err.message });
    return {
      ok: false,
      statusCode: isDefiniteRejection ? 400 : 502,
      code: isDefiniteRejection ? 'QA_META_REJECTED' : 'QA_META_ACCEPTANCE_UNCERTAIN',
      status: qaStatus,
      accepted_by_meta: isDefiniteRejection ? false : 'uncertain',
      retry_allowed: isDefiniteRejection,
      correlation_id: qaCorrelationId,
      message: err.message,
      test_reference: testRef
    };
  }
}

/**
 * Safe non-secret readiness summary for /api/health (booleans only, never exposes tokens, IDs, or PII).
 */
function describeReadiness(storeId = 2) {
  const cfg = getConfig(storeId);
  return {
    enabled: cfg.isEnabled,
    template_approval_status: cfg.approvalStatus,
    credentials_configured: cfg.hasCredentials,
    waba_id_configured: Boolean(cfg.wabaId),
    webhook_verify_configured: Boolean(cfg.webhookVerifyToken),
    app_secret_configured: Boolean(cfg.appSecret),
    graph_api_version: cfg.graphApiVersion,
    sending_active: cfg.isSendingActive,
    activation_state: cfg.activationState,
    ...(parseInt(storeId, 10) === 2 ? {
      feedback_enabled: Boolean(cfg.isFeedbackEnabled),
      test_mode_enabled: Boolean(cfg.testModeEnabled),
      activation_cutoff_configured: Boolean(cfg.activationCutoffConfigured),
      activation_cutoff_valid: Boolean(cfg.activationCutoffValid),
      activation_cutoff_at: cfg.activationCutoffAt || null,
      events: cfg.eventActivation
    } : {})
  };
}

module.exports = {
  DEFAULT_GRAPH_API_VERSION,
  SUPPORTED_GRAPH_API_VERSIONS,
  EVENT_TYPES,
  STATUS_RANK,
  VALID_WEBHOOK_STATUSES,
  resolveGraphApiVersion,
  getConfig,
  isSendingActive,
  describeReadiness,
  parseStrictUtcCutoffTimestamp,
  checkStore2ActivationCutoff,
  setMetaApiTransportForTest,
  resolveWhatsAppRecipientPhone,
  resolveOrderProductSummary,
  resolveStore2ValidatedTracking,
  checkStore2FulfillmentStageFreshness,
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
  clearWebhookEventCache,
  clearNotificationSchemaCache,
  dispatchInternalQaTestMessage
};
