/**
 * Track B — WhatsApp Transactional Automation Safety Regression Suite (Offline Mocked DB + Mocked Meta Transport)
 * Zero live API calls, zero production credentials, runs on Node 22+.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const whatsappController = require('../server/controllers/whatsappController');
const orderService = require('../server/services/orderService');

function createMockRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    type() { return this; },
    send(b) { out.body = b; return this; },
    json(b) { out.body = b; return this; }
  };
}

function signMetaPayload(rawBody, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function createFakeDb() {
  const state = {
    journalMissing: false,
    failTableLookup: false,
    failOrderLookup: false,
    failCutoffLookup: false,
    failPaymentLookup: false,
    failOptOutTx: false,
    failStatusUpdate: false,
    failQaLookupNoCode: false,
    failJournalSync: false,
    simulateCasAdvanceOnce: false,
    simulateCasExhaustAlways: false,
    onPostClaimMutate: null,
    orders: new Map(),
    cfOrders: new Map(),
    payments: [],
    cfPayments: [],
    orderHistory: [],
    cfHistory: [],
    shipments: [],
    notifLogs: [],
    consentEvents: [],
    phonePrefs: new Map(),
    nextLogId: 1,
    nextEventId: 1
  };

  const execSql = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();

    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      if (state.failTableLookup) throw new Error('Simulated INFORMATION_SCHEMA DB outage');
      const present = [
        'whatsapp_consent_events',
        'whatsapp_phone_preferences',
        'fulfillment_shipments',
        'custom_forge_order_status_history'
      ];
      if (!state.journalMissing) present.push('whatsapp_notification_logs');
      const p0 = params[0] ? String(params[0]).toLowerCase() : '';
      const matched = present.filter((t) => (p0 ? t === p0 : q.includes(t))).map((t) => ({ TABLE_NAME: t }));
      return [matched];
    }

    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
      if (q.includes("TABLE_NAME = 'whatsapp_notification_logs'") && q.includes('claim_token')) {
        if (state.journalMissing) return [[]];
        return [[{ COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }]];
      }
      if (q.includes("TABLE_NAME = 'whatsapp_qa_test_logs'") && q.includes('claim_token')) {
        return [[{ COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }]];
      }
      const tbl = params[0] ? String(params[0]).toLowerCase() : '';
      if (tbl === 'orders' || tbl === 'custom_forge_orders' || q.includes("TABLE_NAME = 'orders'") || q.includes("TABLE_NAME = 'custom_forge_orders'")) {
        return [[
          'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
          'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version',
          'courier_name', 'courier', 'awb_code', 'tracking_no', 'shiprocket_status', 'etd', 'pickup_scheduled_date', 'delivered_at'
        ].map((COLUMN_NAME) => ({ COLUMN_NAME }))];
      }
      return [[]];
    }

    // Authoritative order lookups
    if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      if (state.failOrderLookup) throw new Error('Simulated order lookup DB outage');
      const [sId, id] = params;
      const o = state.orders.get(Number(id));
      return [o && Number(o.store_id) === Number(sId) ? [o] : []];
    }
    if (q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      if (state.failOrderLookup) throw new Error('Simulated CF order lookup DB outage');
      const [sId, id] = params;
      const o = state.cfOrders.get(Number(id));
      return [o && Number(o.store_id) === Number(sId) ? [o] : []];
    }
    if (q.startsWith('SELECT created_at, UNIX_TIMESTAMP(created_at)') && q.includes('FROM orders WHERE id = ?')) {
      if (state.failCutoffLookup) throw new Error('Simulated cutoff created_at lookup failure');
      const id = Number(params[0]);
      const o = state.orders.get(id);
      const sId = q.includes('store_id = 1') ? 1 : 2;
      return [o && Number(o.store_id) === sId ? [{ created_at: o.created_at, created_at_epoch_sec: o.created_at ? Math.floor(new Date(o.created_at).getTime() / 1000) : null }] : []];
    }
    if (q.startsWith('SELECT created_at, UNIX_TIMESTAMP(created_at)') && q.includes('FROM custom_forge_orders WHERE id = ?')) {
      if (state.failCutoffLookup) throw new Error('Simulated CF cutoff created_at lookup failure');
      const id = Number(params[0]);
      const o = state.cfOrders.get(id);
      return [o && Number(o.store_id) === 2 ? [{ created_at: o.created_at, created_at_epoch_sec: o.created_at ? Math.floor(new Date(o.created_at).getTime() / 1000) : null }] : []];
    }

    // orderService.getOrderById & updateOrderShipping queries
    if (q.includes('FROM orders o LEFT JOIN users u')) {
      const id = Number(params[0]);
      const sId = params.length > 1 ? Number(params[1]) : null;
      const o = state.orders.get(id);
      if (!o || (sId !== null && Number(o.store_id) !== sId)) return [[]];
      return [[o]];
    }
    if (q.startsWith('UPDATE orders SET courier = ?, tracking_no = ?, ship_date = ?, ship_notes = ? WHERE id = ?')) {
      const [courier, trackingNo, shipDate, shipNotes, id] = params;
      const o = state.orders.get(Number(id));
      if (o) {
        o.courier = courier;
        o.courier_name = courier;
        o.tracking_no = trackingNo;
        o.awb_code = trackingNo;
        o.ship_date = shipDate;
        o.ship_notes = shipNotes;
      }
      return [{ affectedRows: o ? 1 : 0 }];
    }
    if (q.includes('FROM order_items oi')) return [[]];
    if (q.includes('FROM order_status_history')) {
      const id = Number(params[0]);
      if (q.includes("UPPER(status) = 'DELIVERED'")) {
        const hits = state.orderHistory
          .filter((h) => Number(h.order_id) === id && String(h.status || '').toUpperCase() === 'DELIVERED')
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        return [hits.length ? [hits[0]] : []];
      }
      return [[]];
    }

    // Cross-order / cross-store collision queries on orders & custom_forge_orders
    if (q.includes('FROM orders WHERE (awb_code = ? OR tracking_no = ?)')) {
      const awb = String(params[0]);
      const excludeSelf = q.includes('NOT (store_id = ? AND id = ?)');
      const sId = excludeSelf ? Number(params[2]) : null;
      const selfId = excludeSelf ? Number(params[3]) : null;
      for (const o of state.orders.values()) {
        const matchAwb = String(o.awb_code || '') === awb || String(o.tracking_no || '') === awb;
        if (matchAwb && (!excludeSelf || !(Number(o.store_id) === sId && Number(o.id) === selfId))) {
          return [[{ store_id: o.store_id, id: o.id }]];
        }
      }
      return [[]];
    }
    if (q.includes('FROM custom_forge_orders WHERE (awb_code = ? OR tracking_no = ?)')) {
      const awb = String(params[0]);
      const excludeSelf = q.includes('NOT (store_id = ? AND id = ?)');
      const sId = excludeSelf ? Number(params[2]) : null;
      const selfId = excludeSelf ? Number(params[3]) : null;
      for (const o of state.cfOrders.values()) {
        const matchAwb = String(o.awb_code || '') === awb || String(o.tracking_no || '') === awb;
        if (matchAwb && (!excludeSelf || !(Number(o.store_id) === sId && Number(o.id) === selfId))) {
          return [[{ store_id: o.store_id, id: o.id }]];
        }
      }
      return [[]];
    }

    // Payments lookups
    if (q.includes('FROM payments WHERE order_id = ?')) {
      if (state.failPaymentLookup) throw new Error('Simulated payments DB outage');
      const rows = state.payments.filter((p) => Number(p.order_id) === Number(params[0]));
      return [rows];
    }
    if (q.includes('FROM custom_forge_payments WHERE order_id = ?')) {
      if (state.failPaymentLookup) throw new Error('Simulated CF payments DB outage');
      const rows = state.cfPayments.filter((p) => Number(p.order_id) === Number(params[0]));
      return [rows];
    }
    if (q.includes('FROM custom_forge_order_status_history WHERE order_id = ?')) {
      const rows = state.cfHistory.filter((h) => Number(h.order_id) === Number(params[0]));
      return [rows];
    }

    // Fulfillment shipments queries
    if (q.includes('FROM fulfillment_shipments WHERE store_id = ? AND order_id = ? AND is_custom_forge = ?')) {
      const [sId, oId, cf] = params;
      const rows = state.shipments.filter(
        (s) => Number(s.store_id) === Number(sId) && Number(s.order_id) === Number(oId) && Number(s.is_custom_forge) === Number(cf)
      );
      return [rows];
    }
    if (q.includes('FROM fulfillment_shipments WHERE awb_code = ? AND NOT (store_id = ? AND order_id = ? AND is_custom_forge = ?)')) {
      const [awb, sId, oId, cf] = params;
      const rows = state.shipments.filter(
        (s) => String(s.awb_code || '') === String(awb) &&
          !(Number(s.store_id) === Number(sId) && Number(s.order_id) === Number(oId) && Number(s.is_custom_forge) === Number(cf))
      );
      return [rows];
    }

    // Consent lookups & persistence
    if (q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in') && q.includes('FROM orders')) {
      const o = state.orders.get(Number(params[0]));
      const sId = q.includes('store_id = 1') ? 1 : 2;
      return [o && Number(o.store_id) === sId ? [o] : []];
    }
    if (q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in') && q.includes('FROM custom_forge_orders')) {
      const o = state.cfOrders.get(Number(params[0]));
      return [o && Number(o.store_id) === 2 ? [o] : []];
    }
    if (q.includes('FROM whatsapp_phone_preferences')) {
      const pref = state.phonePrefs.get(`${q.includes('store_id = 1') ? 1 : 2}:${params[0]}`);
      return [pref ? [pref] : []];
    }
    if (q.includes('FROM whatsapp_consent_events') && q.includes("consent_status = 'withdrawn'")) {
      const phone = params[0];
      const sinceMs = new Date(params[1]).getTime();
      const hit = state.consentEvents.find(
        (e) => e.phone_normalized === phone && e.consent_status === 'withdrawn' && new Date(e.created_at).getTime() >= sinceMs
      );
      return [hit ? [hit] : []];
    }
    if (q.startsWith('SELECT id FROM whatsapp_consent_events WHERE inbound_message_id = ?')) {
      const wamid = params[0];
      const hit = state.consentEvents.find((e) => e.inbound_message_id === wamid);
      return [hit ? [{ id: hit.id }] : []];
    }
    if (q.startsWith('INSERT INTO whatsapp_consent_events')) {
      const sId = q.includes('VALUES (1,') ? 1 : 2;
      const wamid = params[5];
      if (wamid && state.consentEvents.some((e) => e.inbound_message_id === wamid)) {
        const err = new Error('Duplicate inbound_message_id');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      const ev = {
        id: state.nextEventId++,
        store_id: sId,
        phone_normalized: params[0],
        consent_status: 'withdrawn',
        consent_source: params[4],
        inbound_message_id: wamid,
        created_at: params[7]
      };
      state.consentEvents.push(ev);
      return [{ insertId: ev.id }];
    }
    if (q.startsWith('INSERT INTO whatsapp_phone_preferences')) {
      if (state.failOptOutTx) {
        throw new Error('Simulated phone_preferences DB failure');
      }
      const sId = q.includes('VALUES (1,') ? 1 : 2;
      const phone = params[0];
      const ts = new Date(params[1]);
      const key = `${sId}:${phone}`;
      const prev = state.phonePrefs.get(key);
      if (!prev || !prev.last_event_timestamp || new Date(prev.last_event_timestamp).getTime() <= ts.getTime()) {
        state.phonePrefs.set(key, {
          store_id: sId,
          phone_normalized: phone,
          opted_out: 1,
          opted_out_at: ts,
          opt_out_source: params[2],
          last_event_timestamp: ts
        });
      }
      return [{ affectedRows: 1 }];
    }

    // Notification logs
    if (q.includes('FROM whatsapp_notification_logs') && q.includes('WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?')) {
      const [sId, ev, oId, cf] = params;
      const hit = state.notifLogs.find(
        (r) => r.store_id === Number(sId) && r.event_type === ev && r.order_id === Number(oId) && r.is_custom_forge === Number(cf)
      );
      return [hit ? [hit] : []];
    }
    if (q.startsWith('INSERT IGNORE INTO whatsapp_notification_logs')) {
      const [storeId, orderId, orderNumber, isCf, eventType, phone, custName, tpl, lang, tplStatus, payloadJson, claimToken, corrId, leaseSec] = params;
      const dup = state.notifLogs.find(
        (r) => r.store_id === Number(storeId) && r.event_type === eventType && r.order_id === Number(orderId) && r.is_custom_forge === Number(isCf)
      );
      if (dup) return [{ affectedRows: 0 }];
      const newRow = {
        id: state.nextLogId++,
        store_id: Number(storeId),
        order_id: Number(orderId),
        order_number: orderNumber,
        is_custom_forge: Number(isCf),
        event_type: eventType,
        recipient_phone: phone,
        customer_name: custName,
        template_name: tpl,
        template_language: lang,
        template_status: tplStatus,
        payload: payloadJson,
        meta_message_id: null,
        status: 'sending',
        error_message: null,
        claim_token: claimToken,
        correlation_id: corrId,
        lease_expires_at: new Date(Date.now() + Number(leaseSec || 30) * 1000),
        attempts: 1,
        created_at: new Date(),
        updated_at: new Date()
      };
      state.notifLogs.push(newRow);
      if (typeof state.onPostClaimMutate === 'function') {
        const cb = state.onPostClaimMutate;
        state.onPostClaimMutate = null;
        cb(state, newRow);
      }
      return [{ affectedRows: 1, insertId: state.nextLogId - 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?') && q.includes('template_name = ?') && q.includes('WHERE store_id = ? AND event_type = ?')) {
      const [phone, custName, tpl, lang, tplStatus, payloadJson, claimToken, corrId, leaseSec, storeId, ev, oId, cf, maxAtt] = params;
      const row = state.notifLogs.find(
        (r) => r.store_id === Number(storeId) && r.event_type === ev && r.order_id === Number(oId) && r.is_custom_forge === Number(cf)
      );
      if (!row) return [{ affectedRows: 0 }];
      const claimable =
        ['scheduled', 'gated', 'skipped'].includes(row.status) ||
        (['failed_definite', 'rejected'].includes(row.status) && Number(row.attempts || 0) < Number(maxAtt));
      const blockedErr = String(row.error_message || '').startsWith('EVENT_DISABLED:') ||
        String(row.error_message || '').startsWith('DISABLED:') ||
        String(row.error_message || '').startsWith('HISTORICAL_BEFORE_ACTIVATION_CUTOFF:') ||
        String(row.error_message || '').startsWith('ACTIVATION_CUTOFF_MISSING:') ||
        String(row.error_message || '').startsWith('ACTIVATION_CUTOFF_INVALID:');
      if (!claimable || blockedErr || row.meta_message_id) return [{ affectedRows: 0 }];
      row.recipient_phone = phone;
      row.customer_name = custName;
      row.template_name = tpl;
      row.template_language = lang;
      row.template_status = tplStatus;
      row.payload = payloadJson;
      row.status = 'sending';
      row.error_message = null;
      row.claim_token = claimToken;
      row.correlation_id = corrId;
      row.lease_expires_at = new Date(Date.now() + Number(leaseSec || 30) * 1000);
      row.attempts = Number(row.attempts || 0) + 1;
      if (typeof state.onPostClaimMutate === 'function') {
        const cb = state.onPostClaimMutate;
        state.onPostClaimMutate = null;
        cb(state, row);
      }
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?, customer_name = ?, payload = ?')) {
      if (state.failJournalSync) throw new Error('Simulated pre-send journal sync DB failure');
      const [rec, cName, payloadJson, sId, ev, oId, cf, claimToken] = params;
      const row = state.notifLogs.find(
        (r) => r.store_id === Number(sId) && r.event_type === ev && r.order_id === Number(oId) && r.is_custom_forge === Number(cf) &&
          r.status === 'sending' && (!claimToken || r.claim_token === claimToken) &&
          (!r.lease_expires_at || new Date(r.lease_expires_at).getTime() > Date.now())
      );
      if (!row) return [{ affectedRows: 0 }];
      row.recipient_phone = rec;
      row.customer_name = cName;
      row.payload = payloadJson;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET status = \'acceptance_uncertain\'')) {
      const id = Number(params[0]);
      const row = state.notifLogs.find((r) => r.id === id && r.status === 'sending');
      if (!row) return [{ affectedRows: 0 }];
      row.status = 'acceptance_uncertain';
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET meta_message_id = COALESCE')) {
      const [wamid, sId, ev, oId, cf, token] = params;
      const row = state.notifLogs.find(
        (r) => r.store_id === Number(sId) && r.event_type === ev && r.order_id === Number(oId) && r.is_custom_forge === Number(cf) && r.claim_token === token
      );
      if (!row) return [{ affectedRows: 0 }];
      if (!row.meta_message_id) row.meta_message_id = wamid;
      if (['sending', 'acceptance_uncertain'].includes(row.status)) {
        row.status = 'queued';
        row.error_message = null;
      }
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET claim_token = CASE')) {
      const [newStatus, errMsg, newStatus2, sId, ev, oId, cf, token] = params;
      const row = state.notifLogs.find(
        (r) => r.store_id === Number(sId) && r.event_type === ev && r.order_id === Number(oId) && r.is_custom_forge === Number(cf) && r.claim_token === token
      );
      if (!row) return [{ affectedRows: 0 }];
      if (row.status === 'sending') {
        row.status = newStatus2;
        row.error_message = errMsg;
        if (newStatus === 'skipped') row.claim_token = null;
      }
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('INSERT INTO whatsapp_notification_logs')) {
      const [storeId, orderId, orderNumber, isCf, eventType, phone, custName, tpl, lang, tplStatus, payloadJson, metaId, status, errMsg] = params;
      let row = state.notifLogs.find(
        (r) => r.store_id === Number(storeId) && r.event_type === eventType && r.order_id === Number(orderId) && r.is_custom_forge === Number(isCf)
      );
      if (!row) {
        row = {
          id: state.nextLogId++,
          store_id: Number(storeId),
          order_id: Number(orderId),
          order_number: orderNumber,
          is_custom_forge: Number(isCf),
          event_type: eventType,
          recipient_phone: phone,
          customer_name: custName,
          template_name: tpl,
          template_language: lang,
          template_status: tplStatus,
          payload: payloadJson,
          meta_message_id: metaId,
          status,
          error_message: errMsg,
          attempts: 1,
          created_at: new Date(),
          updated_at: new Date()
        };
        state.notifLogs.push(row);
      } else {
        row.status = status;
        row.error_message = errMsg;
      }
      return [{ affectedRows: 1, insertId: row.id }];
    }

    // Webhook status lookups & updates
    if (q.includes('FROM whatsapp_notification_logs WHERE meta_message_id = ?')) {
      if (state.failStatusUpdate) throw new Error('Simulated status DB lookup outage');
      const sId = q.includes('store_id = 1') ? 1 : 2;
      const row = state.notifLogs.find((r) => r.meta_message_id === params[0] && r.store_id === sId);
      return [row ? [row] : []];
    }
    if (q.includes('FROM whatsapp_notification_logs WHERE correlation_id = ?')) {
      const sId = q.includes('store_id = 1') ? 1 : 2;
      const row = state.notifLogs.find((r) => r.correlation_id === params[0] && r.store_id === sId);
      return [row ? [row] : []];
    }
    if (q.includes('FROM whatsapp_notification_logs WHERE id = ?')) {
      const sId = q.includes('store_id = 1') ? 1 : 2;
      const row = state.notifLogs.find((r) => r.id === Number(params[0]) && r.store_id === sId);
      return [row ? [row] : []];
    }
    if (q.includes('FROM whatsapp_qa_test_logs WHERE')) {
      if (state.failQaLookupNoCode) throw new Error('Codeless QA log DB timeout');
      return [[]];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET status = ?')) {
      if (state.failStatusUpdate) throw new Error('Simulated status write failure');
      const sId = q.includes('store_id = 1') ? 1 : 2;
      const hasSentAt = q.includes('sent_at = COALESCE');
      const incoming = params[0];
      const errMsg = params[1];
      const sentAt = hasSentAt ? params[2] : null;
      const id = Number(params[params.length - 2]);
      const expectedStatus = params[params.length - 1];
      const row = state.notifLogs.find((r) => r.id === id && r.store_id === sId);
      if (!row) return [{ affectedRows: 0 }];
      if (state.simulateCasExhaustAlways) return [{ affectedRows: 0 }];
      if (state.simulateCasAdvanceOnce && row.status === 'queued') {
        state.simulateCasAdvanceOnce = false;
        row.status = 'sent';
        return [{ affectedRows: 0 }];
      }
      if (row.status !== expectedStatus) return [{ affectedRows: 0 }];
      row.status = incoming;
      row.error_message = errMsg;
      if (sentAt && !row.sent_at) row.sent_at = sentAt;
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }

    if (q.includes('UPDATE whatsapp_notification_logs') && q.includes("error_message = 'CUSTOMER_OPTED_OUT'")) {
      return [{ affectedRows: 0 }];
    }

    return [[]];
  };

  return { state, execSql };
}

test('Track B Offline Regression Suite — WhatsApp Transactional Automation Safety', async (t) => {
  const origExecute = pool.execute.bind(pool);
  const origGetConn = pool.getConnection.bind(pool);
  const origEnv = { ...process.env };
  const fake = createFakeDb();
  let sentPayloads = [];

  pool.execute = fake.execSql;
  pool.getConnection = async () => {
    const snapEventsLen = fake.state.consentEvents.length;
    const snapPrefs = new Map(fake.state.phonePrefs);
    return {
      async beginTransaction() {},
      async commit() {},
      async rollback() {
        fake.state.consentEvents.length = snapEventsLen;
        fake.state.phonePrefs = snapPrefs;
      },
      execute: fake.execSql,
      release() {}
    };
  };

  function setupTestEnv() {
    fake.state.journalMissing = false;
    fake.state.failTableLookup = false;
    fake.state.failOrderLookup = false;
    fake.state.failCutoffLookup = false;
    fake.state.failPaymentLookup = false;
    fake.state.failOptOutTx = false;
    fake.state.failStatusUpdate = false;
    fake.state.simulateCasAdvanceOnce = false;
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2026-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
    process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'trackb_test_token_only';
    process.env.MARSHANS_WHATSAPP_APP_SECRET = 'trackb_app_secret';
    process.env.MARSHANS_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS = '24';
    delete process.env.CHIPAKK_WHATSAPP_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_MAX_RETRY_ATTEMPTS;

    whatsappService.clearNotificationSchemaCache();
    whatsappService.clearWebhookEventCache();
    whatsappConsentService.clearConsentSchemaCache();
    sentPayloads = [];
    whatsappService.setMetaApiTransportForTest(async (payload) => {
      sentPayloads.push(payload);
      return { statusCode: 200, body: { messages: [{ id: `wamid.tb_${sentPayloads.length}` }] } };
    });
  }

  function seedOrder(id, overrides = {}) {
    const row = {
      id,
      store_id: 2,
      order_number: `MRSH-TB-${id}`,
      customer_name: 'Aarav Buyer',
      customer_email: 'aarav@example.com',
      customer_phone: '9876543210',
      shipping_address: JSON.stringify({ name: 'Aarav Buyer', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500033' }),
      payment_method: 'RAZORPAY',
      payment_status: 'paid',
      fulfillment_status: 'PROCESSING',
      total_price: 199900,
      courier_name: null,
      courier: null,
      awb_code: null,
      tracking_no: null,
      shiprocket_status: null,
      pickup_scheduled_date: null,
      etd: null,
      delivered_at: null,
      whatsapp_opt_in: 1,
      whatsapp_feedback_opt_in: 0,
      whatsapp_consent_phone: '919876543210',
      whatsapp_consent_at: new Date(),
      created_at: new Date(),
      updated_at: new Date(),
      ...overrides
    };
    fake.state.orders.set(id, row);
    return row;
  }

  t.after(() => {
    pool.execute = origExecute;
    pool.getConnection = origGetConn;
    whatsappService.setMetaApiTransportForTest(null);
    process.env = origEnv;
  });

  await t.test('1. Missing journal fails closed; concurrent race, timeout ambiguity & bounded 4xx retry enforce single-send guarantee', async () => {
    setupTestEnv();
    const o1 = seedOrder(101, { fulfillment_status: 'SHIPPED', awb_code: 'AWB10199', courier_name: 'Delhivery' });

    // Missing journal fails closed repeatedly without calling Meta
    fake.state.journalMissing = true;
    const m1 = await whatsappService.notifyShippingUpdate({ order: o1, orderId: 101, storeId: 2 });
    const m2 = await whatsappService.notifyShippingUpdate({ order: o1, orderId: 101, storeId: 2 });
    assert.equal(m1.status, 'error');
    assert.equal(m1.reason, 'NOTIFICATION_JOURNAL_UNAVAILABLE');
    assert.equal(m2.reason, 'NOTIFICATION_JOURNAL_UNAVAILABLE');
    assert.equal(sentPayloads.length, 0);
    fake.state.journalMissing = false;
    whatsappService.clearNotificationSchemaCache();

    // Concurrent claim race sends strictly once
    whatsappService.setMetaApiTransportForTest(async (p) => {
      await new Promise((r) => setTimeout(r, 15));
      sentPayloads.push(p);
      return { statusCode: 200, body: { messages: [{ id: 'wamid.race101' }] } };
    });
    const [rA, rB] = await Promise.all([
      whatsappService.notifyShippingUpdate({ order: o1, orderId: 101, storeId: 2 }),
      whatsappService.notifyShippingUpdate({ order: o1, orderId: 101, storeId: 2 })
    ]);
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual([rA.status, rB.status].sort(), ['queued', 'skipped']);

    // Ambiguous timeout locks to acceptance_uncertain and refuses automatic retry
    const o2 = seedOrder(102, { fulfillment_status: 'SHIPPED', awb_code: 'AWB10299', courier_name: 'Delhivery' });
    let tCalls = 0;
    whatsappService.setMetaApiTransportForTest(async () => {
      tCalls++;
      const err = new Error('Socket timed out');
      err.isDefiniteRejection = false;
      err.isAmbiguousAcceptance = true;
      throw err;
    });
    const amb = await whatsappService.notifyShippingUpdate({ order: o2, orderId: 102, storeId: 2 });
    assert.equal(amb.status, 'acceptance_uncertain');
    assert.equal(amb.retry_allowed, false);
    const retryAmb = await whatsappService.notifyShippingUpdate({ order: o2, orderId: 102, storeId: 2 });
    assert.equal(retryAmb.status, 'acceptance_uncertain');
    assert.equal(tCalls, 1);

    // Bounded definite 4xx retry stops at max attempts (default 3)
    process.env.MARSHANS_WHATSAPP_MAX_RETRY_ATTEMPTS = '2';
    const o3 = seedOrder(103, { fulfillment_status: 'SHIPPED', awb_code: 'AWB10399', courier_name: 'Delhivery' });
    let defCalls = 0;
    whatsappService.setMetaApiTransportForTest(async () => {
      defCalls++;
      const err = new Error('(#131026) Message undeliverable');
      err.statusCode = 400;
      err.isDefiniteRejection = true;
      throw err;
    });
    const d1 = await whatsappService.notifyShippingUpdate({ order: o3, orderId: 103, storeId: 2 });
    const d2 = await whatsappService.notifyShippingUpdate({ order: o3, orderId: 103, storeId: 2 });
    const d3 = await whatsappService.notifyShippingUpdate({ order: o3, orderId: 103, storeId: 2 });
    assert.equal(d1.status, 'failed_definite');
    assert.equal(d2.status, 'failed_definite');
    assert.equal(d3.reason, 'CLAIM_RETRY_EXHAUSTED');
    assert.equal(defCalls, 2);
  });

  await t.test('2. Authoritative stage enforcement, orderService READY_TO_SHIP suppression & owned shipment/AWB validation', async () => {
    setupTestEnv();

    // READY_TO_SHIP edit in orderService must NOT send SHIPPING_UPDATE even with courier/tracking_no
    const oRts = seedOrder(201, { fulfillment_status: 'READY_TO_SHIP', awb_code: 'AWB20100', tracking_no: 'AWB20100', courier_name: 'Delhivery', shiprocket_status: 'PICKUP_SCHEDULED' });
    await orderService.updateOrderShipping(201, { courier: 'Delhivery', tracking_no: 'AWB20100' }, 2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentPayloads.length, 0);

    // Direct notifyShippingUpdate & notifyOrderDelivered on READY_TO_SHIP / AWB_ASSIGNED / PICKUP_SCHEDULED suppressed fail-closed
    const sRts = await whatsappService.notifyShippingUpdate({ order: { ...oRts, fulfillment_status: 'SHIPPED' }, orderId: 201, storeId: 2 });
    assert.equal(sRts.status, 'skipped');
    assert.equal(sRts.reason, 'FULFILLMENT_STAGE_NOT_SHIPPED');
    const dRts = await whatsappService.notifyOrderDelivered({ order: { ...oRts, fulfillment_status: 'DELIVERED' }, orderId: 201, storeId: 2, deliveryDate: '29 Dec 2026' });
    assert.equal(dRts.status, 'skipped');
    assert.equal(dRts.reason, 'FULFILLMENT_STAGE_NOT_DELIVERED');
    assert.equal(sentPayloads.length, 0);

    // Cross-store / conflicting caller AWB rejected cleanly
    const oShip = seedOrder(202, { fulfillment_status: 'SHIPPED', awb_code: 'AWB-OWNED-202', courier_name: 'Blue Dart', shiprocket_status: 'IN_TRANSIT' });
    fake.state.shipments.push({ id: 1, store_id: 2, order_id: 202, is_custom_forge: 0, parcel_index: 1, awb_code: 'AWB-OWNED-202', courier_name: 'Blue Dart', shipment_status: 'IN_TRANSIT' });
    fake.state.shipments.push({ id: 2, store_id: 1, order_id: 999, is_custom_forge: 0, parcel_index: 1, awb_code: 'AWB-STORE1-999', courier_name: 'Xpressbees', shipment_status: 'IN_TRANSIT' });

    const crossStoreAwb = await whatsappService.notifyShippingUpdate({ order: oShip, orderId: 202, storeId: 2, trackingInfo: { tracking_no: 'AWB-STORE1-999', courier: 'Blue Dart' } });
    assert.equal(crossStoreAwb.status, 'skipped');
    assert.equal(crossStoreAwb.tracking_reason, 'SHIPMENT_IDENTITY_MISMATCH');

    const badCourier = await whatsappService.notifyShippingUpdate({ order: oShip, orderId: 202, storeId: 2, trackingInfo: { tracking_no: 'AWB-OWNED-202', courier: 'SpoofCourier' } });
    assert.equal(badCourier.tracking_reason, 'SHIPMENT_COURIER_CONFLICT');

    // Legacy order without DB AWB rejects caller-only AWB; persisted legacy AWB works
    const oLeg = seedOrder(203, { fulfillment_status: 'SHIPPED', awb_code: null, tracking_no: null, courier_name: 'Delhivery' });
    const legUnpersisted = await whatsappService.notifyShippingUpdate({ order: oLeg, orderId: 203, storeId: 2, trackingInfo: { tracking_no: 'AWB-CALLER-ONLY', courier: 'Delhivery' } });
    assert.equal(legUnpersisted.tracking_reason, 'LEGACY_TRACKING_NOT_PERSISTED');

    const legOk = seedOrder(204, { fulfillment_status: 'SHIPPED', awb_code: 'AWB-LEG-204', tracking_no: 'AWB-LEG-204', courier_name: 'Delhivery' });
    const legRes = await whatsappService.notifyShippingUpdate({ order: legOk, orderId: 204, storeId: 2 });
    assert.equal(legRes.status, 'queued');
    assert.equal(sentPayloads.length, 1);
  });

  await t.test('3. Confirmation payment/COD acceptance, alias normalization & fail-closed cutoff error', async () => {
    setupTestEnv();

    // Unconfirmed retail COD in NEW/pending stage MUST be blocked
    seedOrder(301, { payment_method: 'COD', payment_status: 'pending', fulfillment_status: 'NEW' });
    const unconfCod = await whatsappService.notifyOrderConfirmation({ orderId: 301, storeId: 2 });
    assert.equal(unconfCod.reason, 'COD_NOT_CONFIRMED');

    // Confirmed COD alias ('CASH_ON_DELIVERY', PROCESSING, payment pending) allowed & renders 'Cash on Delivery'
    seedOrder(302, { payment_method: 'CASH_ON_DELIVERY', payment_status: 'pending', fulfillment_status: 'PROCESSING' });
    const confCodAlias = await whatsappService.notifyOrderConfirmation({ orderId: 302, storeId: 2 });
    assert.equal(confCodAlias.status, 'queued');
    assert.equal(sentPayloads[sentPayloads.length - 1].template.components[0].parameters.length, 5);
    assert.equal(sentPayloads[sentPayloads.length - 1].template.components[0].parameters[4].text, 'Cash on Delivery');

    // Prepaid paid without captured payment in `payments` MUST be blocked even if caller passes paid snapshot
    const oUnpaid = seedOrder(303, { payment_method: 'RAZORPAY', payment_status: 'paid', fulfillment_status: 'PROCESSING' });
    const noCap = await whatsappService.notifyOrderConfirmation({ order: { ...oUnpaid, payment_status: 'paid' }, orderId: 303, storeId: 2 });
    assert.equal(noCap.reason, 'PAYMENT_NOT_CAPTURED');

    // Spoofed caller paid snapshot against pending DB order MUST be blocked
    const oDbPending = seedOrder(304, { payment_method: 'RAZORPAY', payment_status: 'pending', fulfillment_status: 'NEW' });
    const spoofed = await whatsappService.notifyOrderConfirmation({ order: { ...oDbPending, payment_status: 'paid', fulfillment_status: 'PROCESSING' }, orderId: 304, storeId: 2 });
    assert.equal(spoofed.reason, 'PAYMENT_NOT_PAID');

    // Prepaid with captured payment passes cleanly
    seedOrder(305, { payment_method: 'RAZORPAY', payment_status: 'paid', fulfillment_status: 'PROCESSING' });
    fake.state.payments.push({ order_id: 305, status: 'captured', gateway_payment_id: 'pay_tb_305', amount: 199900 });
    const paidCap = await whatsappService.notifyOrderConfirmation({ orderId: 305, storeId: 2 });
    assert.equal(paidCap.status, 'queued');
    assert.equal(sentPayloads[sentPayloads.length - 1].template.components[0].parameters[4].text, 'Paid');

    // DB lookup failure on activation cutoff MUST fail closed even if caller passes fresh created_at
    seedOrder(306, { payment_method: 'COD', payment_status: 'pending', fulfillment_status: 'PROCESSING' });
    fake.state.failCutoffLookup = true;
    const cutErr = await whatsappService.notifyOrderConfirmation({
      order: { id: 306, store_id: 2, created_at: new Date(), payment_method: 'COD', payment_status: 'pending' },
      orderId: 306,
      storeId: 2
    });
    fake.state.failCutoffLookup = false;
    assert.equal(cutErr.status, 'error');
    assert.equal(cutErr.reason, 'ACTIVATION_CUTOFF_LOOKUP_FAILED');
    assert.equal(cutErr.retry_allowed, true);
  });

  await t.test('4. Multi-parcel partial vs all delivered, OFD ETA & delivered timestamp guards', async () => {
    setupTestEnv();

    // Multi-parcel: P1 DELIVERED + P2 IN_TRANSIT -> suppress ORDER_DELIVERED
    const oMp = seedOrder(401, { fulfillment_status: 'DELIVERED', delivered_at: new Date('2026-12-29T06:00:00Z') });
    fake.state.shipments.push(
      { id: 4011, store_id: 2, order_id: 401, is_custom_forge: 0, parcel_index: 1, awb_code: 'AWB401P1', courier_name: 'Delhivery', shipment_status: 'DELIVERED', updated_at: new Date('2026-12-29T05:00:00Z') },
      { id: 4012, store_id: 2, order_id: 401, is_custom_forge: 0, parcel_index: 2, awb_code: 'AWB401P2', courier_name: 'Delhivery', shipment_status: 'IN_TRANSIT', updated_at: new Date('2026-12-29T05:00:00Z') }
    );
    const partialRes = await whatsappService.notifyOrderDelivered({ order: oMp, orderId: 401, storeId: 2 });
    assert.equal(partialRes.reason, 'PARTIAL_PARCEL_DELIVERY_NOT_COMPLETE');

    // Cancel P2 (non-cancelled active parcel = P1 DELIVERED) -> ORDER_DELIVERED now eligible and sends 4 params
    fake.state.shipments.find((s) => s.id === 4012).shipment_status = 'CANCELLED';
    const allDone = await whatsappService.notifyOrderDelivered({ order: oMp, orderId: 401, storeId: 2 });
    assert.equal(allDone.status, 'queued');
    const delivParams = sentPayloads[sentPayloads.length - 1].template.components[0].parameters;
    assert.equal(delivParams.length, 4);
    assert.ok(delivParams[3].text.includes('Dec 2026'));

    // Missing delivery timestamp suppresses safely even if orders.updated_at or parcel.updated_at exist
    const oNoDelivTs = seedOrder(402, {
      fulfillment_status: 'DELIVERED',
      delivered_at: null,
      updated_at: new Date('2026-12-29T10:00:00Z')
    });
    const noTsRes = await whatsappService.notifyOrderDelivered({ order: oNoDelivTs, orderId: 402, storeId: 2 });
    assert.equal(noTsRes.reason, 'DELIVERY_DATE_UNAVAILABLE');

    // Adding authoritative order_status_history DELIVERED timestamp unlocks retry cleanly
    fake.state.orderHistory.push({ order_id: 402, status: 'DELIVERED', created_at: new Date('2026-12-28T14:30:00Z') });
    const histDelivOk = await whatsappService.notifyOrderDelivered({ order: oNoDelivTs, orderId: 402, storeId: 2 });
    assert.equal(histDelivOk.status, 'queued');

    // OFD rejects pickup_scheduled_date and unauthenticated caller hint, then succeeds once real carrier ETD exists
    const oOfd = seedOrder(403, {
      fulfillment_status: 'OUT_FOR_DELIVERY',
      shiprocket_status: 'OUT_FOR_DELIVERY',
      awb_code: 'AWB40300',
      courier_name: 'Blue Dart',
      pickup_scheduled_date: '2026-12-28',
      etd: null
    });
    const callerHintRes = await whatsappService.notifyOutForDelivery({
      order: oOfd,
      orderId: 403,
      storeId: 2,
      extraData: { expected_delivery: '30 Dec 2026', etd: '30 Dec 2026' }
    });
    assert.equal(callerHintRes.reason, 'OFD_ETA_MISSING', 'Unauthenticated caller ETA hints MUST be rejected');

    oOfd.etd = '30 Dec 2026';
    const okOfd = await whatsappService.notifyOutForDelivery({ order: oOfd, orderId: 403, storeId: 2 });
    assert.equal(okOfd.status, 'queued');
    assert.equal(sentPayloads[sentPayloads.length - 1].template.components[0].parameters.length, 6);
    assert.equal(sentPayloads[sentPayloads.length - 1].template.components[0].parameters[4].text, '30 Dec 2026');

    // Carrier-marked Shiprocket OFD payload works even without order.etd persisted yet
    const oOfdCarrier = seedOrder(404, {
      fulfillment_status: 'OUT_FOR_DELIVERY',
      shiprocket_status: 'OUT_FOR_DELIVERY',
      awb_code: 'AWB40400',
      courier_name: 'Delhivery',
      etd: null
    });
    const carrierExtra = whatsappService.markCarrierOfdPayload({ etd: '31 Dec 2026', expected_delivery: '31 Dec 2026' });
    const carrierOk = await whatsappService.notifyOutForDelivery({ order: oOfdCarrier, orderId: 404, storeId: 2, extraData: carrierExtra });
    assert.equal(carrierOk.status, 'queued');
  });

  await t.test('5. Inbound STOP transient failure returns HTTP 503 without poisoning cache & retry persists atomically; delivery status monotonic CAS', async () => {
    setupTestEnv();

    const stopBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            messages: [{ id: 'wamid.stop_retry_501', from: '919876500501', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'STOP' } }]
          }
        }]
      }]
    });
    const sig = signMetaPayload(stopBody, process.env.MARSHANS_WHATSAPP_APP_SECRET);

    // First STOP attempt hits transient DB error -> MUST return non-2xx (503) and roll back consent_events, WITHOUT caching wamid
    fake.state.failOptOutTx = true;
    const rFail = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': sig },
      rawBody: stopBody
    }, rFail);
    assert.equal(rFail.out.statusCode, 503);
    assert.equal(fake.state.consentEvents.length, 0);

    // Second identical delivery succeeds and persists opt-out
    fake.state.failOptOutTx = false;
    const rRetry = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': sig },
      rawBody: stopBody
    }, rRetry);
    assert.equal(rRetry.out.statusCode, 200);
    assert.equal(rRetry.out.body.data.opt_outs_recorded, 1);

    // Permanent invalid signature stays 401
    const rBadSig = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': 'sha256=bad' },
      rawBody: stopBody
    }, rBadSig);
    assert.equal(rBadSig.out.statusCode, 401);

    // Status webhook: CAS race recovery + transient error retryable + failed cannot regress delivered
    fake.state.notifLogs.push({
      id: 9001, store_id: 2, order_id: 9001, order_number: 'MRSH-TB-9001', is_custom_forge: 0,
      event_type: 'order_confirmation', status: 'queued', meta_message_id: 'wamid.st9001',
      correlation_id: 'mrsh:2:order_confirmation:9001:0:aa', error_message: null, attempts: 1
    });
    const deliveredPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            statuses: [{ id: 'wamid.st9001', status: 'delivered', timestamp: '1766990001' }]
          }
        }]
      }]
    });
    fake.state.failStatusUpdate = true;
    const stErr = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': signMetaPayload(deliveredPayload, process.env.MARSHANS_WHATSAPP_APP_SECRET) },
      rawBody: deliveredPayload
    }, stErr);
    assert.equal(stErr.out.statusCode, 503);

    // Retry with concurrent queued->sent CAS advance succeeds -> delivered
    fake.state.failStatusUpdate = false;
    fake.state.simulateCasAdvanceOnce = true;
    const stOk = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': signMetaPayload(deliveredPayload, process.env.MARSHANS_WHATSAPP_APP_SECRET) },
      rawBody: deliveredPayload
    }, stOk);
    assert.equal(stOk.out.statusCode, 200);
    assert.equal(stOk.out.body.data.statuses_updated, 1);
    assert.equal(fake.state.notifLogs.find((r) => r.id === 9001).status, 'delivered');

    // Subsequent failed event MUST NOT regress delivered -> ignored_stale
    const failedRes = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{
          id: '2546993972470762',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '1406196542585589' },
              statuses: [{ id: 'wamid.st9001', status: 'failed', timestamp: '1766990005', errors: [{ code: 131026, title: 'Late failed' }] }]
            }
          }]
        }]
      }
    });
    assert.equal(failedRes.ignored_stale, 1);
    assert.equal(fake.state.notifLogs.find((r) => r.id === 9001).status, 'delivered');
  });

  await t.test('6. Addendum: cutoff transient retry recovery, webhook CAS 503, codeless QA error 503, mixed batch STOP & correlation guards', async () => {
    setupTestEnv();

    // 6a. Cutoff transient failure recovery -> DB recovers -> retry succeeds cleanly with 'queued'
    seedOrder(601, { payment_method: 'COD', payment_status: 'pending', fulfillment_status: 'PROCESSING' });
    fake.state.failCutoffLookup = true;
    const cutFail = await whatsappService.notifyOrderConfirmation({ orderId: 601, storeId: 2 });
    assert.equal(cutFail.reason, 'ACTIVATION_CUTOFF_LOOKUP_FAILED');
    fake.state.failCutoffLookup = false;
    const cutRecovered = await whatsappService.notifyOrderConfirmation({ orderId: 601, storeId: 2 });
    assert.equal(cutRecovered.status, 'queued');

    // 6b. Webhook CAS exhaustion on still-advanceable row -> returns 503 (never 200 ignored_stale)
    fake.state.notifLogs.push({
      id: 9601, store_id: 2, order_id: 601, order_number: 'MRSH-TB-601', is_custom_forge: 0,
      event_type: 'shipping_update', status: 'queued', meta_message_id: 'wamid.cas601',
      correlation_id: 'mrsh:2:shipping_update:601:0:cc', error_message: null, attempts: 1
    });
    const casBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            statuses: [{ id: 'wamid.cas601', status: 'delivered', timestamp: '1766990100' }]
          }
        }]
      }]
    });
    fake.state.simulateCasExhaustAlways = true;
    const rCas503 = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': signMetaPayload(casBody, process.env.MARSHANS_WHATSAPP_APP_SECRET) },
      rawBody: casBody
    }, rCas503);
    fake.state.simulateCasExhaustAlways = false;
    assert.equal(rCas503.out.statusCode, 503);

    // 6c. QA fallback DB error WITHOUT .code MUST propagate 503 (not ACK 200)
    const unmatchedStatusBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            statuses: [{ id: 'wamid.qa_err_no_code', status: 'sent', timestamp: '1766990101' }]
          }
        }]
      }]
    });
    fake.state.failQaLookupNoCode = true;
    const rQa503 = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({
      headers: { 'x-hub-signature-256': signMetaPayload(unmatchedStatusBody, process.env.MARSHANS_WHATSAPP_APP_SECRET) },
      rawBody: unmatchedStatusBody
    }, rQa503);
    fake.state.failQaLookupNoCode = false;
    assert.equal(rQa503.out.statusCode, 503);

    // 6d. Mixed webhook batch: sibling status succeeds -> STOP transaction fails -> HTTP 503; replay persists STOP once without repeating sibling update; later send blocked
    const oMix = seedOrder(602, {
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'IN_TRANSIT',
      awb_code: 'AWB-MIX-602',
      courier_name: 'Delhivery',
      customer_phone: '9876500602',
      whatsapp_consent_phone: '919876500602'
    });
    fake.state.notifLogs.push({
      id: 9602, store_id: 2, order_id: 602, order_number: 'MRSH-TB-602', is_custom_forge: 0,
      event_type: 'order_confirmation', status: 'sent', meta_message_id: 'wamid.mix_st_602',
      correlation_id: 'mrsh:2:order_confirmation:602:0:mm', error_message: null, attempts: 1
    });
    const mixedBatchBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            statuses: [{ id: 'wamid.mix_st_602', status: 'delivered', timestamp: '1766990200' }],
            messages: [{ id: 'wamid.mix_stop_602', from: '919876500602', timestamp: String(Math.floor(Date.now() / 1000) + 10), type: 'text', text: { body: 'STOP' } }]
          }
        }]
      }]
    });
    const mixSig = signMetaPayload(mixedBatchBody, process.env.MARSHANS_WHATSAPP_APP_SECRET);
    fake.state.failOptOutTx = true;
    const mix503 = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({ headers: { 'x-hub-signature-256': mixSig }, rawBody: mixedBatchBody }, mix503);
    assert.equal(mix503.out.statusCode, 503);
    assert.equal(fake.state.notifLogs.find((r) => r.id === 9602).status, 'delivered');
    assert.equal(fake.state.consentEvents.some((e) => e.inbound_message_id === 'wamid.mix_stop_602'), false);

    fake.state.failOptOutTx = false;
    whatsappService.clearWebhookEventCache();
    const mix200 = createMockRes();
    await whatsappController.handleWhatsAppWebhookHandler({ headers: { 'x-hub-signature-256': mixSig }, rawBody: mixedBatchBody }, mix200);
    assert.equal(mix200.out.statusCode, 200);
    assert.equal(mix200.out.body.data.statuses_updated, 0, 'Replay must NOT repeat sibling status side effect');
    assert.equal(mix200.out.body.data.opt_outs_recorded, 1);

    const afterMixStop = await whatsappService.notifyShippingUpdate({ order: oMix, orderId: 602, storeId: 2 });
    assert.equal(afterMixStop.reason, 'CUSTOMER_OPTED_OUT');

    // 6e. Wrong WABA/phone, correlation mismatch, read before delivered, late sent/delivered/failed
    fake.state.notifLogs.push({
      id: 9603, store_id: 2, order_id: 603, order_number: 'MRSH-TB-603', is_custom_forge: 0,
      event_type: 'order_confirmation', status: 'queued', meta_message_id: 'wamid.corr603',
      correlation_id: 'mrsh:2:order_confirmation:603:0:expected', error_message: null, attempts: 1
    });
    const wrongWaba = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{ id: '9999999999999999', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1406196542585589' }, statuses: [{ id: 'wamid.corr603', status: 'sent', timestamp: '1766990300' }] } }] }]
      }
    });
    assert.equal(wrongWaba.ignored_foreign_accounts, 1);
    const wrongPhone = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{ id: '2546993972470762', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '8888888888888888' }, statuses: [{ id: 'wamid.corr603', status: 'sent', timestamp: '1766990300' }] } }] }]
      }
    });
    assert.equal(wrongPhone.ignored_foreign_accounts, 1);

    const badCorr = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{ id: '2546993972470762', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1406196542585589' }, statuses: [{ id: 'wamid.corr603', status: 'sent', timestamp: '1766990301', biz_opaque_callback_data: 'mrsh:2:order_confirmation:603:0:wrong' }] } }] }]
      }
    });
    assert.equal(badCorr.ignored_mismatched, 1);

    await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{ id: '2546993972470762', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1406196542585589' }, statuses: [{ id: 'wamid.corr603', status: 'read', timestamp: '1766990302' }] } }] }]
      }
    });
    const lateSequence = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{
          id: '2546993972470762',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '1406196542585589' },
              statuses: [
                { id: 'wamid.corr603', status: 'delivered', timestamp: '1766990303' },
                { id: 'wamid.corr603', status: 'sent', timestamp: '1766990304' },
                { id: 'wamid.corr603', status: 'failed', timestamp: '1766990305', errors: [{ code: 131026, title: 'Late failure' }] }
              ]
            }
          }]
        }]
      }
    });
    assert.equal(lateSequence.ignored_stale, 3);
    assert.equal(fake.state.notifLogs.find((r) => r.id === 9603).status, 'read');
  });

  await t.test('7. Post-claim JIT revalidation aborts/rebuilds cleanly, cross-order unified AWB collision fails closed & expired sending lease stays unresendable across restart', async () => {
    setupTestEnv();

    // 7a. Expired 'sending' lease across restart promotes to acceptance_uncertain and refuses resend
    seedOrder(701, { fulfillment_status: 'SHIPPED', awb_code: 'AWB70100', courier_name: 'Delhivery' });
    fake.state.notifLogs.push({
      id: 9701, store_id: 2, order_id: 701, order_number: 'MRSH-TB-701', is_custom_forge: 0,
      event_type: 'shipping_update', status: 'sending', meta_message_id: null,
      claim_token: 'dead-worker-tok', correlation_id: 'mrsh:2:shipping_update:701:0:old',
      lease_expires_at: new Date(Date.now() - 10000), attempts: 1
    });
    const restartRes = await whatsappService.notifyShippingUpdate({ orderId: 701, storeId: 2 });
    assert.equal(restartRes.status, 'acceptance_uncertain');
    assert.equal(restartRes.retry_allowed, false);
    assert.equal(sentPayloads.length, 0);

    // 7b. Post-claim JIT abort when order cancelled immediately after DB claim acquisition
    const oJitCancel = seedOrder(702, { fulfillment_status: 'SHIPPED', awb_code: 'AWB70200', courier_name: 'Blue Dart' });
    fake.state.onPostClaimMutate = () => {
      oJitCancel.fulfillment_status = 'CANCELLED';
    };
    const jitCancelled = await whatsappService.notifyShippingUpdate({ orderId: 702, storeId: 2 });
    assert.equal(jitCancelled.status, 'skipped');
    assert.equal(sentPayloads.length, 0);
    const canceledLog = fake.state.notifLogs.find((r) => r.order_id === 702 && r.event_type === 'shipping_update');
    assert.equal(canceledLog.status, 'skipped');
    assert.equal(canceledLog.claim_token, null);

    // 7c. Cross-order AWB collision on unified fulfillment_shipments path (idx_fs_awb non-unique)
    seedOrder(703, { fulfillment_status: 'SHIPPED', awb_code: 'AWB-SHARED-703', courier_name: 'Delhivery' });
    seedOrder(704, { fulfillment_status: 'SHIPPED', awb_code: 'AWB-SHARED-703', courier_name: 'Delhivery' });
    fake.state.shipments.push(
      { id: 7031, store_id: 2, order_id: 703, is_custom_forge: 0, parcel_index: 1, awb_code: 'AWB-SHARED-703', courier_name: 'Delhivery', shipment_status: 'IN_TRANSIT' },
      { id: 7041, store_id: 2, order_id: 704, is_custom_forge: 0, parcel_index: 1, awb_code: 'AWB-SHARED-703', courier_name: 'Delhivery', shipment_status: 'IN_TRANSIT' }
    );
    const collRes = await whatsappService.notifyShippingUpdate({ orderId: 703, storeId: 2 });
    assert.equal(collRes.status, 'skipped');
    assert.equal(collRes.tracking_reason, 'CROSS_ORDER_OR_STORE_AWB_CONFLICT');
    assert.equal(sentPayloads.length, 0);
  });

  await t.test('8. Pre-transport journal sync records JIT phone & payload changes under active claim, and blocks send on sync failure or lost claim', async () => {
    setupTestEnv();

    // 8a. Consent-authorized phone change + changed genuine tracking/courier after claim -> DB row matches final sent payload & recipient
    const oPhone = seedOrder(801, {
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'IN_TRANSIT',
      awb_code: 'AWB801OLD',
      courier_name: 'Delhivery',
      customer_phone: '9876500801',
      whatsapp_consent_phone: '919876500801'
    });
    fake.state.onPostClaimMutate = () => {
      oPhone.customer_phone = '9876500899';
      oPhone.whatsapp_consent_phone = '919876500899';
      oPhone.awb_code = 'AWB801NEW';
      oPhone.tracking_no = 'AWB801NEW';
      oPhone.courier_name = 'Blue Dart Air';
    };
    const res8a = await whatsappService.notifyShippingUpdate({ orderId: 801, storeId: 2 });
    assert.equal(res8a.status, 'queued');
    assert.equal(res8a.recipient, '919876500899');
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].to, '919876500899');
    const log8a = fake.state.notifLogs.find((r) => r.order_id === 801 && r.event_type === 'shipping_update');
    assert.equal(log8a.recipient_phone, '919876500899');
    const savedPayload = JSON.parse(log8a.payload);
    assert.equal(savedPayload.to, '919876500899');
    assert.equal(savedPayload.template.components[0].parameters[2].text, 'Blue Dart Air');
    assert.equal(savedPayload.template.components[0].parameters[3].text, 'AWB801NEW');
    assert.equal(savedPayload.template.components[0].parameters[4].text, 'https://shiprocket.co/tracking/AWB801NEW');

    // 8b. Durable pre-send journal sync DB failure -> zero Meta call, releases claim safely, and subsequent retry succeeds
    seedOrder(802, {
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'IN_TRANSIT',
      awb_code: 'AWB80200',
      courier_name: 'Delhivery'
    });
    fake.state.failJournalSync = true;
    const res8bFail = await whatsappService.notifyShippingUpdate({ orderId: 802, storeId: 2 });
    fake.state.failJournalSync = false;
    assert.equal(res8bFail.status, 'error');
    assert.equal(res8bFail.accepted_by_meta, false);
    assert.equal(res8bFail.retry_allowed, true);
    assert.equal(sentPayloads.length, 1);
    const log8bMid = fake.state.notifLogs.find((r) => r.order_id === 802 && r.event_type === 'shipping_update');
    assert.equal(log8bMid.status, 'skipped');
    assert.equal(log8bMid.claim_token, null);

    const res8bRetry = await whatsappService.notifyShippingUpdate({ orderId: 802, storeId: 2 });
    assert.equal(res8bRetry.status, 'queued');
    assert.equal(sentPayloads.length, 2);

    // 8c. Lost claim (claim_token rotated by another worker between claim acquisition and sync) -> zero Meta call, fails closed, does not clobber new owner
    seedOrder(803, {
      fulfillment_status: 'SHIPPED',
      shiprocket_status: 'IN_TRANSIT',
      awb_code: 'AWB80300',
      courier_name: 'Delhivery'
    });
    fake.state.onPostClaimMutate = (_st, row) => {
      row.claim_token = 'other-worker-claim-tok';
      row.recipient_phone = '919999999999';
    };
    const res8c = await whatsappService.notifyShippingUpdate({ orderId: 803, storeId: 2 });
    assert.equal(res8c.status, 'error');
    assert.equal(res8c.reason, 'PRE_SEND_CLAIM_LOST');
    assert.equal(res8c.accepted_by_meta, false);
    assert.equal(sentPayloads.length, 2);
    const log8c = fake.state.notifLogs.find((r) => r.order_id === 803 && r.event_type === 'shipping_update');
    assert.equal(log8c.status, 'sending');
    assert.equal(log8c.claim_token, 'other-worker-claim-tok');
    assert.equal(log8c.recipient_phone, '919999999999');
  });
});
