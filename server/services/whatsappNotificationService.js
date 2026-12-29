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
function getMaxDefiniteRetryAttempts() {
  return Math.min(
    5,
    Math.max(1, parseInt(process.env.MARSHANS_WHATSAPP_MAX_RETRY_ATTEMPTS || '3', 10) || 3)
  );
}

const COD_PAYMENT_METHODS = new Set(['COD', 'CASH ON DELIVERY', 'CASH_ON_DELIVERY']);
function isCodPaymentMethod(paymentMethod) {
  return COD_PAYMENT_METHODS.has(String(paymentMethod || '').trim().toUpperCase());
}

const ACCEPTED_RETAIL_COD_STAGES = new Set([
  'CONFIRMED',
  'ORDER CONFIRMED',
  'PROCESSING',
  'PREPARING',
  'QUALITY CHECK',
  'QUALITY_CHECK',
  'READY',
  'READY_TO_SHIP',
  'PACKED'
]);
const ACCEPTED_CF_COD_STAGES = new Set([
  'ORDER_PLACED',
  '3D_PRINTING',
  'POST_PROCESSING',
  'NAMEPLATE_FABRICATION',
  'QUALITY_CHECK',
  'READY_TO_SHIP'
]);
const DISALLOWED_CONFIRMATION_STAGES = new Set([
  'FAILED',
  'PAYMENT_FAILED',
  'CANCELLED',
  'CANCELED',
  'RETURNED',
  'REFUNDED',
  'EXPIRED',
  'ABANDONED',
  'SHIPPED',
  'IN_TRANSIT',
  'IN TRANSIT',
  'OUT_FOR_DELIVERY',
  'OUT FOR DELIVERY',
  'DELIVERED',
  'RTO_INITIATED',
  'RTO INITIATED',
  'RTO_DELIVERED',
  'RTO DELIVERED'
]);
const SHIPPED_PRIMARY_STAGES = new Set(['SHIPPED', 'IN_TRANSIT', 'IN TRANSIT']);
const OFD_DISALLOWED_PRIMARY_STAGES = new Set([
  'NEW',
  'PENDING',
  'PENDING_PAYMENT',
  'PAYMENT_PENDING',
  'DRAFT',
  'CONFIRMED',
  'ORDER CONFIRMED',
  'PROCESSING',
  'PREPARING',
  'QUALITY CHECK',
  'QUALITY_CHECK',
  'ORDER_PLACED',
  '3D_PRINTING',
  'POST_PROCESSING',
  'NAMEPLATE_FABRICATION',
  'READY',
  'READY_TO_SHIP',
  'PACKED',
  'AWB_ASSIGNED',
  'LABEL_GENERATED',
  'PICKUP_SCHEDULED',
  'DELIVERED',
  'CANCELLED',
  'CANCELED',
  'RETURNED',
  'REFUNDED',
  'RTO_INITIATED',
  'RTO INITIATED',
  'RTO_DELIVERED',
  'RTO DELIVERED',
  'FAILED'
]);

// Valid status transitions (failed may follow queued/sent/acceptance_uncertain/sending, never overwrite delivered/read)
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
const carrierSuppliedOfdPayloads = new WeakSet();

/**
 * Marks an OFD extraData payload object as having originated from a verified carrier webhook or persisted carrier record.
 */
function markCarrierOfdPayload(extraData) {
  if (extraData && typeof extraData === 'object') {
    carrierSuppliedOfdPayloads.add(extraData);
  }
  return extraData;
}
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

async function checkTableExists({ throwOnError = false } = {}) {
  if (tableChecked && tableExists) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' LIMIT 1"
    );
    tableExists = Array.isArray(rows) && rows.some((r) => String(r.TABLE_NAME || '').toLowerCase() === 'whatsapp_notification_logs');
    if (tableExists) tableChecked = true;
    return tableExists;
  } catch (err) {
    if (throwOnError) throw err;
    return false;
  }
}

async function checkClaimColumnsExist({ throwOnError = false } = {}) {
  if (claimColsChecked && claimColsExist) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
    );
    const names = new Set((rows || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
    claimColsExist = names.has('claim_token') && names.has('correlation_id') && names.has('lease_expires_at');
    if (claimColsExist) claimColsChecked = true;
    return claimColsExist;
  } catch (err) {
    if (throwOnError) throw err;
    return false;
  }
}

async function checkQaClaimColumnsExist({ throwOnError = false } = {}) {
  if (qaClaimColsChecked && qaClaimColsExist) return true;
  try {
    const [rows] = await pool.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
    );
    const names = new Set((rows || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
    qaClaimColsExist = names.has('claim_token') && names.has('correlation_id') && names.has('lease_expires_at');
    if (qaClaimColsExist) qaClaimColsChecked = true;
    return qaClaimColsExist;
  } catch (err) {
    if (throwOnError) throw err;
    return false;
  }
}

async function checkSpecificTableExists(tableName) {
  const [rows] = await pool.execute(
    'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1',
    [tableName]
  );
  const target = String(tableName || '').toLowerCase();
  return Array.isArray(rows) && rows.some((r) => String(r?.TABLE_NAME || '').toLowerCase() === target);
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
  const payloadJson = payload ? JSON.stringify(payload) : null;
  const isCfFlag = isCustomForge ? 1 : 0;

  try {
    const hasTable = await checkTableExists({ throwOnError: true });
    if (!hasTable) {
      return {
        claimed: false,
        reason: 'NOTIFICATION_JOURNAL_UNAVAILABLE',
        existingStatus: 'error',
        error: 'Notification journal table (whatsapp_notification_logs) is unavailable; refusing unguarded send.'
      };
    }

    const hasClaimCols = await checkClaimColumnsExist({ throwOnError: true });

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

    // 2. Row already exists (e.g. 'scheduled' feedback, 'gated', 'skipped', or bounded 'failed_definite').
    // Atomically transition ONLY claimable non-accepted states with meta_message_id IS NULL into 'sending'.
    const maxRetryAttempts = getMaxDefiniteRetryAttempts();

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
           AND (
             status IN ('scheduled', 'gated', 'skipped')
             OR (status IN ('failed_definite', 'rejected') AND COALESCE(attempts, 0) < ?)
           )
           AND COALESCE(error_message, '') NOT LIKE 'EVENT_DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_MISSING:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_INVALID:%'
           AND COALESCE(error_message, '') NOT LIKE 'WhatsApp notifications are inactive%'
           AND meta_message_id IS NULL`,
        [
          recipientPhone, customerName, templateName, templateLanguage, templateStatus, payloadJson,
          claimToken, correlationId, CLAIM_LEASE_SECONDS,
          storeId, eventType, orderId, isCfFlag, maxRetryAttempts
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
           AND (
             status IN ('scheduled', 'gated', 'skipped')
             OR (status IN ('failed_definite', 'rejected') AND COALESCE(attempts, 0) < ?)
           )
           AND COALESCE(error_message, '') NOT LIKE 'EVENT_DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'DISABLED:%'
           AND COALESCE(error_message, '') NOT LIKE 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_MISSING:%'
           AND COALESCE(error_message, '') NOT LIKE 'ACTIVATION_CUTOFF_INVALID:%'
           AND COALESCE(error_message, '') NOT LIKE 'WhatsApp notifications are inactive%'
           AND meta_message_id IS NULL`,
        [
          recipientPhone, customerName, templateName, templateLanguage, templateStatus, payloadJson,
          storeId, eventType, orderId, isCfFlag, maxRetryAttempts
        ]
      );
    }

    if (Number(updRes?.affectedRows || 0) === 1) {
      return { claimed: true, hasClaimCols, claimToken, correlationId };
    }

    // 3. Could not claim — inspect authoritative row state cleanly
    const [existingRows] = await pool.execute(
      hasClaimCols
        ? `SELECT id, status, meta_message_id, correlation_id, lease_expires_at, attempts
           FROM whatsapp_notification_logs
           WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           LIMIT 1`
        : `SELECT id, status, meta_message_id, created_at, attempts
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

    if ((existingStatus === 'failed_definite' || existingStatus === 'rejected') && Number(existing?.attempts || 0) >= maxRetryAttempts) {
      return { claimed: false, reason: 'CLAIM_RETRY_EXHAUSTED', existingStatus, existing };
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
 * Refreshes recipient_phone, customer_name, and payload in whatsapp_notification_logs
 * under the still-exclusive active claim BEFORE calling Meta transport.
 */
async function syncClaimedNotificationPayload({
  storeId,
  orderId,
  isCustomForge,
  eventType,
  claimToken,
  hasClaimCols,
  recipientPhone,
  customerName,
  payload
}) {
  const hasTable = await checkTableExists({ throwOnError: true });
  if (!hasTable) {
    return { ok: false, lostClaim: true, reason: 'NOTIFICATION_JOURNAL_UNAVAILABLE' };
  }

  const isCfFlag = isCustomForge ? 1 : 0;
  const payloadJson = JSON.stringify(payload || null);
  const [updRes] = hasClaimCols && claimToken
    ? await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET
           recipient_phone = ?,
           customer_name = ?,
           payload = ?,
           updated_at = NOW()
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           AND status = 'sending' AND claim_token = ?
           AND (lease_expires_at IS NULL OR lease_expires_at > NOW())`,
        [recipientPhone, customerName, payloadJson, storeId, eventType, orderId, isCfFlag, claimToken]
      )
    : await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET
           recipient_phone = ?,
           customer_name = ?,
           payload = ?,
           updated_at = NOW()
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
           AND status = 'sending'`,
        [recipientPhone, customerName, payloadJson, storeId, eventType, orderId, isCfFlag]
      );

  if (Number(updRes?.affectedRows || 0) === 1) {
    return { ok: true };
  }

  const [verifyRows] = await pool.execute(
    hasClaimCols && claimToken
      ? `SELECT id, status, recipient_phone, customer_name, payload, claim_token, lease_expires_at
         FROM whatsapp_notification_logs
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
         LIMIT 1`
      : `SELECT id, status, recipient_phone, customer_name, payload
         FROM whatsapp_notification_logs
         WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
         LIMIT 1`,
    [storeId, eventType, orderId, isCfFlag]
  );

  const cur = verifyRows?.[0] || null;
  if (!cur || String(cur.status || '').trim().toLowerCase() !== 'sending') {
    return { ok: false, lostClaim: true, existingStatus: cur?.status || null, reason: 'PRE_SEND_CLAIM_LOST' };
  }
  if (hasClaimCols && claimToken) {
    if (String(cur.claim_token || '') !== String(claimToken)) {
      return { ok: false, lostClaim: true, existingStatus: cur.status, reason: 'PRE_SEND_CLAIM_LOST' };
    }
    if (cur.lease_expires_at && new Date(cur.lease_expires_at).getTime() <= Date.now()) {
      return { ok: false, lostClaim: true, existingStatus: cur.status, reason: 'PRE_SEND_CLAIM_LEASE_EXPIRED' };
    }
  }

  const dbPayloadStr = typeof cur.payload === 'string' ? cur.payload : JSON.stringify(cur.payload ?? null);
  const matches = String(cur.recipient_phone || '') === String(recipientPhone || '') &&
    String(cur.customer_name || '') === String(customerName || '') &&
    dbPayloadStr === payloadJson;
  if (matches) {
    return { ok: true };
  }

  return { ok: false, lostClaim: false, reason: 'POST_CLAIM_JOURNAL_SYNC_MISMATCH' };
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
async function hasEventBeenRecorded(storeId, eventType, orderId, isCustomForge, { throwOnError = false } = {}) {
  const hasTable = await checkTableExists({ throwOnError });
  if (!hasTable) return false;

  try {
    const [rows] = await pool.execute(
      `SELECT id, status, meta_message_id, error_message, attempts, created_at
       FROM whatsapp_notification_logs
       WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?
       LIMIT 1`,
      [storeId, eventType, orderId, isCustomForge ? 1 : 0]
    );
    return rows && rows.length > 0 ? rows[0] : false;
  } catch (err) {
    if (throwOnError) throw err;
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
        const isCod = isCodPaymentMethod(order.payment_method) && String(order.payment_status || '').toLowerCase() !== 'paid';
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
        const deliveryDateRaw = extraData.delivery_date || order?.delivered_at || null;
        const deliveryDate = formatDeliveryDateValue(deliveryDateRaw);
        if (!deliveryDate) {
          throw new Error('DELIVERY_DATE_UNAVAILABLE: Authoritative delivery date is missing.');
        }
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
      const isCod = isCodPaymentMethod(order?.payment_method) && String(order?.payment_status || '').toLowerCase() !== 'paid';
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
      const expectedDeliveryRaw = resolveOutForDeliveryEta({ order, extraData });
      if (!expectedDeliveryRaw && !internalQaSyntheticOrders.has(order)) {
        throw new Error('OFD_ETA_MISSING: Authoritative courier expected delivery ETA is missing.');
      }
      const expectedDelivery = sanitizeTemplateParam(
        expectedDeliveryRaw || 'Today (QA)',
        'Today (QA)',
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
      const deliveryDateRaw = extraData.delivery_date || order?.delivered_at || null;
      const deliveryDate = formatDeliveryDateValue(deliveryDateRaw);
      if (!deliveryDate && !internalQaSyntheticOrders.has(order)) {
        throw new Error('DELIVERY_DATE_UNAVAILABLE: Authoritative delivery date is missing.');
      }
      return [
        { type: 'text', text: customerName },
        { type: 'text', text: orderNumber },
        { type: 'text', text: productSummary },
        { type: 'text', text: sanitizeTemplateParam(deliveryDate || 'Today (QA)', 'Today (QA)', 80) }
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
 * Resolves and strictly validates tracking identifier + URL from trusted shipment data.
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
 * Formats a verified completion timestamp cleanly in Asia/Kolkata without ever fabricating current Date().
 */
function formatDeliveryDateValue(rawDate) {
  if (rawDate === undefined || rawDate === null || rawDate === '' || typeof rawDate === 'boolean') {
    return null;
  }
  if (rawDate instanceof Date) {
    if (Number.isNaN(rawDate.getTime())) return null;
    return rawDate.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Kolkata'
    });
  }
  if (typeof rawDate === 'number') {
    if (!Number.isFinite(rawDate) || rawDate <= 0) return null;
    const ms = rawDate < 1e12 ? rawDate * 1000 : rawDate;
    return new Date(ms).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Kolkata'
    });
  }
  const str = String(rawDate).trim();
  if (!str) return null;
  const lower = str.toLowerCase();
  if (TRACKING_PLACEHOLDER_VALUES.has(lower) || lower === 'today') return null;
  if (/^\d{10}$/.test(str)) {
    return new Date(Number(str) * 1000).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Kolkata'
    });
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Kolkata'
    });
  }
  return null;
}

/**
 * Resolves authoritative carrier OFD ETA strictly from persisted DB carrier fields or carrier-authenticated webhook payloads.
 * Rejects unverified caller hints, pickup_scheduled_date, placeholders, and 'Today'.
 */
function resolveOutForDeliveryEta({ order = null, matchedParcel = null, extraData = {} } = {}) {
  const isCarrierMarked = Boolean(extraData && carrierSuppliedOfdPayloads.has(extraData));
  const pickupDate = order?.pickup_scheduled_date ? String(order.pickup_scheduled_date).trim() : '';
  const hasExplicitPersistedEtd = Boolean(
    (matchedParcel?.etd && String(matchedParcel.etd).trim()) ||
    (order?.etd && String(order.etd).trim()) ||
    (isCarrierMarked && extraData?.etd && String(extraData.etd).trim())
  );
  const candidates = [
    matchedParcel?.etd,
    order?.etd,
    ...(isCarrierMarked ? [extraData?.etd, extraData?.expected_delivery] : [])
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null) continue;
    const str = String(raw).trim();
    if (!str) continue;
    const lower = str.toLowerCase();
    if (TRACKING_PLACEHOLDER_VALUES.has(lower) || lower === 'today') continue;
    if (pickupDate && str === pickupDate && !hasExplicitPersistedEtd) continue;
    return str;
  }
  return null;
}

/**
 * Looks up persisted carrier ETD from shiprocket_webhook_events if absent on order/parcel rows.
 */
async function lookupPersistedCarrierOfdEta({ storeId, orderNumber, awbCode }) {
  try {
    const hasWhTable = await checkSpecificTableExists('shiprocket_webhook_events');
    if (!hasWhTable) return null;
    const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
    const cleanOrd = String(orderNumber || '').trim();
    const cleanAwb = String(awbCode || '').trim();
    if (!cleanOrd && !cleanAwb) return null;
    const [rows] = await pool.execute(
      `SELECT payload_json FROM shiprocket_webhook_events
       WHERE store_id = ? AND (awb_code = ? OR channel_order_id = ?)
       ORDER BY id DESC LIMIT 10`,
      [sId, cleanAwb || '__NONE__', cleanOrd || '__NONE__']
    );
    for (const r of rows || []) {
      const payload = typeof r.payload_json === 'string'
        ? (() => { try { return JSON.parse(r.payload_json); } catch (_) { return null; } })()
        : (r.payload_json && typeof r.payload_json === 'object' ? r.payload_json : null);
      const etd = payload?.etd || payload?.data?.etd || null;
      if (etd && String(etd).trim()) {
        const lower = String(etd).trim().toLowerCase();
        if (!TRACKING_PLACEHOLDER_VALUES.has(lower) && lower !== 'today') {
          return String(etd).trim();
        }
      }
    }
    return null;
  } catch (err) {
    if (err?.code === 'ER_NO_SUCH_TABLE') return null;
    throw err;
  }
}

/**
 * Resolves an authoritative actual delivery completion timestamp from carrier event, parcel/order delivered_at,
 * or append-only delivery status history rows. Never falls back to generic updated_at or current time.
 */
async function resolveAuthoritativeDeliveryTimestamp({
  storeId,
  authOrder,
  numOrderId,
  isCustomForge = false,
  extraData = {},
  shipmentsInfo = null
}) {
  if (extraData?.delivery_date) return extraData.delivery_date;

  if (shipmentsInfo?.activeParcels?.length > 0) {
    const tsList = shipmentsInfo.activeParcels
      .map((p) => p?.delivered_at)
      .filter(Boolean)
      .map((d) => ({ raw: d, ms: parseOrderTimestampMs(d) }))
      .filter((x) => x.ms !== null)
      .sort((a, b) => b.ms - a.ms);
    if (tsList[0]) return tsList[0].raw;
  }

  if (authOrder?.delivered_at) return authOrder.delivered_at;

  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (!isNaN(numOrderId) && numOrderId > 0) {
    try {
      const histSql = isCustomForge
        ? `SELECT created_at FROM custom_forge_order_status_history
           WHERE order_id = ? AND UPPER(new_status) = 'DELIVERED'
           ORDER BY created_at DESC, id DESC LIMIT 1`
        : `SELECT created_at FROM order_status_history
           WHERE order_id = ? AND UPPER(status) = 'DELIVERED'
           ORDER BY created_at DESC, id DESC LIMIT 1`;
      const [histRows] = await pool.execute(histSql, [numOrderId]);
      if (histRows?.[0]?.created_at) return histRows[0].created_at;
    } catch (histErr) {
      if (histErr?.code !== 'ER_NO_SUCH_TABLE') throw histErr;
    }

    try {
      const hasWhTable = await checkSpecificTableExists('shiprocket_webhook_events');
      if (hasWhTable) {
        const cleanOrd = String(authOrder?.order_number || '').trim();
        const cleanAwb = String(authOrder?.awb_code || authOrder?.tracking_no || '').trim();
        const [whRows] = await pool.execute(
          `SELECT event_timestamp, payload_json, received_at FROM shiprocket_webhook_events
           WHERE store_id = ? AND (channel_order_id = ? OR awb_code = ?)
             AND UPPER(COALESCE(current_status, '')) LIKE '%DELIVERED%'
           ORDER BY id DESC LIMIT 1`,
          [sId, cleanOrd || '__NONE__', cleanAwb || '__NONE__']
        );
        if (whRows?.[0]) {
          const p = typeof whRows[0].payload_json === 'string'
            ? (() => { try { return JSON.parse(whRows[0].payload_json); } catch (_) { return null; } })()
            : whRows[0].payload_json;
          const ts = p?.current_timestamp || p?.delivered_date || p?.delivered_at || p?.timestamp || whRows[0].event_timestamp || whRows[0].received_at;
          if (ts) return ts;
        }
      }
    } catch (whErr) {
      if (whErr?.code !== 'ER_NO_SUCH_TABLE') throw whErr;
    }
  }

  return null;
}

/**
 * Loads the authoritative DB order row strictly scoped by (id, store_id).
 * Never silently falls back to caller-provided snapshots on DB error or missing/cross-store rows.
 */
async function loadAuthoritativeOrderForDispatch({ storeId, order, orderId, isCustomForge = false }) {
  if (internalQaSyntheticOrders.has(order)) {
    return { found: true, synthetic: true, order };
  }
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const numId = parseInt(orderId || order?.id, 10);
  if (isNaN(numId) || numId <= 0) {
    return {
      found: false,
      reason: 'ORDER_ID_MISSING',
      message: 'Valid numeric order ID is required for authoritative WhatsApp verification.'
    };
  }

  const table = isCustomForge ? 'custom_forge_orders' : 'orders';
  try {
    const [rows] = await pool.execute(
      `SELECT *, UNIX_TIMESTAMP(created_at) AS created_at_epoch_sec FROM ${table} WHERE store_id = ? AND id = ? LIMIT 1`,
      [sId, numId]
    );
    if (!Array.isArray(rows) || !rows[0]) {
      return {
        found: false,
        reason: 'ORDER_NOT_FOUND_OR_STORE_MISMATCH',
        message: `Order ${numId} was not found under Store ${sId}.`
      };
    }
    const dbRow = rows[0];
    const itemsFallback = !dbRow.items && Array.isArray(order?.items) ? order.items : dbRow.items;
    const mergedOrder = {
      ...dbRow,
      items: itemsFallback,
      store_id: sId
    };
    return { found: true, synthetic: false, order: mergedOrder };
  } catch (err) {
    return {
      found: false,
      error: true,
      reason: 'AUTHORITATIVE_ORDER_LOOKUP_FAILED',
      message: `Authoritative order lookup failed for ${table}#${numId}: ${err.message}`
    };
  }
}

/**
 * Verifies authoritative payment capture (for prepaid) or confirmed order acceptance (for COD) before confirmation dispatch.
 */
async function verifyConfirmationOrderEligibility({ storeId, authOrder, isCustomForge = false }) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (!authOrder || typeof authOrder !== 'object') {
    return { eligible: false, reason: 'ORDER_DATA_MISSING', message: 'Authoritative order record missing.' };
  }

  const primaryStage = String(
    isCustomForge
      ? (authOrder.production_status ?? authOrder.fulfillment_status ?? '')
      : (authOrder.fulfillment_status ?? authOrder.production_status ?? '')
  ).trim().toUpperCase();
  if (DISALLOWED_CONFIRMATION_STAGES.has(primaryStage)) {
    return {
      eligible: false,
      reason: 'FULFILLMENT_STAGE_STALE',
      stage: primaryStage,
      message: `Order is already in stage '${primaryStage}'; confirmation withheld.`
    };
  }

  const paymentStatus = String(authOrder.payment_status || '').trim().toLowerCase();
  const isCod = isCodPaymentMethod(authOrder.payment_method);

  if (!isCod) {
    if (paymentStatus !== 'paid') {
      return {
        eligible: false,
        reason: 'PAYMENT_NOT_PAID',
        message: `Prepaid order payment status is '${paymentStatus || 'unknown'}'; confirmation withheld.`
      };
    }
    if (internalQaSyntheticOrders.has(authOrder)) {
      return { eligible: true, mode: 'qa_synthetic' };
    }
    const payTable = isCustomForge ? 'custom_forge_payments' : 'payments';
    try {
      const [payRows] = await pool.execute(
        `SELECT id, order_id, status, gateway_payment_id, amount FROM ${payTable} WHERE order_id = ? ORDER BY id DESC LIMIT 10`,
        [authOrder.id]
      );
      const list = Array.isArray(payRows) ? payRows : [];
      const captured = list.some(
        (p) =>
          String(p?.status || '').trim().toLowerCase() === 'captured' &&
          String(p?.gateway_payment_id || '').trim() !== '' &&
          Number(p?.amount || 0) > 0
      );
      if (!captured) {
        return {
          eligible: false,
          reason: 'PAYMENT_NOT_CAPTURED',
          message: `No verified captured payment record found in ${payTable} for order ${authOrder.order_number || authOrder.id}.`
        };
      }
      return { eligible: true, mode: 'prepaid_captured' };
    } catch (payErr) {
      return {
        eligible: false,
        error: true,
        reason: 'PAYMENT_VERIFICATION_UNAVAILABLE',
        message: `Authoritative payment verification failed: ${payErr.message}`
      };
    }
  }

  // COD confirmation gate: payment may stay pending/due, but order MUST be genuinely accepted/confirmed COD
  if (['failed', 'cancelled', 'canceled', 'refunded', 'expired', 'void', 'abandoned'].includes(paymentStatus)) {
    return {
      eligible: false,
      reason: 'PAYMENT_NOT_PAID',
      message: `COD order has ineligible payment status '${paymentStatus}'.`
    };
  }
  if (sId === 2 && String(process.env.MARSHANS_COD_ENABLED || '').trim().toLowerCase() === 'false') {
    return { eligible: false, reason: 'COD_NOT_CONFIRMED', message: 'Store 2 COD is disabled.' };
  }
  if (isCustomForge && sId === 2 && String(process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED || '').trim().toLowerCase() === 'false') {
    return { eligible: false, reason: 'COD_NOT_CONFIRMED', message: 'Custom Forge COD is disabled.' };
  }
  if (authOrder.cod_confirmed === 0 || authOrder.cod_confirmed === false || String(authOrder.cod_status || '').trim().toLowerCase() === 'unconfirmed') {
    return { eligible: false, reason: 'COD_NOT_CONFIRMED', message: 'COD order is not confirmed.' };
  }

  if (isCustomForge) {
    if (!ACCEPTED_CF_COD_STAGES.has(primaryStage)) {
      return {
        eligible: false,
        reason: 'COD_NOT_CONFIRMED',
        stage: primaryStage || 'EMPTY',
        message: `Custom Forge COD order stage '${primaryStage || 'blank'}' is not confirmed.`
      };
    }
    if (primaryStage === 'ORDER_PLACED' && !internalQaSyntheticOrders.has(authOrder)) {
      try {
        if (await checkSpecificTableExists('custom_forge_order_status_history')) {
          const [histRows] = await pool.execute(
            `SELECT id, new_status, note FROM custom_forge_order_status_history
             WHERE order_id = ?
               AND (UPPER(COALESCE(note, '')) LIKE '%COD%'
                    OR UPPER(COALESCE(note, '')) LIKE '%ORDER_ACKNOWLEDGED%'
                    OR LOWER(COALESCE(new_status, '')) <> 'order_placed')
             LIMIT 1`,
            [authOrder.id]
          );
          if (!Array.isArray(histRows) || histRows.length === 0) {
            return {
              eligible: false,
              reason: 'COD_NOT_CONFIRMED',
              stage: primaryStage,
              message: `Custom Forge COD order ${authOrder.order_number || authOrder.id} lacks COD acceptance confirmation.`
            };
          }
        }
      } catch (histErr) {
        return {
          eligible: false,
          error: true,
          reason: 'PAYMENT_VERIFICATION_UNAVAILABLE',
          message: `Failed checking Custom Forge COD acceptance history: ${histErr.message}`
        };
      }
    }
    return { eligible: true, mode: 'cod_confirmed' };
  }

  if (!ACCEPTED_RETAIL_COD_STAGES.has(primaryStage)) {
    return {
      eligible: false,
      reason: 'COD_NOT_CONFIRMED',
      stage: primaryStage || 'EMPTY',
      message: `COD order stage '${primaryStage || 'blank'}' is unconfirmed/pending; confirmation withheld.`
    };
  }
  return { eligible: true, mode: 'cod_confirmed' };
}

/**
 * Loads owned fulfillment_shipments rows if Migration 027 table is present (fails closed on SQL errors).
 */
async function loadAuthoritativeShipmentsForOrder({ storeId, orderId, isCustomForge = false }) {
  const hasTable = await checkSpecificTableExists('fulfillment_shipments');
  if (!hasTable) {
    return { hasTable: false, rows: [], activeParcels: [] };
  }
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const numId = parseInt(orderId, 10);
  const [rows] = await pool.execute(
    `SELECT * FROM fulfillment_shipments
     WHERE store_id = ? AND order_id = ? AND is_custom_forge = ?
     ORDER BY parcel_index ASC, id ASC`,
    [sId, numId, isCustomForge ? 1 : 0]
  );
  const list = Array.isArray(rows) ? rows : [];
  const activeParcels = list.filter(
    (p) => !['CANCELLED', 'CANCELED', 'RTO_DELIVERED'].includes(String(p?.shipment_status || '').trim().toUpperCase())
  );
  return { hasTable: true, rows: list, activeParcels };
}

/**
 * Verifies the candidate tracking/AWB is not already bound to another order, Custom Forge order, or store.
 * Must run on BOTH Migration 027 unified owned-parcel paths (idx_fs_awb is non-unique) and legacy paths.
 */
async function checkAwbCollisionAcrossOrders({
  trackingNo,
  storeId,
  orderId,
  isCustomForge = false,
  hasShipmentsTable = false
}) {
  const cleanAwb = String(trackingNo || '').trim();
  if (!cleanAwb) {
    return {
      ok: false,
      reason: 'TRACKING_NO_MISSING',
      message: 'Tracking/AWB number is empty.'
    };
  }
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const numOrderId = parseInt(orderId, 10) || 0;
  const isCfFlag = isCustomForge ? 1 : 0;

  try {
    if (hasShipmentsTable) {
      const [fsOther] = await pool.execute(
        `SELECT store_id, order_id, is_custom_forge FROM fulfillment_shipments
         WHERE awb_code = ? AND NOT (store_id = ? AND order_id = ? AND is_custom_forge = ?)
         LIMIT 1`,
        [cleanAwb, sId, numOrderId, isCfFlag]
      );
      if (Array.isArray(fsOther) && fsOther.length > 0) {
        return {
          ok: false,
          reason: 'CROSS_ORDER_OR_STORE_AWB_CONFLICT',
          message: `AWB '${cleanAwb}' is already bound to another order/store shipment in fulfillment_shipments.`
        };
      }
    }

    const [ordOther] = await pool.execute(
      isCfFlag === 0
        ? `SELECT store_id, id FROM orders WHERE (awb_code = ? OR tracking_no = ?) AND NOT (store_id = ? AND id = ?) LIMIT 1`
        : `SELECT store_id, id FROM orders WHERE (awb_code = ? OR tracking_no = ?) LIMIT 1`,
      isCfFlag === 0 ? [cleanAwb, cleanAwb, sId, numOrderId] : [cleanAwb, cleanAwb]
    );
    if (Array.isArray(ordOther) && ordOther.length > 0) {
      return {
        ok: false,
        reason: 'CROSS_ORDER_OR_STORE_AWB_CONFLICT',
        message: `AWB '${cleanAwb}' collides with another retail order record.`
      };
    }

    try {
      const [cfOther] = await pool.execute(
        isCfFlag === 1
          ? `SELECT store_id, id FROM custom_forge_orders WHERE (awb_code = ? OR tracking_no = ?) AND NOT (store_id = ? AND id = ?) LIMIT 1`
          : `SELECT store_id, id FROM custom_forge_orders WHERE (awb_code = ? OR tracking_no = ?) LIMIT 1`,
        isCfFlag === 1 ? [cleanAwb, cleanAwb, sId, numOrderId] : [cleanAwb, cleanAwb]
      );
      if (Array.isArray(cfOther) && cfOther.length > 0) {
        return {
          ok: false,
          reason: 'CROSS_ORDER_OR_STORE_AWB_CONFLICT',
          message: `AWB '${cleanAwb}' collides with another Custom Forge order record.`
        };
      }
    } catch (cfErr) {
      if (cfErr?.code !== 'ER_NO_SUCH_TABLE') throw cfErr;
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: 'AWB_COLLISION_VERIFICATION_FAILED',
      message: `Failed verifying AWB uniqueness across orders: ${err.message}`
    };
  }
}

/**
 * Resolves and validates authoritative shipment tracking & courier identity before SHIPPING_UPDATE or OUT_FOR_DELIVERY.
 */
async function resolveAndVerifyDispatchTracking({
  storeId,
  order,
  isCustomForge = false,
  eventType,
  extraData = {},
  shipmentsInfo = { hasTable: false, rows: [], activeParcels: [] }
}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  const safeOrder = order && typeof order === 'object' ? order : {};
  const safeExtra = extraData && typeof extraData === 'object' ? extraData : {};
  const cleanOrderNumber = String(safeOrder.order_number || '').trim();

  const callerRawAwb = [safeExtra.tracking_no, safeExtra.awb_code, safeExtra.awb]
    .find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const callerShipId = safeExtra.shipment_id ?? safeExtra.shiprocket_shipment_id ?? null;

  // When Migration 027 parcels exist for this order, shipment ownership + parcel state are authoritative
  if (shipmentsInfo.rows && shipmentsInfo.rows.length > 0) {
    const eligibleParcelStates = eventType === EVENT_TYPES.OUT_FOR_DELIVERY
      ? new Set(['OUT_FOR_DELIVERY'])
      : new Set(['SHIPPED', 'IN_TRANSIT', 'IN TRANSIT']);

    const stageParcels = shipmentsInfo.activeParcels.filter((p) =>
      eligibleParcelStates.has(String(p?.shipment_status || '').trim().toUpperCase())
    );
    if (stageParcels.length === 0) {
      return {
        valid: false,
        reason: 'FULFILLMENT_STAGE_STALE',
        message: `No active owned parcel is currently in ${eventType === EVENT_TYPES.OUT_FOR_DELIVERY ? 'OUT_FOR_DELIVERY' : 'SHIPPED'} stage.`
      };
    }

    let matchedParcel = null;
    if (callerRawAwb !== undefined || callerShipId !== null) {
      const callerAwbStr = callerRawAwb !== undefined ? String(callerRawAwb).trim() : null;
      if (callerAwbStr !== null) {
        const awbSyntax = isValidStore2TrackingIdentifier(callerAwbStr, safeOrder);
        if (!awbSyntax.valid) return awbSyntax;
      }
      const candidates = stageParcels.filter((p) => {
        const awbOk = !callerAwbStr || String(p?.awb_code || '').trim() === callerAwbStr;
        const sidOk = !callerShipId || String(p?.shiprocket_shipment_id || '').trim() === String(callerShipId).trim();
        return awbOk && sidOk;
      });
      if (candidates.length !== 1) {
        return {
          valid: false,
          reason: candidates.length === 0 ? 'SHIPMENT_IDENTITY_MISMATCH' : 'AMBIGUOUS_SHIPMENT_PARCELS',
          message: candidates.length === 0
            ? 'Caller AWB or shipment ID does not match any active owned parcel in the required stage.'
            : 'Multiple eligible parcels matched; ambiguous shipment target blocked.'
        };
      }
      matchedParcel = candidates[0];
    } else if (stageParcels.length === 1) {
      matchedParcel = stageParcels[0];
    } else {
      return {
        valid: false,
        reason: 'AMBIGUOUS_SHIPMENT_PARCELS',
        message: `Order ${cleanOrderNumber} has ${stageParcels.length} eligible parcels; specific parcel AWB or shipment_id is required.`
      };
    }

    const parcelAwbCheck = isValidStore2TrackingIdentifier(matchedParcel.awb_code, safeOrder);
    if (!parcelAwbCheck.valid) return parcelAwbCheck;

    const authCourier = String(matchedParcel.courier_name || safeOrder.courier_name || safeOrder.courier || '').trim();
    const callerCourier = safeExtra.courier ? String(safeExtra.courier).trim() : '';
    if (authCourier && callerCourier && authCourier.toLowerCase() !== callerCourier.toLowerCase()) {
      return {
        valid: false,
        reason: 'SHIPMENT_COURIER_CONFLICT',
        message: `Caller courier '${callerCourier}' conflicts with persisted courier '${authCourier}'.`
      };
    }

    const trackingUrlCheck = resolveStore2ValidatedTracking({
      order: { ...safeOrder, awb_code: parcelAwbCheck.trackingNo, tracking_no: parcelAwbCheck.trackingNo },
      extraData: { ...safeExtra, tracking_no: parcelAwbCheck.trackingNo }
    });
    if (!trackingUrlCheck.valid) return trackingUrlCheck;

    const collisionCheck = await checkAwbCollisionAcrossOrders({
      trackingNo: trackingUrlCheck.trackingNo,
      storeId: sId,
      orderId: safeOrder.id,
      isCustomForge,
      hasShipmentsTable: shipmentsInfo.hasTable
    });
    if (!collisionCheck.ok) return collisionCheck;

    return {
      valid: true,
      trackingNo: trackingUrlCheck.trackingNo,
      trackingUrl: trackingUrlCheck.trackingUrl,
      courier: authCourier || callerCourier || 'Shiprocket Partner Courier',
      matchedParcel
    };
  }

  // Legacy path (no fulfillment_shipments rows for this order): require persisted order tracking linkage
  const persistedAwb = [safeOrder.awb_code, safeOrder.tracking_no]
    .find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  if (!persistedAwb) {
    return {
      valid: false,
      reason: 'LEGACY_TRACKING_NOT_PERSISTED',
      message: `Order ${cleanOrderNumber} has no persisted tracking/AWB in database.`
    };
  }
  const persistedCheck = isValidStore2TrackingIdentifier(persistedAwb, safeOrder);
  if (!persistedCheck.valid) return persistedCheck;

  if (callerRawAwb !== undefined) {
    const callerCheck = isValidStore2TrackingIdentifier(callerRawAwb, safeOrder);
    if (!callerCheck.valid) return callerCheck;
    if (callerCheck.trackingNo !== persistedCheck.trackingNo) {
      return {
        valid: false,
        reason: 'CONFLICTING_TRACKING_NO',
        message: `Caller tracking '${callerCheck.trackingNo}' conflicts with persisted order tracking '${persistedCheck.trackingNo}'.`
      };
    }
  }

  const persistedCourier = String(safeOrder.courier_name || safeOrder.courier || '').trim();
  const callerCourier = safeExtra.courier ? String(safeExtra.courier).trim() : '';
  if (persistedCourier && callerCourier && persistedCourier.toLowerCase() !== callerCourier.toLowerCase()) {
    return {
      valid: false,
      reason: 'SHIPMENT_COURIER_CONFLICT',
      message: `Caller courier '${callerCourier}' conflicts with persisted courier '${persistedCourier}'.`
    };
  }

  const collisionCheck = await checkAwbCollisionAcrossOrders({
    trackingNo: persistedCheck.trackingNo,
    storeId: sId,
    orderId: safeOrder.id,
    isCustomForge,
    hasShipmentsTable: shipmentsInfo.hasTable
  });
  if (!collisionCheck.ok) return collisionCheck;

  const legacyTracking = resolveStore2ValidatedTracking({
    order: safeOrder,
    extraData: { ...safeExtra, tracking_no: persistedCheck.trackingNo }
  });
  if (!legacyTracking.valid) return legacyTracking;

  return {
    valid: true,
    trackingNo: legacyTracking.trackingNo,
    trackingUrl: legacyTracking.trackingUrl,
    courier: persistedCourier || callerCourier || 'Shiprocket Partner Courier',
    matchedParcel: null
  };
}

/**
 * Verifies authoritative persisted stage & multi-parcel completeness across ALL 4 transactional events.
 * Never infers SHIPPED from AWB/pickup_scheduled and never allows DELIVERED when active parcels remain incomplete.
 */
async function checkStore2FulfillmentStageFreshness({
  eventType,
  order,
  orderId,
  storeId = 2,
  isCustomForge = false,
  shipmentsInfo = null
}) {
  const sId = parseInt(storeId, 10) === 1 ? 1 : 2;
  if (
    eventType !== EVENT_TYPES.ORDER_CONFIRMATION &&
    eventType !== EVENT_TYPES.SHIPPING_UPDATE &&
    eventType !== EVENT_TYPES.OUT_FOR_DELIVERY &&
    eventType !== EVENT_TYPES.ORDER_DELIVERED
  ) {
    return { fresh: true };
  }

  const primaryStage = String(
    isCustomForge
      ? (order?.production_status ?? order?.fulfillment_status ?? '')
      : (order?.fulfillment_status ?? order?.production_status ?? '')
  ).trim().toUpperCase();
  const srStatus = String(order?.shiprocket_status || '').trim().toUpperCase();

  if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
    for (const raw of [primaryStage, srStatus]) {
      if (raw && LATER_OR_TERMINAL_FULFILLMENT_FOR_CONFIRMATION.has(raw)) {
        return {
          fresh: false,
          reason: 'FULFILLMENT_STAGE_STALE',
          stage: raw,
          message: `Order has already progressed to stage '${raw}'; ${eventType} notification suppressed.`
        };
      }
    }
    const createdAtEpochSec = Number(order?.created_at_epoch_sec);
    const createdAtMs = Number.isFinite(createdAtEpochSec) && createdAtEpochSec > 0
      ? createdAtEpochSec * 1000
      : parseOrderTimestampMs(order?.created_at);
    if (createdAtMs !== null) {
      const maxAgeHoursEnv = sId === 1
        ? process.env.CHIPAKK_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS
        : process.env.MARSHANS_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS;
      const maxAgeHours = Math.max(1, parseInt(maxAgeHoursEnv || '24', 10) || 24);
      if ((Date.now() - createdAtMs) > maxAgeHours * 3600 * 1000) {
        return {
          fresh: false,
          reason: 'HISTORICAL_ORDER_TOO_OLD',
          stage: 'HISTORICAL_AGE_EXCEEDED',
          message: `Order created over ${maxAgeHours}h ago; unlogged historical order confirmation will not replay automatically.`
        };
      }
    }
  } else if (eventType === EVENT_TYPES.SHIPPING_UPDATE) {
    if (!SHIPPED_PRIMARY_STAGES.has(primaryStage)) {
      return {
        fresh: false,
        reason: LATER_OR_TERMINAL_FULFILLMENT_FOR_SHIPPING.has(primaryStage) ? 'FULFILLMENT_STAGE_STALE' : 'FULFILLMENT_STAGE_NOT_SHIPPED',
        stage: primaryStage || 'EMPTY',
        message: `Order stage '${primaryStage || 'blank'}' is not SHIPPED; shipping_update withheld.`
      };
    }
    if (srStatus && !SHIPPED_PRIMARY_STAGES.has(srStatus)) {
      return {
        fresh: false,
        reason: LATER_OR_TERMINAL_FULFILLMENT_FOR_SHIPPING.has(srStatus) ? 'FULFILLMENT_STAGE_STALE' : 'FULFILLMENT_STAGE_NOT_SHIPPED',
        stage: srStatus,
        message: `Order shiprocket_status '${srStatus}' is not SHIPPED/IN_TRANSIT; shipping_update withheld.`
      };
    }
    if (shipmentsInfo?.rows?.length > 0) {
      const anyShippedParcel = shipmentsInfo.activeParcels.some((p) =>
        SHIPPED_PRIMARY_STAGES.has(String(p?.shipment_status || '').trim().toUpperCase())
      );
      if (!anyShippedParcel) {
        return {
          fresh: false,
          reason: 'FULFILLMENT_STAGE_NOT_SHIPPED',
          stage: primaryStage,
          message: 'No active parcel is actually in SHIPPED/IN_TRANSIT stage yet.'
        };
      }
    }
  } else if (eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
    if (OFD_DISALLOWED_PRIMARY_STAGES.has(primaryStage) || !primaryStage) {
      return {
        fresh: false,
        reason: LATER_OR_TERMINAL_FULFILLMENT_FOR_OFD.has(primaryStage) ? 'FULFILLMENT_STAGE_STALE' : 'FULFILLMENT_STAGE_NOT_OFD',
        stage: primaryStage || 'EMPTY',
        message: `Order stage '${primaryStage || 'blank'}' is ineligible for OUT_FOR_DELIVERY.`
      };
    }
    if (srStatus && LATER_OR_TERMINAL_FULFILLMENT_FOR_OFD.has(srStatus)) {
      return {
        fresh: false,
        reason: 'FULFILLMENT_STAGE_STALE',
        stage: srStatus,
        message: `Order shiprocket_status '${srStatus}' already passed OUT_FOR_DELIVERY.`
      };
    }
    const parcelOfd = Boolean(
      shipmentsInfo?.activeParcels?.some((p) => String(p?.shipment_status || '').trim().toUpperCase() === 'OUT_FOR_DELIVERY')
    );
    const hasOfdSignal = primaryStage === 'OUT_FOR_DELIVERY' || primaryStage === 'OUT FOR DELIVERY' || srStatus === 'OUT_FOR_DELIVERY' || parcelOfd;
    if (!hasOfdSignal || (shipmentsInfo?.rows?.length > 0 && !parcelOfd)) {
      return {
        fresh: false,
        reason: 'FULFILLMENT_STAGE_NOT_OFD',
        stage: srStatus || primaryStage,
        message: 'Order/parcel is not authoritatively in OUT_FOR_DELIVERY stage.'
      };
    }
  } else if (eventType === EVENT_TYPES.ORDER_DELIVERED) {
    if (primaryStage !== 'DELIVERED') {
      return {
        fresh: false,
        reason: 'FULFILLMENT_STAGE_NOT_DELIVERED',
        stage: primaryStage || 'EMPTY',
        message: `Order stage '${primaryStage || 'blank'}' is not DELIVERED; order_delivered withheld.`
      };
    }
    if (srStatus && srStatus !== 'DELIVERED') {
      return {
        fresh: false,
        reason: 'FULFILLMENT_STAGE_NOT_DELIVERED',
        stage: srStatus,
        message: `Order shiprocket_status '${srStatus}' is not DELIVERED; order_delivered withheld.`
      };
    }
    if (shipmentsInfo?.rows?.length > 0) {
      if (shipmentsInfo.activeParcels.length === 0) {
        return {
          fresh: false,
          reason: 'NO_ACTIVE_DELIVERED_PARCELS',
          stage: primaryStage,
          message: 'All parcels for this order are cancelled/RTO; order_delivered withheld.'
        };
      }
      const allActiveDelivered = shipmentsInfo.activeParcels.every(
        (p) => String(p?.shipment_status || '').trim().toUpperCase() === 'DELIVERED'
      );
      if (!allActiveDelivered) {
        return {
          fresh: false,
          reason: 'PARTIAL_PARCEL_DELIVERY_NOT_COMPLETE',
          stage: 'PARTIAL_DELIVERY',
          message: 'Not all non-cancelled active parcels are DELIVERED yet; order_delivered withheld.'
        };
      }
    }
  }

  const numId = parseInt(orderId || order?.id, 10);
  if (!isNaN(numId) && numId > 0) {
    let laterEvents = [];
    if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
      laterEvents = [EVENT_TYPES.SHIPPING_UPDATE, EVENT_TYPES.OUT_FOR_DELIVERY, EVENT_TYPES.ORDER_DELIVERED];
    } else if (eventType === EVENT_TYPES.SHIPPING_UPDATE) {
      laterEvents = [EVENT_TYPES.OUT_FOR_DELIVERY, EVENT_TYPES.ORDER_DELIVERED];
    } else if (eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
      laterEvents = [EVENT_TYPES.ORDER_DELIVERED];
    }

    for (const laterEvent of laterEvents) {
      const existingLater = await hasEventBeenRecorded(sId, laterEvent, numId, isCustomForge, { throwOnError: true });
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
 * Enforces the strict UTC activation cutoff across all automated transactional and feedback events.
 * Fails closed on authoritative DB lookup errors; NEVER falls back to caller-provided order.created_at.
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
        ? `${reason}: Store WhatsApp activation cutoff timestamp is malformed; strict UTC ISO-8601 (YYYY-MM-DDTHH:MM:SSZ) is required.`
        : `${reason}: Activation cutoff is not configured; automated dispatch failed closed.`
    };
  }

  let resolvedCreatedAt = null;
  let resolvedEpochMs = null;
  const numId = parseInt(orderId || order?.id, 10);
  const cutoffStoreId = parseInt(cfg?.storeId, 10) === 1 ? 1 : 2;
  const isSyntheticQa = internalQaSyntheticOrders.has(order);

  if (!isSyntheticQa && !isNaN(numId) && numId > 0) {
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
      } else {
        return {
          allowed: false,
          reason: 'ORDER_NOT_FOUND_OR_STORE_MISMATCH',
          cutoffAtIso: evCutoff.iso,
          orderCreatedAtIso: null,
          message: `ORDER_NOT_FOUND_OR_STORE_MISMATCH: Order ${numId} not found in Store ${cutoffStoreId} for cutoff ${evCutoff.iso}.`
        };
      }
    } catch (lookupErr) {
      return {
        allowed: false,
        lookupError: true,
        reason: 'ACTIVATION_CUTOFF_LOOKUP_FAILED',
        cutoffAtIso: evCutoff.iso,
        orderCreatedAtIso: null,
        message: `ACTIVATION_CUTOFF_LOOKUP_FAILED: ${lookupErr.message}`
      };
    }
  } else if (isSyntheticQa) {
    resolvedCreatedAt = order?.created_at ?? null;
  }

  const createdAtMs = resolvedEpochMs !== null ? resolvedEpochMs : parseOrderTimestampMs(resolvedCreatedAt);
  if (createdAtMs === null) {
    return {
      allowed: false,
      reason: 'ORDER_CREATED_AT_UNAVAILABLE',
      cutoffAtIso: evCutoff.iso,
      orderCreatedAtIso: null,
      message: `ORDER_CREATED_AT_UNAVAILABLE: Order ${order?.order_number || numId || ''} lacks a verifiable authoritative creation timestamp for cutoff ${evCutoff.iso}.`
    };
  }

  const orderCreatedAtIso = new Date(createdAtMs).toISOString();
  if (createdAtMs < evCutoff.epochMs) {
    return {
      allowed: false,
      reason: 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF',
      cutoffAtIso: evCutoff.iso,
      orderCreatedAtIso,
      message: `HISTORICAL_BEFORE_ACTIVATION_CUTOFF: Order created at ${orderCreatedAtIso} prior to Store ${cutoffStoreId} WhatsApp cutoff ${evCutoff.iso}.`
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

    const resolvedOrder = order && typeof order === 'object' ? order : (orderId ? { id: orderId, store_id: sId } : null);
    if (!resolvedOrder) {
      return {
        success: false,
        status: 'skipped',
        reason: 'ORDER_DATA_MISSING',
        message: 'Order data or orderId is required to dispatch WhatsApp notification.'
      };
    }

    if (resolvedOrder.store_id !== undefined && resolvedOrder.store_id !== null && parseInt(resolvedOrder.store_id, 10) !== sId) {
      return {
        success: true,
        status: 'skipped',
        reason: 'STORE_ISOLATION_MISMATCH',
        message: `Order store (${resolvedOrder.store_id}) does not match dispatch target store (${sId}).`
      };
    }

    // Fail closed if customer explicitly opted out in memory before resolving phone
    if (resolvedOrder.whatsapp_opt_in === false || resolvedOrder.whatsapp_opt_out === true || resolvedOrder.whatsapp_opt_out === 1) {
      return {
        success: true,
        status: 'skipped',
        reason: 'CUSTOMER_OPTED_OUT',
        message: 'Customer opted out of WhatsApp order notifications.'
      };
    }

    const numOrderId = parseInt(orderId || resolvedOrder.id, 10);
    const orderNumber = String(resolvedOrder.order_number || '');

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
      // 2.5 Authoritative DB Order Hydration & Ownership Check (no caller snapshot spoofing)
      const authOrderRes = await loadAuthoritativeOrderForDispatch({
        storeId: sId,
        order,
        orderId: numOrderId,
        isCustomForge
      });
      if (authOrderRes.error) {
        return {
          success: false,
          status: 'error',
          reason: authOrderRes.reason,
          retry_allowed: true,
          accepted_by_meta: false,
          delivery_confirmed: false,
          message: authOrderRes.message
        };
      }
      if (!authOrderRes.found) {
        return {
          success: false,
          status: 'skipped',
          reason: authOrderRes.reason,
          accepted_by_meta: false,
          delivery_confirmed: false,
          message: authOrderRes.message
        };
      }

      const authOrder = authOrderRes.order;
      const authOrderNumber = String(authOrder.order_number || orderNumber || '');

      if (authOrder.whatsapp_opt_in === false || authOrder.whatsapp_opt_out === true || authOrder.whatsapp_opt_out === 1) {
        return {
          success: true,
          status: 'skipped',
          reason: 'CUSTOMER_OPTED_OUT',
          message: 'Customer opted out of WhatsApp order notifications.'
        };
      }

      // 3. Fast DB pre-check: never retry accepted, sending, ambiguous, or pre-activation disabled rows
      const existing = await hasEventBeenRecorded(sId, eventType, numOrderId, isCustomForge, { throwOnError: true });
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
            message: `Notification for ${eventType} on order ${authOrderNumber} has uncertain Meta acceptance status; automatic resend blocked.`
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
            message: `Notification for ${eventType} on order ${authOrderNumber} was skipped while event activation was disabled and will not replay automatically.`
          };
        }
        if (existingStatus === 'skipped' && existingErrUpper.startsWith('HISTORICAL_BEFORE_ACTIVATION_CUTOFF:')) {
          return {
            success: true,
            status: 'skipped',
            reason: 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF',
            message: `Notification for ${eventType} on order ${authOrderNumber} was blocked by the Store ${sId} activation cutoff and will not replay automatically.`
          };
        }
        const maxRetryAttempts = getMaxDefiniteRetryAttempts();
        if ((existingStatus === 'failed_definite' || existingStatus === 'rejected') && Number(existing.attempts || 0) >= maxRetryAttempts) {
          return {
            success: false,
            status: 'failed_definite',
            reason: 'CLAIM_RETRY_EXHAUSTED',
            definite_rejection: true,
            retry_allowed: false,
            delivery_confirmed: false,
            message: `Notification for ${eventType} on order ${authOrderNumber} reached max definite-failure retries (${maxRetryAttempts}).`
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
            message: `Notification for ${eventType} on order ${authOrderNumber} was already claimed/accepted (status: ${existingStatus}).`
          };
        }
      }

      // 3.5 Confirmation Eligibility (captured prepaid payment OR confirmed accepted COD only)
      if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
        const confElig = await verifyConfirmationOrderEligibility({
          storeId: sId,
          authOrder,
          isCustomForge
        });
        if (!confElig.eligible) {
          return {
            success: !confElig.error,
            status: confElig.error ? 'error' : 'skipped',
            reason: confElig.reason,
            retry_allowed: Boolean(confElig.error),
            message: confElig.message
          };
        }
      }

      // 4. Resolve customer recipient phone number from authoritative DB record
      const parsedAddr = parseShippingAddress(authOrder.shipping_address);
      const candidatePhone = authOrder.customer_phone ||
        (parsedAddr && (parsedAddr.phone || parsedAddr.phoneNumber)) ||
        null;

      const storeCfgForPhoneSkip = getConfig(sId);
      const recipientPhone = resolveWhatsAppRecipientPhone(candidatePhone);
      if (!recipientPhone) {
        console.warn(`[WhatsApp Service] Skipped ${eventType} for order ${authOrderNumber} (store ${sId}): PHONE_NUMBER_INVALID_OR_MISSING`);
        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber: authOrderNumber,
          isCustomForge,
          eventType,
          recipientPhone: candidatePhone ? 'INVALID' : 'UNKNOWN',
          customerName: resolveCustomerName(authOrder),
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
        order: authOrder,
        orderId: numOrderId,
        isCustomForge,
        storeId: sId,
        eventType,
        recipientPhone
      });
      if (!consentCheck.allowed) {
        console.warn(`[WhatsApp Service] Blocked ${eventType} for order ${authOrderNumber} (store ${sId}): ${consentCheck.reason}`);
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
          orderNumber: authOrderNumber,
          isCustomForge,
          eventType,
          recipientPhone,
          customerName: resolveCustomerName(authOrder),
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
            orderNumber: authOrderNumber,
            isCustomForge,
            eventType,
            recipientPhone,
            customerName: resolveCustomerName(authOrder),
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

      // 5.5 Authoritative Fulfillment Stage & Owned Shipment Verification (all 4 transactional events)
      const isCarrierMarkedInput = Boolean(extraData && carrierSuppliedOfdPayloads.has(extraData));
      const rawCallerExtraData = { ...(extraData && typeof extraData === 'object' ? extraData : {}) };
      if (isCarrierMarkedInput) carrierSuppliedOfdPayloads.add(rawCallerExtraData);
      let verifiedExtraData = { ...rawCallerExtraData };
      if (isCarrierMarkedInput) carrierSuppliedOfdPayloads.add(verifiedExtraData);
      if (
        eventType === EVENT_TYPES.ORDER_CONFIRMATION ||
        eventType === EVENT_TYPES.SHIPPING_UPDATE ||
        eventType === EVENT_TYPES.OUT_FOR_DELIVERY ||
        eventType === EVENT_TYPES.ORDER_DELIVERED
      ) {
        let shipmentsInfo = { hasTable: false, rows: [], activeParcels: [] };
        if (
          !authOrderRes.synthetic &&
          !isNaN(numOrderId) &&
          numOrderId > 0 &&
          eventType !== EVENT_TYPES.ORDER_CONFIRMATION
        ) {
          shipmentsInfo = await loadAuthoritativeShipmentsForOrder({
            storeId: sId,
            orderId: numOrderId,
            isCustomForge
          });
        }

        const freshness = await checkStore2FulfillmentStageFreshness({
          eventType,
          order: authOrder,
          orderId: numOrderId,
          storeId: sId,
          isCustomForge,
          shipmentsInfo
        });
        if (!freshness.fresh) {
          const skipReason = freshness.reason || 'FULFILLMENT_STAGE_STALE';
          console.warn(`[WhatsApp Service] Suppressed ${eventType} for order ${authOrderNumber} (store ${sId}): ${freshness.message}`);
          await logNotificationRecord({
            storeId: sId,
            orderId: numOrderId,
            orderNumber: authOrderNumber,
            isCustomForge,
            eventType,
            recipientPhone,
            customerName: resolveCustomerName(authOrder),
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
          const trackingCheck = await resolveAndVerifyDispatchTracking({
            storeId: sId,
            order: authOrder,
            isCustomForge,
            eventType,
            extraData: verifiedExtraData,
            shipmentsInfo
          });
          if (!trackingCheck.valid) {
            console.warn(`[WhatsApp Service] Skipped ${eventType} for order ${authOrderNumber} (store ${sId}): TRACKING_NOT_AVAILABLE (${trackingCheck.reason})`);
            await logNotificationRecord({
              storeId: sId,
              orderId: numOrderId,
              orderNumber: authOrderNumber,
              isCustomForge,
              eventType,
              recipientPhone,
              customerName: resolveCustomerName(authOrder),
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
          verifiedExtraData = {
            ...verifiedExtraData,
            tracking_no: trackingCheck.trackingNo,
            tracking_url: trackingCheck.trackingUrl,
            courier: trackingCheck.courier,
            etd: trackingCheck.matchedParcel?.etd || authOrder.etd || (isCarrierMarkedInput ? verifiedExtraData.etd : null)
          };
          if (isCarrierMarkedInput) carrierSuppliedOfdPayloads.add(verifiedExtraData);

          if (eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
            let ofdEta = resolveOutForDeliveryEta({
              order: authOrder,
              matchedParcel: trackingCheck.matchedParcel,
              extraData: verifiedExtraData
            });
            if (!ofdEta && !authOrderRes.synthetic) {
              ofdEta = await lookupPersistedCarrierOfdEta({
                storeId: sId,
                orderNumber: authOrderNumber,
                awbCode: trackingCheck.trackingNo
              });
            }
            if (!ofdEta && !authOrderRes.synthetic) {
              const etaMsg = 'Authoritative courier expected delivery ETA is missing; OFD notification withheld for later valid event.';
              await logNotificationRecord({
                storeId: sId,
                orderId: numOrderId,
                orderNumber: authOrderNumber,
                isCustomForge,
                eventType,
                recipientPhone,
                customerName: resolveCustomerName(authOrder),
                templateName,
                templateLanguage: cfg.languageCode,
                templateStatus: cfg.approvalStatus,
                payload: null,
                metaMessageId: null,
                status: 'skipped',
                errorMessage: 'OFD_ETA_MISSING'
              });
              return {
                success: true,
                status: 'skipped',
                reason: 'OFD_ETA_MISSING',
                retry_allowed: true,
                message: etaMsg
              };
            }
            if (ofdEta) {
              verifiedExtraData.expected_delivery = ofdEta;
              carrierSuppliedOfdPayloads.add(verifiedExtraData);
            }
          }
        }

        if (eventType === EVENT_TYPES.ORDER_DELIVERED) {
          const rawDelivTs = await resolveAuthoritativeDeliveryTimestamp({
            storeId: sId,
            authOrder,
            numOrderId,
            isCustomForge,
            extraData: verifiedExtraData,
            shipmentsInfo
          });
          const resolvedDelivDate = formatDeliveryDateValue(rawDelivTs);
          if (!resolvedDelivDate && !authOrderRes.synthetic) {
            await logNotificationRecord({
              storeId: sId,
              orderId: numOrderId,
              orderNumber: authOrderNumber,
              isCustomForge,
              eventType,
              recipientPhone,
              customerName: resolveCustomerName(authOrder),
              templateName,
              templateLanguage: cfg.languageCode,
              templateStatus: cfg.approvalStatus,
              payload: null,
              metaMessageId: null,
              status: 'skipped',
              errorMessage: 'DELIVERY_DATE_UNAVAILABLE'
            });
            return {
              success: true,
              status: 'skipped',
              reason: 'DELIVERY_DATE_UNAVAILABLE',
              retry_allowed: true,
              message: 'Authoritative delivery completion timestamp is unavailable.'
            };
          }
          if (resolvedDelivDate) verifiedExtraData.delivery_date = resolvedDelivDate;
        }
      }

      const customerName = resolveCustomerName(authOrder);
      const parameters = buildTemplateBodyParameters(eventType, authOrder, isCustomForge, verifiedExtraData, sId);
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
        order: authOrder,
        orderId: numOrderId,
        isCustomForge,
        cfg
      });
      if (!cutoffCheck.allowed) {
        console.warn(`[WhatsApp Service] Blocked ${eventType} for order ${authOrderNumber} (store ${sId}): ${cutoffCheck.message}`);
        await logNotificationRecord({
          storeId: sId,
          orderId: numOrderId,
          orderNumber: authOrderNumber,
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
          success: !cutoffCheck.lookupError,
          status: cutoffCheck.lookupError ? 'error' : 'skipped',
          reason: cutoffCheck.reason,
          retry_allowed: Boolean(cutoffCheck.lookupError),
          activation_cutoff_at: cutoffCheck.cutoffAtIso,
          order_created_at: cutoffCheck.orderCreatedAtIso,
          message: cutoffCheck.message
        };
      }

      // 6.5 Acquire atomic DB pre-send claim BEFORE Meta Cloud API call across all workers
      const claim = await acquireNotificationSendClaim({
        storeId: sId,
        orderId: numOrderId,
        orderNumber: authOrderNumber,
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
            message: `Notification for ${eventType} on order ${authOrderNumber} has ambiguous/expired claim; automatic resend blocked.`
          };
        }
        if (['queued', 'accepted', 'sent', 'delivered', 'read'].includes(claimStatus) || claim.existing?.meta_message_id) {
          return {
            success: true,
            status: 'already_sent',
            prior_status: claimStatus,
            delivery_confirmed: claimStatus === 'delivered' || claimStatus === 'read',
            meta_message_id: claim.existing?.meta_message_id || null,
            message: `Notification for ${eventType} on order ${authOrderNumber} was already claimed/sent.`
          };
        }
        if (claimStatus === 'error') {
          return {
            success: false,
            status: 'error',
            reason: claim.reason || 'NOTIFICATION_JOURNAL_UNAVAILABLE',
            accepted_by_meta: false,
            retry_allowed: true,
            delivery_confirmed: false,
            message: claim.error || `Notification journal unavailable (${claim.reason || 'CLAIM_DB_ERROR'}).`
          };
        }
        if (claim.reason === 'CLAIM_RETRY_EXHAUSTED') {
          return {
            success: false,
            status: 'failed_definite',
            reason: 'CLAIM_RETRY_EXHAUSTED',
            definite_rejection: true,
            retry_allowed: false,
            delivery_confirmed: false,
            message: `Notification for ${eventType} on order ${authOrderNumber} exceeded bounded retry limit.`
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
      let finalRecipientPhone = recipientPhone;
      let outboundPayload = buildMetaMessagePayload({
        recipientPhone: finalRecipientPhone,
        templateName,
        languageCode: cfg.languageCode,
        parameters,
        bizOpaqueCallbackData: claim.correlationId
      });

      const releasePreSendClaim = async (errMsg) => {
        await finalizeNotificationSendClaim({
          storeId: sId,
          orderId: numOrderId,
          isCustomForge,
          eventType,
          claimToken: claim.claimToken,
          hasClaimCols: claim.hasClaimCols,
          newStatus: 'skipped',
          errorMessage: errMsg
        });
      };

      // 6.7 Post-Claim Just-In-Time (Pre-Send) Authoritative Revalidation & Payload Rebuild BEFORE Meta transport
      try {
        let jitOrder = authOrder;
        const baseJitExtraData = authOrderRes.synthetic ? verifiedExtraData : rawCallerExtraData;
        let jitExtraData = { ...baseJitExtraData };
        if (carrierSuppliedOfdPayloads.has(baseJitExtraData)) carrierSuppliedOfdPayloads.add(jitExtraData);

        if (!authOrderRes.synthetic && (
          eventType === EVENT_TYPES.ORDER_CONFIRMATION ||
          eventType === EVENT_TYPES.SHIPPING_UPDATE ||
          eventType === EVENT_TYPES.OUT_FOR_DELIVERY ||
          eventType === EVENT_TYPES.ORDER_DELIVERED
        )) {
          const jitOrderRes = await loadAuthoritativeOrderForDispatch({
            storeId: sId,
            order: resolvedOrder,
            orderId: numOrderId,
            isCustomForge
          });
          if (jitOrderRes.error || !jitOrderRes.found) {
            await releasePreSendClaim(`POST_CLAIM_${jitOrderRes.reason || 'ORDER_NOT_FOUND'}`);
            return {
              success: !jitOrderRes.error,
              status: jitOrderRes.error ? 'error' : 'skipped',
              reason: jitOrderRes.reason,
              retry_allowed: Boolean(jitOrderRes.error),
              message: jitOrderRes.message
            };
          }
          jitOrder = jitOrderRes.order;

          if (jitOrder.whatsapp_opt_in === false || jitOrder.whatsapp_opt_out === true || jitOrder.whatsapp_opt_out === 1) {
            await releasePreSendClaim('CUSTOMER_OPTED_OUT');
            return { success: true, status: 'skipped', reason: 'CUSTOMER_OPTED_OUT', message: 'Customer opted out before send.' };
          }

          const jitAddr = parseShippingAddress(jitOrder.shipping_address);
          const jitCandPhone = jitOrder.customer_phone || (jitAddr && (jitAddr.phone || jitAddr.phoneNumber)) || null;
          const jitPhone = resolveWhatsAppRecipientPhone(jitCandPhone);
          if (!jitPhone) {
            await releasePreSendClaim('PHONE_NUMBER_INVALID_OR_MISSING');
            return { success: true, status: 'skipped', reason: 'PHONE_NUMBER_INVALID_OR_MISSING', message: 'Order phone became invalid/missing.' };
          }
          finalRecipientPhone = jitPhone;

          let jitShipments = { hasTable: false, rows: [], activeParcels: [] };
          if (!isNaN(numOrderId) && numOrderId > 0 && eventType !== EVENT_TYPES.ORDER_CONFIRMATION) {
            jitShipments = await loadAuthoritativeShipmentsForOrder({
              storeId: sId,
              orderId: numOrderId,
              isCustomForge
            });
          }

          const jitFresh = await checkStore2FulfillmentStageFreshness({
            eventType,
            order: jitOrder,
            orderId: numOrderId,
            storeId: sId,
            isCustomForge,
            shipmentsInfo: jitShipments
          });
          if (!jitFresh.fresh) {
            await releasePreSendClaim(`${jitFresh.reason || 'FULFILLMENT_STAGE_STALE'}: ${jitFresh.stage || eventType}`);
            return {
              success: true,
              status: 'skipped',
              reason: jitFresh.reason || 'FULFILLMENT_STAGE_STALE',
              stage: jitFresh.stage || null,
              message: jitFresh.message
            };
          }

          if (eventType === EVENT_TYPES.ORDER_CONFIRMATION) {
            const jitConf = await verifyConfirmationOrderEligibility({
              storeId: sId,
              authOrder: jitOrder,
              isCustomForge
            });
            if (!jitConf.eligible) {
              await releasePreSendClaim(jitConf.reason);
              return {
                success: !jitConf.error,
                status: jitConf.error ? 'error' : 'skipped',
                reason: jitConf.reason,
                retry_allowed: Boolean(jitConf.error),
                message: jitConf.message
              };
            }
          }

          const jitCutoff = await checkStore2ActivationCutoff({
            eventType,
            order: jitOrder,
            orderId: numOrderId,
            isCustomForge,
            cfg
          });
          if (!jitCutoff.allowed) {
            await releasePreSendClaim(jitCutoff.message);
            return {
              success: !jitCutoff.lookupError,
              status: jitCutoff.lookupError ? 'error' : 'skipped',
              reason: jitCutoff.reason,
              retry_allowed: Boolean(jitCutoff.lookupError),
              message: jitCutoff.message
            };
          }

          if (eventType === EVENT_TYPES.SHIPPING_UPDATE || eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
            const jitTrack = await resolveAndVerifyDispatchTracking({
              storeId: sId,
              order: jitOrder,
              isCustomForge,
              eventType,
              extraData: jitExtraData,
              shipmentsInfo: jitShipments
            });
            if (!jitTrack.valid) {
              await releasePreSendClaim(`TRACKING_NOT_AVAILABLE: ${jitTrack.reason}`);
              return {
                success: true,
                status: 'skipped',
                reason: 'TRACKING_NOT_AVAILABLE',
                tracking_reason: jitTrack.reason,
                retry_allowed: true,
                message: jitTrack.message
              };
            }
            jitExtraData = {
              ...jitExtraData,
              tracking_no: jitTrack.trackingNo,
              tracking_url: jitTrack.trackingUrl,
              courier: jitTrack.courier,
              etd: jitTrack.matchedParcel?.etd || jitOrder.etd || (isCarrierMarkedInput ? jitExtraData.etd : null)
            };
            if (isCarrierMarkedInput) carrierSuppliedOfdPayloads.add(jitExtraData);

            if (eventType === EVENT_TYPES.OUT_FOR_DELIVERY) {
              let jitEta = resolveOutForDeliveryEta({
                order: jitOrder,
                matchedParcel: jitTrack.matchedParcel,
                extraData: jitExtraData
              });
              if (!jitEta) {
                jitEta = await lookupPersistedCarrierOfdEta({
                  storeId: sId,
                  orderNumber: String(jitOrder.order_number || authOrderNumber),
                  awbCode: jitTrack.trackingNo
                });
              }
              if (!jitEta) {
                await releasePreSendClaim('OFD_ETA_MISSING');
                return {
                  success: true,
                  status: 'skipped',
                  reason: 'OFD_ETA_MISSING',
                  retry_allowed: true,
                  message: 'Authoritative carrier OFD ETA unavailable during post-claim revalidation.'
                };
              }
              jitExtraData.expected_delivery = jitEta;
              carrierSuppliedOfdPayloads.add(jitExtraData);
            }
          }

          if (eventType === EVENT_TYPES.ORDER_DELIVERED) {
            const jitDelivTs = await resolveAuthoritativeDeliveryTimestamp({
              storeId: sId,
              authOrder: jitOrder,
              numOrderId,
              isCustomForge,
              extraData: jitExtraData,
              shipmentsInfo: jitShipments
            });
            const jitDelivDate = formatDeliveryDateValue(jitDelivTs);
            if (!jitDelivDate) {
              await releasePreSendClaim('DELIVERY_DATE_UNAVAILABLE');
              return {
                success: true,
                status: 'skipped',
                reason: 'DELIVERY_DATE_UNAVAILABLE',
                retry_allowed: true,
                message: 'Authoritative delivery timestamp unavailable during post-claim revalidation.'
              };
            }
            jitExtraData.delivery_date = jitDelivDate;
          }
        }

        const preSendConsent = await whatsappConsentService.checkStore2DispatchConsent({
          order: jitOrder,
          orderId: numOrderId,
          isCustomForge,
          storeId: sId,
          eventType,
          recipientPhone: finalRecipientPhone
        });
        if (!preSendConsent.allowed) {
          console.warn(`[WhatsApp Service] Pre-send opt-out aborted ${eventType} for order ${orderNumber}: ${preSendConsent.reason}`);
          await releasePreSendClaim(preSendConsent.reason);
          return {
            success: true,
            status: 'skipped',
            reason: preSendConsent.reason,
            message: `WhatsApp notification aborted by pre-send consent re-check (${preSendConsent.reason}).`
          };
        }

        const jitCustomerName = resolveCustomerName(jitOrder);
        const jitParameters = buildTemplateBodyParameters(eventType, jitOrder, isCustomForge, jitExtraData, sId);
        outboundPayload = buildMetaMessagePayload({
          recipientPhone: finalRecipientPhone,
          templateName,
          languageCode: cfg.languageCode,
          parameters: jitParameters,
          bizOpaqueCallbackData: claim.correlationId
        });

        const syncRes = await syncClaimedNotificationPayload({
          storeId: sId,
          orderId: numOrderId,
          isCustomForge,
          eventType,
          claimToken: claim.claimToken,
          hasClaimCols: claim.hasClaimCols,
          recipientPhone: finalRecipientPhone,
          customerName: jitCustomerName,
          payload: outboundPayload
        });
        if (!syncRes.ok) {
          if (!syncRes.lostClaim) {
            await releasePreSendClaim(syncRes.reason || 'POST_CLAIM_JOURNAL_SYNC_FAILED');
          }
          return {
            success: false,
            status: 'error',
            reason: syncRes.reason || 'POST_CLAIM_JOURNAL_SYNC_FAILED',
            accepted_by_meta: false,
            retry_allowed: !syncRes.lostClaim,
            delivery_confirmed: false,
            message: `Pre-send journal sync blocked transport (${syncRes.reason || 'POST_CLAIM_JOURNAL_SYNC_FAILED'}).`
          };
        }
      } catch (jitErr) {
        await releasePreSendClaim(`POST_CLAIM_REVALIDATION_FAILED: ${jitErr.message}`);
        return {
          success: false,
          status: 'error',
          reason: 'POST_CLAIM_REVALIDATION_FAILED',
          accepted_by_meta: false,
          retry_allowed: true,
          message: `Post-claim revalidation failed cleanly before transport: ${jitErr.message}`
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
          recipient: finalRecipientPhone,
          template_name: templateName,
          graph_api_version: cfg.graphApiVersion
        };
      } catch (sendErr) {
        const maskedPhone = `${finalRecipientPhone.slice(0, 4)}****${finalRecipientPhone.slice(-2)}`;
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

    if (!order && !orderId) return { success: false, status: 'skipped', reason: 'ORDER_DATA_MISSING' };

    return dispatchNotification({
      order: order || { id: orderId, store_id: sId },
      orderId: orderId || order?.id,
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
  if (processedWebhookEvents.has(fingerprint)) {
    return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
  }

  try {
    const hasTable = await checkTableExists({ throwOnError: true });
    if (!hasTable) {
      const noTblErr = new Error('Notification status ledger unavailable; retryable transient failure.');
      noTblErr.statusCode = 503;
      noTblErr.retryable = true;
      noTblErr.code = 'WHATSAPP_WEBHOOK_TRANSIENT_FAILURE';
      throw noTblErr;
    }

    const hasClaimCols = await checkClaimColumnsExist({ throwOnError: true });
    const hasQaClaimCols = await checkQaClaimColumnsExist({ throwOnError: true });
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
           WHERE meta_message_id = ? AND store_id = ${sId}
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
             WHERE correlation_id = ? AND store_id = ${sId}
             LIMIT 1`,
            [opaqueCorrelationId]
          );
          if (qaCorrRows && qaCorrRows.length > 0) {
            rows = qaCorrRows;
            targetTable = 'whatsapp_qa_test_logs';
          }
        }
      } catch (qaErr) {
        if (qaErr?.code !== 'ER_NO_SUCH_TABLE') throw qaErr;
      }
    }

    if (!rows || rows.length === 0) {
      return { outcome: 'unmatched_message', meta_message_id: wamid, status: incomingStatus };
    }

    const useClaimColUpdate = targetTable === 'whatsapp_notification_logs' ? hasClaimCols : hasQaClaimCols;
    const corrSetSql = useClaimColUpdate
      ? ', meta_message_id = COALESCE(meta_message_id, ?), lease_expires_at = NULL'
      : '';
    const extraWamidParam = useClaimColUpdate ? [wamid] : [];
    const sentAtValue = incomingStatus === 'sent'
      ? (parseMetaTimestamp(eventTs) || new Date())
      : null;

    // Monotonic status transition & bounded CAS retry if concurrent worker advanced status
    let existing = rows[0];
    for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
      const existingWamid = typeof existing.meta_message_id === 'string' ? existing.meta_message_id.trim() : '';
      const existingCorrId = typeof existing.correlation_id === 'string' ? existing.correlation_id.trim() : '';

      if (existingWamid && existingWamid !== wamid) {
        return { outcome: 'mismatched_message_id', meta_message_id: wamid, status: incomingStatus };
      }
      if (opaqueCorrelationId && existingCorrId && existingCorrId !== opaqueCorrelationId) {
        return { outcome: 'mismatched_correlation', meta_message_id: wamid, status: incomingStatus };
      }

      const currentStatus = String(existing.status || '').trim().toLowerCase();
      if (currentStatus === incomingStatus) {
        rememberWebhookEvent(fingerprint);
        return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
      }

      // Never allow 'failed' to regress 'delivered' or 'read'; never regress to lower status or overwrite 'failed'
      if (incomingStatus === 'failed') {
        if (currentStatus === 'delivered' || currentStatus === 'read') {
          rememberWebhookEvent(fingerprint);
          return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
        }
      } else if (currentStatus === 'failed' || (STATUS_RANK[incomingStatus] ?? -1) <= (STATUS_RANK[currentStatus] ?? -1)) {
        rememberWebhookEvent(fingerprint);
        return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
      }

      const errorMessage = incomingStatus === 'failed'
        ? (formatWebhookStatusError(statusItem.errors) || existing.error_message)
        : null;

      let updRes;
      if (sentAtValue) {
        [updRes] = await pool.execute(
          `UPDATE ${targetTable}
           SET status = ?, error_message = ?, sent_at = COALESCE(sent_at, ?)${corrSetSql}, updated_at = NOW()
           WHERE id = ? AND store_id = ${sId} AND status = ?`,
          [incomingStatus, errorMessage, sentAtValue, ...extraWamidParam, existing.id, currentStatus]
        );
      } else {
        [updRes] = await pool.execute(
          `UPDATE ${targetTable}
           SET status = ?, error_message = ?${corrSetSql}, updated_at = NOW()
           WHERE id = ? AND store_id = ${sId} AND status = ?`,
          [incomingStatus, errorMessage, ...extraWamidParam, existing.id, currentStatus]
        );
      }

      if (Number(updRes?.affectedRows || 0) >= 1) {
        rememberWebhookEvent(fingerprint);
        return {
          outcome: 'updated',
          meta_message_id: wamid,
          correlation_id: opaqueCorrelationId || null,
          store_id: sId,
          status: incomingStatus,
          table: targetTable
        };
      }

      // CAS loss: re-read authoritative row to distinguish duplicate/stale vs retryable advance
      const selCols = targetTable === 'whatsapp_notification_logs' ? wnlCols : qaCols;
      const [freshRows] = await pool.execute(
        `SELECT ${selCols} FROM ${targetTable} WHERE id = ? AND store_id = ${sId} LIMIT 1`,
        [existing.id]
      );
      if (!freshRows || !freshRows[0]) {
        return { outcome: 'unmatched_message', meta_message_id: wamid, status: incomingStatus };
      }
      existing = freshRows[0];
    }

    // Re-evaluate final authoritative state after CAS exhaustion: retryable 503 if still advanceable
    const finalWamid = typeof existing.meta_message_id === 'string' ? existing.meta_message_id.trim() : '';
    const finalCorrId = typeof existing.correlation_id === 'string' ? existing.correlation_id.trim() : '';
    if (finalWamid && finalWamid !== wamid) {
      return { outcome: 'mismatched_message_id', meta_message_id: wamid, status: incomingStatus };
    }
    if (opaqueCorrelationId && finalCorrId && finalCorrId !== opaqueCorrelationId) {
      return { outcome: 'mismatched_correlation', meta_message_id: wamid, status: incomingStatus };
    }
    const finalStatus = String(existing.status || '').trim().toLowerCase();
    if (finalStatus === incomingStatus) {
      rememberWebhookEvent(fingerprint);
      return { outcome: 'duplicate', meta_message_id: wamid, status: incomingStatus };
    }
    const isFinalStaleOrTerminal = incomingStatus === 'failed'
      ? (finalStatus === 'delivered' || finalStatus === 'read')
      : (finalStatus === 'failed' || (STATUS_RANK[incomingStatus] ?? -1) <= (STATUS_RANK[finalStatus] ?? -1));
    if (isFinalStaleOrTerminal) {
      rememberWebhookEvent(fingerprint);
      return { outcome: 'ignored_stale', meta_message_id: wamid, status: incomingStatus };
    }

    const casErr = new Error(`Concurrent webhook CAS contention updating ${targetTable}#${existing.id} to '${incomingStatus}'.`);
    casErr.statusCode = 503;
    casErr.retryable = true;
    casErr.code = 'WHATSAPP_WEBHOOK_CAS_CONTENTION';
    throw casErr;
  } catch (err) {
    console.error('[WhatsApp Webhook] Transient status persistence failure:', err.message);
    if (!err.statusCode) {
      err.statusCode = 503;
      err.retryable = true;
      err.code = err.code || 'WHATSAPP_WEBHOOK_TRANSIENT_FAILURE';
    }
    throw err;
  }
}

/**
 * Processes an inbound WhatsApp message notification idempotently.
 * Persists STOP opt-out atomically BEFORE caching/acknowledging; propagates transient persistence failures.
 */
async function processInboundMessageItem(messageItem, accountMeta = {}) {
  const sId = parseInt(accountMeta.storeId, 10) === 1 ? 1 : 2;
  if (!messageItem || typeof messageItem !== 'object') {
    return { outcome: 'ignored' };
  }

  const wamid = typeof messageItem.id === 'string' ? messageItem.id.trim() : '';
  const msgType = typeof messageItem.type === 'string' ? messageItem.type.trim().toLowerCase() : 'unknown';

  if (!wamid) {
    return { outcome: 'ignored' };
  }

  const fingerprint = `message:${sId}:${accountMeta.wabaId || ''}:${accountMeta.phoneNumberId || ''}:${wamid}`;
  if (processedWebhookEvents.has(fingerprint)) {
    return { outcome: 'duplicate', meta_message_id: wamid, type: msgType };
  }

  const bodyText = msgType === 'text'
    ? messageItem.text?.body
    : (msgType === 'button' ? messageItem.button?.text : null);
  const optOutMatch = whatsappConsentService.parseInboundOptOutKeyword(bodyText);

  if (optOutMatch.isOptOut) {
    if (!messageItem.from) {
      return { outcome: 'ignored' };
    }
    const eventTs = parseMetaTimestamp(messageItem.timestamp) || new Date();
    let optOutRes;
    try {
      optOutRes = await whatsappConsentService.recordOptOut({
        phone: messageItem.from,
        storeId: sId,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: wamid,
        eventTimestamp: eventTs
      });
    } catch (optErr) {
      optErr.statusCode = optErr.statusCode || 503;
      optErr.retryable = true;
      optErr.code = optErr.code || 'WHATSAPP_OPTOUT_PERSISTENCE_FAILED';
      throw optErr;
    }

    if (!optOutRes || !optOutRes.ok) {
      const failErr = new Error(`Failed persisting WhatsApp STOP opt-out (${optOutRes?.reason || 'unknown'}).`);
      failErr.statusCode = 503;
      failErr.retryable = true;
      failErr.code = 'WHATSAPP_OPTOUT_PERSISTENCE_FAILED';
      throw failErr;
    }

    // Cache wamid ONLY AFTER durable DB persistence succeeds
    rememberWebhookEvent(fingerprint);

    if (optOutRes.outcome === 'duplicate') {
      return { outcome: 'duplicate', meta_message_id: wamid, type: msgType, opt_out: true };
    }

    return {
      outcome: 'processed',
      meta_message_id: wamid,
      type: msgType,
      opt_out: true,
      opt_out_outcome: optOutRes.outcome || 'opted_out'
    };
  }

  // Non-STOP messages: ignore without building an inbox or storing unrelated bodies
  rememberWebhookEvent(fingerprint);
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
  markCarrierOfdPayload,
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
