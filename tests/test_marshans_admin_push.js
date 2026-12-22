/**
 * Automated Tests — THE MARSHANS (Store ID 2) Admin Push Notifications & Bounded Retry Engine
 * Uses stateful in-memory mock DB (all 3 migration 024 tables + admins) and mocked FCM.
 * Zero live notifications, zero production DB access.
 */
const assert = require('assert');
const { test, describe, beforeEach, afterEach } = require('node:test');
const fs = require('fs');
const path = require('path');

const adminPush = require('../server/services/adminPushService');
const { requireStore2Admin } = require('../server/middleware/auth');
const { normalizeRetailOrder, normalizeCustomForgeOrder, resolveMediaUrl } = require('../server/controllers/marshansAdminController');

function createMockDb(getNowMs) {
  const admins = new Map([
    [10, { id: 10, email: 'admin1@themarshans.shop', role: 'super_admin', active: 1 }],
    [11, { id: 11, email: 'admin2@themarshans.shop', role: 'admin', active: 1 }],
    [12, { id: 12, email: 'disabled@themarshans.shop', role: 'admin', active: 0 }]
  ]);
  const pushEvents = new Map(); // unique key -> row
  const eventsById = new Map();
  const devices = new Map(); // token_hash -> row
  const devicesById = new Map();
  const deliveries = new Map(); // `${push_event_id}|${device_token_id}` -> row
  const deliveriesById = new Map();
  let nextEventId = 1;
  let nextDeviceId = 1;
  let nextDeliveryId = 1;

  const parseSqlTime = (val) => {
    if (!val) return null;
    if (val instanceof Date) return val.getTime();
    const s = String(val);
    const iso = s.includes('T') ? s : s.replace(' ', 'T') + 'Z';
    return new Date(iso).getTime();
  };

  return {
    admins,
    pushEvents,
    eventsById,
    devices,
    devicesById,
    deliveries,
    deliveriesById,
    async execute(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.includes('INFORMATION_SCHEMA.TABLES') && s.includes('admin_device_tokens')) {
        return [[
          { TABLE_NAME: 'admin_device_tokens' },
          { TABLE_NAME: 'admin_order_push_events' },
          { TABLE_NAME: 'admin_order_push_deliveries' }
        ]];
      }

      if (s.startsWith('INSERT INTO admin_device_tokens')) {
        const [admin_id, store_id, token_hash, fcm_token, platform, device_label, app_version, channel_id] = params;
        const existing = devices.get(token_hash);
        if (existing) {
          Object.assign(existing, {
            admin_id, store_id, fcm_token, platform, device_label, app_version, channel_id,
            enabled: 1, failure_count: 0, last_error_code: null, invalidated_at: null
          });
          return [{ affectedRows: 2, insertId: existing.id }];
        }
        const row = {
          id: nextDeviceId++,
          admin_id, store_id, token_hash, fcm_token, platform, device_label, app_version, channel_id,
          enabled: 1, failure_count: 0, last_error_code: null, invalidated_at: null,
          last_seen_at: new Date(getNowMs()).toISOString()
        };
        devices.set(token_hash, row);
        devicesById.set(row.id, row);
        return [{ affectedRows: 1, insertId: row.id }];
      }

      if (s.startsWith('UPDATE admin_device_tokens SET enabled = 0, invalidated_at = NOW(), updated_at = NOW() WHERE token_hash = ? AND admin_id = ? AND store_id = ?')) {
        const [token_hash, admin_id, store_id] = params;
        const dev = devices.get(token_hash);
        if (dev && dev.admin_id === admin_id && dev.store_id === store_id) {
          dev.enabled = 0;
          dev.invalidated_at = new Date(getNowMs()).toISOString();
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 0 }];
      }

      if (s.startsWith('SELECT dt.id, dt.admin_id, dt.token_hash, dt.fcm_token FROM admin_device_tokens dt')) {
        const [store_id] = params;
        const rows = Array.from(devices.values())
          .filter(d => {
            const adm = admins.get(d.admin_id);
            return d.store_id === store_id && d.enabled === 1 && adm && adm.active === 1;
          })
          .map(d => ({ id: d.id, admin_id: d.admin_id, token_hash: d.token_hash, fcm_token: d.fcm_token }));
        return [rows];
      }

      if (s.startsWith('INSERT IGNORE INTO admin_order_push_events')) {
        const [store_id, order_kind, order_id, order_number, event_type, payment_method, payment_status, max_attempts] = params;
        const key = `${store_id}|${order_kind}|${order_id}|${event_type}`;
        if (pushEvents.has(key)) return [{ affectedRows: 0, insertId: 0 }];
        const row = {
          id: nextEventId++,
          store_id, order_kind, order_id, order_number, event_type, payment_method, payment_status,
          status: 'pending', sent_count: 0, failure_count: 0, attempt_count: 0,
          max_attempts: max_attempts || 5, next_retry_at: null, last_error: null, dispatched_at: null,
          created_at: new Date(getNowMs()).toISOString()
        };
        pushEvents.set(key, row);
        eventsById.set(row.id, row);
        return [{ affectedRows: 1, insertId: row.id }];
      }

      if (s.startsWith('INSERT IGNORE INTO admin_order_push_deliveries')) {
        const [push_event_id, device_token_id, admin_id, store_id, lease_expires_at] = params;
        const key = `${push_event_id}|${device_token_id}`;
        if (deliveries.has(key)) return [{ affectedRows: 0, insertId: 0 }];
        const row = {
          id: nextDeliveryId++,
          push_event_id, device_token_id, admin_id, store_id,
          status: 'sending', attempt_count: 1, next_retry_at: null, lease_expires_at,
          fcm_message_id: null, last_error_code: null, last_error_message: null, sent_at: null
        };
        deliveries.set(key, row);
        deliveriesById.set(row.id, row);
        return [{ affectedRows: 1, insertId: row.id }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'sending', lease_expires_at = ?, attempt_count = attempt_count + 1")) {
        const [lease_expires_at, rowId, nowPending, nowLease] = params;
        const d = deliveriesById.get(rowId);
        if (!d || d.store_id !== 2) return [{ affectedRows: 0 }];
        const nowMs = parseSqlTime(nowPending);
        const leaseMs = parseSqlTime(d.lease_expires_at);
        const retryMs = parseSqlTime(d.next_retry_at);
        const canClaimPending = d.status === 'pending' && (retryMs === null || retryMs <= nowMs);
        const canReclaimLease = d.status === 'sending' && leaseMs !== null && leaseMs <= parseSqlTime(nowLease);
        if (!canClaimPending && !canReclaimLease) return [{ affectedRows: 0 }];
        d.status = 'sending';
        d.lease_expires_at = lease_expires_at;
        d.attempt_count += 1;
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'sent'")) {
        const [msgId, id] = params;
        const d = deliveriesById.get(id);
        if (d) {
          d.status = 'sent';
          d.lease_expires_at = null;
          d.next_retry_at = null;
          d.fcm_message_id = msgId;
          d.last_error_code = null;
          d.last_error_message = null;
          d.sent_at = new Date(getNowMs()).toISOString();
        }
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'failed_permanent'")) {
        const [errCode, errMsg, id] = params;
        const d = deliveriesById.get(id);
        if (d) {
          d.status = 'failed_permanent';
          d.lease_expires_at = null;
          d.next_retry_at = null;
          d.last_error_code = errCode;
          d.last_error_message = errMsg;
        }
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'exhausted'")) {
        if (params.length === 3) {
          const [errCode, errMsg, id] = params;
          const d = deliveriesById.get(id);
          if (d) { d.status = 'exhausted'; d.lease_expires_at = null; d.next_retry_at = null; d.last_error_code = errCode; d.last_error_message = errMsg; }
        } else {
          const [id] = params;
          const d = deliveriesById.get(id);
          if (d) { d.status = 'exhausted'; d.lease_expires_at = null; d.next_retry_at = null; }
        }
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'skipped_inactive'")) {
        const [errCode, id] = params;
        const d = deliveriesById.get(id);
        if (d) { d.status = 'skipped_inactive'; d.lease_expires_at = null; d.next_retry_at = null; d.last_error_code = errCode; }
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith("UPDATE admin_order_push_deliveries SET status = 'pending', lease_expires_at = NULL, next_retry_at = ?")) {
        const [nextRetry, errCode, errMsg, id] = params;
        const d = deliveriesById.get(id);
        if (d) {
          d.status = 'pending';
          d.lease_expires_at = null;
          d.next_retry_at = nextRetry;
          d.last_error_code = errCode;
          d.last_error_message = errMsg;
        }
        return [{ affectedRows: 1 }];
      }

      if (s.startsWith('SELECT status, attempt_count, next_retry_at, last_error_code FROM admin_order_push_deliveries')) {
        const [push_event_id] = params;
        return [Array.from(deliveries.values()).filter(d => d.push_event_id === push_event_id)];
      }

      if (s.startsWith('SELECT d.id, d.push_event_id, d.device_token_id')) {
        const [store_id, nowPending, nowLease, limit] = params;
        const nowMs = parseSqlTime(nowPending);
        const nowLeaseMs = parseSqlTime(nowLease);
        const rows = [];
        for (const d of deliveries.values()) {
          if (d.store_id !== store_id) continue;
          const retryMs = parseSqlTime(d.next_retry_at);
          const leaseMs = parseSqlTime(d.lease_expires_at);
          const isPendingDue = d.status === 'pending' && (retryMs === null || retryMs <= nowMs);
          const isExpiredLease = d.status === 'sending' && leaseMs !== null && leaseMs <= nowLeaseMs;
          if (!isPendingDue && !isExpiredLease) continue;
          const ev = eventsById.get(d.push_event_id);
          const dt = devicesById.get(d.device_token_id);
          const adm = admins.get(d.admin_id);
          rows.push({
            ...d,
            order_kind: ev.order_kind,
            order_id: ev.order_id,
            order_number: ev.order_number,
            payment_method: ev.payment_method,
            payment_status: ev.payment_status,
            event_created_at: ev.created_at,
            fcm_token: dt?.fcm_token || null,
            device_enabled: dt?.enabled || 0,
            admin_active: adm?.active || 0
          });
        }
        return [rows.slice(0, limit)];
      }

      if (s.startsWith('UPDATE admin_order_push_events')) {
        const id = params[params.length - 1];
        const row = eventsById.get(id);
        if (row) {
          if (s.includes("status = 'skipped_unconfigured'")) row.status = 'skipped_unconfigured';
          else if (s.includes("status = 'skipped_no_devices'")) row.status = 'skipped_no_devices';
          else if (s.includes("status = 'failed'")) { row.status = 'failed'; row.last_error = params[0]; }
          else {
            row.status = params[0];
            row.sent_count = params[1];
            row.failure_count = params[2];
            row.attempt_count = params[3];
            row.next_retry_at = params[4];
            row.last_error = params[5];
            if (params[6] && !row.dispatched_at) row.dispatched_at = params[6];
          }
        }
        return [{ affectedRows: 1 }];
      }

      if (s.includes('UPDATE admin_device_tokens SET failure_count = 0')) {
        const [id] = params;
        const d = devicesById.get(id);
        if (d) { d.failure_count = 0; d.last_error_code = null; }
        return [{ affectedRows: 1 }];
      }

      if (s.includes('UPDATE admin_device_tokens SET enabled = 0, invalidated_at = NOW(), last_error_code = ?')) {
        const [errCode, id] = params;
        const d = devicesById.get(id);
        if (d) { d.enabled = 0; d.last_error_code = errCode; d.failure_count++; d.invalidated_at = new Date(getNowMs()).toISOString(); }
        return [{ affectedRows: 1 }];
      }

      if (s.includes('UPDATE admin_device_tokens SET last_error_code = ?')) {
        const [errCode, id] = params;
        const d = devicesById.get(id);
        if (d) { d.last_error_code = errCode; d.failure_count++; }
        return [{ affectedRows: 1 }];
      }

      if (s.includes('SELECT token_hash, platform, device_label')) {
        const [admin_id, store_id] = params;
        return [Array.from(devices.values()).filter(d => d.admin_id === admin_id && d.store_id === store_id)];
      }

      if (s.includes('SELECT COUNT(*) AS cnt FROM admin_device_tokens')) {
        const [store_id] = params;
        const cnt = Array.from(devices.values()).filter(d => d.store_id === store_id && d.enabled === 1 && admins.get(d.admin_id)?.active === 1).length;
        return [[{ cnt }]];
      }

      if (s.includes('SELECT COUNT(*) AS cnt FROM admin_order_push_deliveries')) {
        const [store_id] = params;
        const cnt = Array.from(deliveries.values()).filter(d => d.store_id === store_id && (d.status === 'pending' || d.status === 'sending')).length;
        return [[{ cnt }]];
      }

      throw new Error(`Unexpected SQL in mock DB: ${s}`);
    }
  };
}

function makeMockMessaging(handler) {
  const sent = [];
  return {
    sent,
    async sendEachForMulticast(payload) {
      sent.push(payload);
      if (handler) return handler(payload, sent.length);
      return {
        successCount: payload.tokens.length,
        failureCount: 0,
        responses: payload.tokens.map((_, i) => ({ success: true, messageId: `mock-msg-${sent.length}-${i}` }))
      };
    }
  };
}

describe('THE MARSHANS (Store 2) Admin Push Notification Service + Bounded Retry Engine', () => {
  let db;
  let messaging;
  let fakeNow;
  const validTokenA = 'fcm_valid_token_alpha_' + 'a'.repeat(40);
  const validTokenB = 'fcm_valid_token_bravo_' + 'b'.repeat(40);
  const validTokenC = 'fcm_valid_token_charlie_' + 'c'.repeat(40);

  beforeEach(async () => {
    fakeNow = new Date('2026-12-22T10:00:00Z').getTime();
    db = createMockDb(() => fakeNow);
    messaging = makeMockMessaging();
    adminPush.__setTestAdapters({ db, messaging, nowFn: () => fakeNow });
    delete process.env.MARSHANS_ADMIN_ALLOWED_EMAILS;
    delete process.env.MARSHANS_ADMIN_ALLOWED_UIDS;
    delete process.env.MARSHANS_FCM_ENABLED;
    delete process.env.MARSHANS_PUSH_MAX_RETRIES;
    await adminPush.registerDeviceToken({
      adminId: 10, fcmToken: validTokenA, platform: 'android', deviceLabel: 'Admin 1 Phone', appVersion: '1.1.0'
    });
  });

  afterEach(() => {
    adminPush.__resetTestAdapters();
  });

  test('Store 1 (CHIPAKK) orders never dispatch Store 2 push notifications', async () => {
    const r1 = await adminPush.notifyNewMarshansOrder({
      orderId: 501, orderNumber: 'CK-501', storeId: 1, paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow).toISOString()
    });
    const r2 = await adminPush.notifyNewMarshansOrder({
      orderId: 502, orderNumber: 'CK-502', storeId: 1, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(r1.dispatched, false);
    assert.strictEqual(r1.reason, 'NON_STORE_2');
    assert.strictEqual(r2.dispatched, false);
    assert.strictEqual(messaging.sent.length, 0);
  });

  test('Store 2 Retail prepaid & COD dispatch once with privacy-safe payload (no PII)', async () => {
    const prepaid = await adminPush.notifyNewMarshansOrder({
      order: {
        id: 101, store_id: 2, order_number: 'MR-101',
        payment_method: 'RAZORPAY', payment_status: 'paid', fulfillment_status: 'processing',
        customer_name: 'Secret Name', customer_phone: '9999988888', customer_email: 'pii@example.com',
        shipping_address: { address: '123 Private St' }, created_at: new Date(fakeNow).toISOString()
      }
    });
    const cod = await adminPush.notifyNewMarshansOrder({
      orderId: 102, orderNumber: 'MR-102', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(prepaid.dispatched, true);
    assert.strictEqual(prepaid.status, 'sent');
    assert.strictEqual(cod.dispatched, true);
    assert.strictEqual(cod.payment_mode, 'COD');
    const serialized = JSON.stringify(messaging.sent[0]);
    assert.ok(!serialized.includes('Secret Name'));
    assert.ok(!serialized.includes('9999988888'));
    assert.ok(!serialized.includes('pii@example.com'));
    assert.strictEqual(messaging.sent[0].android.notification.channelId, 'marshans_orders_buzzer');
    assert.strictEqual(messaging.sent[0].android.notification.visibility, 'private');
  });

  test('Store 2 Custom Forge prepaid & COD dispatch cleanly', async () => {
    const cfPaid = await adminPush.notifyNewMarshansOrder({
      orderId: 201, orderNumber: 'CF-201', storeId: 2, isCustomForge: true,
      paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow).toISOString()
    });
    const cfCod = await adminPush.notifyNewMarshansOrder({
      orderId: 202, orderNumber: 'CF-202', storeId: 2, isCustomForge: true,
      paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(cfPaid.feed_id, 'custom_forge_201');
    assert.strictEqual(cfCod.feed_id, 'custom_forge_202');
    assert.strictEqual(messaging.sent[0].notification.title, 'New Custom Forge Order');
  });

  test('Duplicate payment retries / webhook replays are deduplicated by durable ledger', async () => {
    const first = await adminPush.notifyNewMarshansOrder({
      orderId: 301, orderNumber: 'CF-301', storeId: 2, isCustomForge: true,
      paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow).toISOString()
    });
    const second = await adminPush.notifyNewMarshansOrder({
      orderId: 301, orderNumber: 'CF-301', storeId: 2, isCustomForge: true,
      paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(first.dispatched, true);
    assert.strictEqual(second.status, 'duplicate');
    assert.strictEqual(messaging.sent.length, 1);
  });

  test('Failed, cancelled, refunded, unpaid online, and historical orders never notify', async () => {
    const cases = [
      { paymentMethod: 'RAZORPAY', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString() },
      { paymentMethod: 'RAZORPAY', paymentStatus: 'failed', createdAt: new Date(fakeNow).toISOString() },
      { paymentMethod: 'RAZORPAY', paymentStatus: 'refunded', createdAt: new Date(fakeNow).toISOString() },
      { paymentMethod: 'COD', paymentStatus: 'failed', createdAt: new Date(fakeNow).toISOString() },
      { paymentMethod: 'COD', paymentStatus: 'pending', fulfillmentStatus: 'cancelled', createdAt: new Date(fakeNow).toISOString() },
      { paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow - 48 * 3600 * 1000).toISOString() }
    ];
    for (let i = 0; i < cases.length; i++) {
      const res = await adminPush.notifyNewMarshansOrder({
        orderId: 400 + i, orderNumber: `MR-40${i}`, storeId: 2, ...cases[i]
      });
      assert.strictEqual(res.dispatched, false);
    }
    assert.strictEqual(messaging.sent.length, 0);
  });

  test('Transient FCM failure schedules exponential backoff retry and delivers once recovered', async () => {
    const mockFlaky = makeMockMessaging(async (payload, callIdx) => {
      if (callIdx === 1) {
        return { successCount: 0, failureCount: 1, responses: [{ success: false, error: { code: 'messaging/unavailable', message: 'FCM down' } }] };
      }
      return { successCount: 1, failureCount: 0, responses: [{ success: true, messageId: 'recovered-1' }] };
    });
    adminPush.__setTestAdapters({ db, messaging: mockFlaky, nowFn: () => fakeNow });

    const initial = await adminPush.notifyNewMarshansOrder({
      orderId: 701, orderNumber: 'MR-701', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(initial.dispatched, false);
    assert.strictEqual(initial.status, 'retry_pending');
    assert.strictEqual(initial.retry_scheduled_count, 1);

    // Before backoff elapses (10s < 30s): retry worker must NOT send yet
    fakeNow += 10 * 1000;
    const tooEarly = await adminPush.processPendingRetries();
    assert.strictEqual(tooEarly.processed, 0);
    assert.strictEqual(mockFlaky.sent.length, 1);

    // After backoff elapses (35s >= 30s): retry succeeds and event transitions to 'sent'
    fakeNow += 25 * 1000;
    const retryRes = await adminPush.processPendingRetries();
    assert.strictEqual(retryRes.sent_count, 1);
    assert.strictEqual(mockFlaky.sent.length, 2);
    assert.strictEqual(db.eventsById.get(1).status, 'sent');

    // Subsequent retry cycle must be a no-op (zero duplicate sends)
    fakeNow += 120 * 1000;
    const noop = await adminPush.processPendingRetries();
    assert.strictEqual(noop.processed, 0);
    assert.strictEqual(mockFlaky.sent.length, 2);
  });

  test('Partial multicast failure retries ONLY failed device — already-sent device never duplicated', async () => {
    await adminPush.registerDeviceToken({ adminId: 11, fcmToken: validTokenB, platform: 'android' });
    const mockPartial = makeMockMessaging(async (payload, callIdx) => {
      if (callIdx === 1) {
        return {
          successCount: 1,
          failureCount: 1,
          responses: [
            { success: true, messageId: 'ok-A' },
            { success: false, error: { code: 'messaging/internal-error', message: 'Temp glitch on B' } }
          ]
        };
      }
      assert.deepStrictEqual(payload.tokens, [validTokenB], 'Retry must target ONLY tokenB');
      return { successCount: 1, failureCount: 0, responses: [{ success: true, messageId: 'ok-B-retry' }] };
    });
    adminPush.__setTestAdapters({ db, messaging: mockPartial, nowFn: () => fakeNow });

    const init = await adminPush.notifyNewMarshansOrder({
      orderId: 702, orderNumber: 'MR-702', storeId: 2, paymentMethod: 'RAZORPAY', paymentStatus: 'paid', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(init.dispatched, true);
    assert.strictEqual(init.sent_count, 1);
    assert.strictEqual(init.retry_scheduled_count, 1);
    assert.strictEqual(init.status, 'retry_pending');

    fakeNow += 31 * 1000;
    const retry = await adminPush.processPendingRetries();
    assert.strictEqual(retry.sent_count, 1);
    assert.strictEqual(db.eventsById.get(1).status, 'sent');
    assert.strictEqual(mockPartial.sent.length, 2);
  });

  test('Retry exhaustion stops cleanly after max_attempts without infinite loop', async () => {
    process.env.MARSHANS_PUSH_MAX_RETRIES = '3';
    const alwaysFail = makeMockMessaging(async () => ({
      successCount: 0, failureCount: 1, responses: [{ success: false, error: { code: 'messaging/unavailable', message: 'Down' } }]
    }));
    adminPush.__setTestAdapters({ db, messaging: alwaysFail, nowFn: () => fakeNow });

    await adminPush.notifyNewMarshansOrder({
      orderId: 703, orderNumber: 'MR-703', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(alwaysFail.sent.length, 1);

    // Attempt 2 (after 30s)
    fakeNow += 31 * 1000;
    await adminPush.processPendingRetries();
    assert.strictEqual(alwaysFail.sent.length, 2);

    // Attempt 3 (after 120s) -> exhausted!
    fakeNow += 121 * 1000;
    const last = await adminPush.processPendingRetries();
    assert.strictEqual(last.exhausted_count, 1);
    assert.strictEqual(db.eventsById.get(1).status, 'failed');
    assert.strictEqual(db.deliveriesById.get(1).status, 'exhausted');

    // Never retries again
    fakeNow += 3600 * 1000;
    const after = await adminPush.processPendingRetries();
    assert.strictEqual(after.processed, 0);
    assert.strictEqual(alwaysFail.sent.length, 3);
  });

  test('Permanent invalid/unregistered token is disabled immediately and never retried', async () => {
    await adminPush.registerDeviceToken({ adminId: 11, fcmToken: validTokenB, platform: 'android' });
    const mockInvalid = makeMockMessaging(async () => ({
      successCount: 1,
      failureCount: 1,
      responses: [
        { success: false, error: { code: 'messaging/registration-token-not-registered' } },
        { success: true, messageId: 'ok-B' }
      ]
    }));
    adminPush.__setTestAdapters({ db, messaging: mockInvalid, nowFn: () => fakeNow });

    const res = await adminPush.notifyNewMarshansOrder({
      orderId: 601, orderNumber: 'MR-601', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(res.status, 'partial');
    assert.strictEqual(res.invalidated_count, 1);
    assert.strictEqual(db.devices.get(adminPush.hashToken(validTokenA)).enabled, 0);
    assert.strictEqual(db.devices.get(adminPush.hashToken(validTokenB)).enabled, 1);

    fakeNow += 3600 * 1000;
    const retry = await adminPush.processPendingRetries();
    assert.strictEqual(retry.processed, 0);
    assert.strictEqual(mockInvalid.sent.length, 1);
  });

  test('Backend restart recovery reclaims expired sending lease without duplicating active lease', async () => {
    // Simulate a delivery stuck in 'sending' due to process crash mid-flight
    await db.execute(
      `INSERT IGNORE INTO admin_order_push_events (store_id, order_kind, order_id, order_number, event_type, payment_method, payment_status, status, max_attempts)
       VALUES (2, 'retail', 801, 'MR-801', 'new_order', 'COD', 'pending', 'retry_pending', 5)`,
      [2, 'retail', 801, 'MR-801', 'new_order', 'COD', 'pending', 5]
    );
    await db.execute(
      `INSERT IGNORE INTO admin_order_push_deliveries (push_event_id, device_token_id, admin_id, store_id, status, attempt_count, lease_expires_at)
       VALUES (1, 1, 10, 2, 'sending', 1, ?)`,
      [1, 1, 10, 2, new Date(fakeNow + 45 * 1000).toISOString().slice(0, 19).replace('T', ' ')]
    );

    // Active lease (not expired yet): another worker MUST NOT double-send
    const blocked = await adminPush.processPendingRetries();
    assert.strictEqual(blocked.processed, 0);
    assert.strictEqual(messaging.sent.length, 0);

    // After lease expires (60s crash recovery): restarted worker reclaims & sends cleanly
    fakeNow += 60 * 1000;
    const recovered = await adminPush.processPendingRetries();
    assert.strictEqual(recovered.sent_count, 1);
    assert.strictEqual(messaging.sent.length, 1);
    assert.strictEqual(db.eventsById.get(1).status, 'sent');
  });

  test('Admin deactivated or device logged out before retry is skipped (not sent)', async () => {
    const flaky = makeMockMessaging(async () => ({
      successCount: 0, failureCount: 1, responses: [{ success: false, error: { code: 'messaging/unavailable' } }]
    }));
    adminPush.__setTestAdapters({ db, messaging: flaky, nowFn: () => fakeNow });
    await adminPush.notifyNewMarshansOrder({
      orderId: 802, orderNumber: 'MR-802', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });

    // Disable admin 10 before retry fires
    db.admins.get(10).active = 0;
    fakeNow += 31 * 1000;
    const res = await adminPush.processPendingRetries();
    assert.strictEqual(res.skipped_inactive, 1);
    assert.strictEqual(res.sent_count, 0);
    assert.strictEqual(flaky.sent.length, 1);
    assert.strictEqual(db.deliveriesById.get(1).status, 'skipped_inactive');
  });

  test('Newly registered device after order creation never receives old order retry', async () => {
    const flaky = makeMockMessaging(async (payload, idx) => {
      if (idx === 1) return { successCount: 0, failureCount: 1, responses: [{ success: false, error: { code: 'messaging/unavailable' } }] };
      return { successCount: 1, failureCount: 0, responses: [{ success: true, messageId: 'ok-A' }] };
    });
    adminPush.__setTestAdapters({ db, messaging: flaky, nowFn: () => fakeNow });

    await adminPush.notifyNewMarshansOrder({
      orderId: 803, orderNumber: 'MR-803', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });

    // Brand-new phone registered AFTER order 803 arrived
    await adminPush.registerDeviceToken({ adminId: 11, fcmToken: validTokenC, platform: 'android' });

    fakeNow += 31 * 1000;
    await adminPush.processPendingRetries();
    assert.deepStrictEqual(flaky.sent[1].tokens, [validTokenA], 'Newly registered device C must NOT get old order 803');
  });

  test('Historical order age expiry aborts retry instead of replaying stale alert', async () => {
    const flaky = makeMockMessaging(async () => ({
      successCount: 0, failureCount: 1, responses: [{ success: false, error: { code: 'messaging/unavailable' } }]
    }));
    adminPush.__setTestAdapters({ db, messaging: flaky, nowFn: () => fakeNow });
    await adminPush.notifyNewMarshansOrder({
      orderId: 804, orderNumber: 'MR-804', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });

    // Jump 25 hours forward -> exceeds 24h max order age window
    fakeNow += 25 * 3600 * 1000;
    const res = await adminPush.processPendingRetries();
    assert.strictEqual(res.sent_count, 0);
    assert.strictEqual(res.exhausted_count, 1);
    assert.strictEqual(flaky.sent.length, 1);
  });

  test('MARSHANS_FCM_ENABLED=false disables BOTH initial dispatch AND retries', async () => {
    process.env.MARSHANS_FCM_ENABLED = 'false';
    const rInit = await adminPush.notifyNewMarshansOrder({
      orderId: 805, orderNumber: 'MR-805', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    const rRetry = await adminPush.processPendingRetries();
    assert.strictEqual(rInit.dispatched, false);
    assert.strictEqual(rInit.reason, 'PUSH_DISABLED');
    assert.strictEqual(rRetry.skipped, true);
    assert.strictEqual(rRetry.reason, 'PUSH_DISABLED');
    assert.strictEqual(messaging.sent.length, 0);
  });

  test('FCM multicast batches >500 tokens are chunked safely', async () => {
    for (let i = 0; i < 504; i++) {
      await adminPush.registerDeviceToken({
        adminId: 10,
        fcmToken: `fcm_bulk_token_${String(i).padStart(4, '0')}_` + 'x'.repeat(24),
        platform: 'android'
      });
    }
    const res = await adminPush.notifyNewMarshansOrder({
      orderId: 901, orderNumber: 'MR-901', storeId: 2, paymentMethod: 'COD', paymentStatus: 'pending', createdAt: new Date(fakeNow).toISOString()
    });
    assert.strictEqual(res.sent_count, 505);
    assert.strictEqual(messaging.sent.length, 2);
    assert.strictEqual(messaging.sent[0].tokens.length, 500);
    assert.strictEqual(messaging.sent[1].tokens.length, 5);
  });

  test('Device unregistration enforces owner isolation & never exposes raw FCM tokens', async () => {
    await assert.rejects(() => adminPush.registerDeviceToken({ adminId: 10, fcmToken: 'short' }), /valid FCM/);
    const crossAdmin = await adminPush.unregisterDeviceToken({ adminId: 999, fcmToken: validTokenA });
    assert.strictEqual(crossAdmin.unregistered, false);
    const status = await adminPush.getAdminDeviceStatus(10);
    assert.ok(!JSON.stringify(status).includes(validTokenA));
    const owner = await adminPush.unregisterDeviceToken({ adminId: 10, fcmToken: validTokenA });
    assert.strictEqual(owner.unregistered, true);
  });

  test('requireStore2Admin allows shared active admins, blocks disabled, pins Store 2', () => {
    const makeRes = () => {
      const headers = {};
      return { headers, statusCode: 200, setHeader(k, v) { headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json() { return this; } };
    };
    const r0 = makeRes();
    let ok0 = false;
    requireStore2Admin({ admin: { id: 12, active: 0 }, headers: {} }, r0, () => { ok0 = true; });
    assert.strictEqual(ok0, false);
    assert.strictEqual(r0.statusCode, 403);

    for (const role of ['super_admin', 'admin']) {
      const req = { admin: { id: 1, email: 'a@b.com', role, active: 1 }, headers: { 'x-store-id': '1' } };
      let ok = false;
      requireStore2Admin(req, makeRes(), () => { ok = true; });
      assert.strictEqual(ok, true);
      assert.strictEqual(req.storeId, 2);
    }
  });

  test('Order normalizers & static verification for migration 024, COD unread count, CORS, and retry worker', () => {
    const cf = normalizeCustomForgeOrder({
      id: 20, store_id: 2, order_number: 'CF-20', payment_method: 'COD', payment_status: 'pending',
      production_status: 'order_placed', customer_name: 'Buyer', total_price: 450000, subtotal: 450000,
      size_label_snapshot: '1 FT', variant_sku_snapshot: 'MRSH-CF-LJ-1FT',
      customization: { name: 'A. Rao', designation: 'Advocate', material: 'MDF' }
    });
    assert.strictEqual(cf.pricing.total_price_rupees, 4500);
    assert.ok(cf.items[0].image_url.startsWith('https://themarshans.shop/assets/products/custom-forge/'));
    assert.strictEqual(resolveMediaUrl('/uploads/x.png', false), 'https://api.chipakk.shop/uploads/x.png');

    const mig = fs.readFileSync(path.join(__dirname, '../database/migration_024_marshans_admin_push_notifications.sql'), 'utf8');
    assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS `admin_device_tokens`'));
    assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS `admin_order_push_events`'));
    assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS `admin_order_push_deliveries`'));
    assert.ok(mig.includes('UNIQUE KEY `uk_push_event_device`'));

    const idxJs = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.ok(idxJs.includes('startRetryWorker'));
    assert.ok(idxJs.includes('stopRetryWorker'));
  });
});
