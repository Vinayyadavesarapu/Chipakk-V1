/**
 * THE MARSHANS (Store 2) — Independent Per-Event WhatsApp Activation Controls Tests
 *
 * Verifies:
 * 1. All four transactional event flags default strictly to false.
 * 2. Both master switch (MARSHANS_WHATSAPP_ENABLED) and relevant event switch are required.
 * 3. Exhaustive flag combinations + master emergency kill switch behavior.
 * 4. Independent Order Confirmation operation (Prepaid paid vs pending/failed + COD rules).
 * 5. Preservation of consent, opt-out, durable dedup, webhook correlation, and tracking safety.
 * 6. Historical order replay prevention when enabling an event.
 * 7. Feedback, isolated QA test-mode, and CHIPAKK (Store 1) behavior unchanged.
 * 8. Health & authenticated Admin WhatsApp status endpoints expose per-event states without secrets.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const { getHealth } = require('../server/controllers/healthController');
const { getWhatsAppStatusHandler } = require('../server/controllers/whatsappController');

function createHarness() {
  const state = {
    orders: new Map(),
    cfOrders: new Map(),
    payments: [],
    cfPayments: [],
    notifLogs: [],
    qaTestLogs: [],
    phonePrefs: new Map(),
    consentEvents: [],
    nextNotifId: 1
  };

  function seedOrder(base = {}, isCf = false) {
    const row = {
      id: base.id,
      store_id: base.store_id ?? 2,
      order_number: base.order_number || `MRSH-EV-${base.id}`,
      customer_name: base.customer_name || 'Meera Nair',
      customer_email: 'meera@example.com',
      customer_phone: base.customer_phone || '9876543210',
      shipping_address: JSON.stringify({
        name: base.customer_name || 'Meera Nair',
        phone: base.customer_phone || '9876543210',
        address_line1: '10 MG Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001'
      }),
      payment_method: base.payment_method || 'ONLINE',
      payment_status: base.payment_status || 'paid',
      fulfillment_status: base.fulfillment_status || 'PROCESSING',
      production_status: base.production_status || 'order_placed',
      shiprocket_status: base.shiprocket_status || null,
      awb_code: base.awb_code !== undefined ? base.awb_code : null,
      tracking_no: base.tracking_no !== undefined ? base.tracking_no : null,
      courier_name: base.courier_name || 'Delhivery Air',
      etd: base.etd !== undefined ? base.etd : '30 Dec 2026',
      delivered_at: base.delivered_at !== undefined ? base.delivered_at : new Date(),
      subtotal: 249900,
      total_price: 249900,
      whatsapp_opt_in: base.whatsapp_opt_in !== undefined ? base.whatsapp_opt_in : 1,
      whatsapp_feedback_opt_in: base.whatsapp_feedback_opt_in !== undefined ? base.whatsapp_feedback_opt_in : 0,
      whatsapp_consent_phone: base.whatsapp_consent_phone !== undefined ? base.whatsapp_consent_phone : '919876543210',
      whatsapp_consent_at: base.whatsapp_consent_at !== undefined ? base.whatsapp_consent_at : new Date(Date.now() - 60000),
      whatsapp_consent_source: 'store2_direct_prepaid',
      whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12',
      created_at: base.created_at !== undefined ? base.created_at : new Date(),
      items: [{ product_name: 'Lumo Desk Lamp', product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 foot', quantity: 1 }]
    };
    if (isCf) state.cfOrders.set(row.id, row);
    else state.orders.set(row.id, row);
    if (row.payment_status === 'paid' && base.seedPayment !== false) {
      const targetPays = isCf ? state.cfPayments : state.payments;
      targetPays.push({ order_id: row.id, status: 'captured', gateway_payment_id: `pay_ev_${row.id}`, amount: row.total_price });
    }
    return row;
  }

  async function execSql(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();

    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[
        { TABLE_NAME: 'whatsapp_notification_logs' },
        { TABLE_NAME: 'whatsapp_consent_events' },
        { TABLE_NAME: 'whatsapp_phone_preferences' },
        { TABLE_NAME: 'whatsapp_qa_test_logs' }
      ]];
    }
    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
      if (q.includes("TABLE_NAME = 'whatsapp_notification_logs'") && q.includes('claim_token')) {
        return [[{ COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }]];
      }
      if (q.includes("TABLE_NAME = 'whatsapp_qa_test_logs'") && q.includes('claim_token')) {
        return [[{ COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }]];
      }
      return [[
        { COLUMN_NAME: 'whatsapp_opt_in' },
        { COLUMN_NAME: 'whatsapp_feedback_opt_in' },
        { COLUMN_NAME: 'whatsapp_consent_phone' },
        { COLUMN_NAME: 'whatsapp_consent_at' },
        { COLUMN_NAME: 'whatsapp_consent_source' },
        { COLUMN_NAME: 'whatsapp_consent_version' }
      ]];
    }

    if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      const [sId, id] = params;
      const row = state.orders.get(Number(id));
      return [row && Number(row.store_id) === Number(sId) ? [row] : []];
    }
    if (q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
      const [sId, id] = params;
      const row = state.cfOrders.get(Number(id));
      return [row && Number(row.store_id) === Number(sId) ? [row] : []];
    }
    if (q.includes('FROM payments WHERE order_id = ?')) {
      return [state.payments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.includes('FROM custom_forge_payments WHERE order_id = ?')) {
      return [state.cfPayments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.includes('FROM custom_forge_order_status_history')) {
      return [[]];
    }

    if (q.startsWith('SELECT fulfillment_status') && q.includes('FROM orders WHERE id = ? AND store_id = 2')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [{ fulfillment_status: row.fulfillment_status, shiprocket_status: row.shiprocket_status, created_at: row.created_at }] : []];
    }
    if (q.startsWith('SELECT production_status') && q.includes('FROM custom_forge_orders WHERE id = ? AND store_id = 2')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ production_status: row.production_status, shiprocket_status: row.shiprocket_status, created_at: row.created_at }] : []];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM orders WHERE id = ?')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [{ created_at: row.created_at, created_at_epoch_sec: row.created_at ? Math.floor(new Date(row.created_at).getTime() / 1000) : null }] : []];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM custom_forge_orders WHERE id = ?')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ created_at: row.created_at, created_at_epoch_sec: row.created_at ? Math.floor(new Date(row.created_at).getTime() / 1000) : null }] : []];
    }

    if (q.includes('whatsapp_opt_in') && q.includes('FROM custom_forge_orders')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [row] : []];
    }
    if (q.includes('whatsapp_opt_in') && q.includes('FROM orders')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [row] : []];
    }

    if (q.includes('FROM whatsapp_phone_preferences')) {
      const pref = state.phonePrefs.get(params[0]);
      return [pref ? [pref] : []];
    }
    if (q.startsWith('INSERT INTO whatsapp_phone_preferences')) {
      const phone = params[0];
      const ts = params[1] ? new Date(params[1]) : new Date();
      state.phonePrefs.set(phone, {
        store_id: 2,
        phone_normalized: phone,
        opted_out: 1,
        opted_out_at: ts,
        opt_out_source: params[2],
        last_event_timestamp: ts
      });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('INSERT INTO whatsapp_consent_events')) {
      state.consentEvents.push({ id: state.consentEvents.length + 1, params });
      return [{ insertId: state.consentEvents.length }];
    }
    if (q.includes("UPDATE whatsapp_notification_logs SET status = 'skipped', error_message = 'CUSTOMER_OPTED_OUT'")) {
      return [{ affectedRows: 0 }];
    }

    if (q.includes('SELECT id, status, meta_message_id') && q.includes('FROM whatsapp_notification_logs')) {
      const [sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      return [row ? [row] : []];
    }
    if (q.startsWith('INSERT IGNORE INTO whatsapp_notification_logs')) {
      const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec] = params;
      const existing = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (existing) return [{ affectedRows: 0, insertId: 0 }];
      const row = {
        id: state.nextNotifId++,
        store_id: sId,
        order_id: oId,
        order_number: oNum,
        is_custom_forge: cf,
        event_type: ev,
        recipient_phone: rec,
        customer_name: cName,
        template_name: tpl,
        template_language: lang,
        template_status: tplStat,
        payload,
        meta_message_id: null,
        status: 'sending',
        error_message: null,
        claim_token: claimTok || null,
        correlation_id: corrId || null,
        lease_expires_at: leaseSec ? new Date(Date.now() + Number(leaseSec) * 1000) : null,
        attempts: 1,
        sent_at: null,
        created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ affectedRows: 1, insertId: row.id }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?, customer_name = ?, payload = ?')) {
      const [rec, cName, payload, sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.status === 'sending' && (!claimTok || r.claim_token === claimTok));
      if (!row) return [{ affectedRows: 0 }];
      row.recipient_phone = rec; row.customer_name = cName; row.payload = payload;
      return [{ affectedRows: 1 }];
    }
    if (q.includes('SET recipient_phone = ?, customer_name = ?, template_name = ?') && q.includes("status = 'sending'")) {
      const [rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec, sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      const errStr = String(row?.error_message || '');
      const isDisabledSkip = errStr.startsWith('EVENT_DISABLED:') || errStr.startsWith('DISABLED:') || errStr.startsWith('WhatsApp notifications are inactive');
      if (!row || !['scheduled', 'gated', 'skipped', 'failed_definite', 'rejected'].includes(row.status) || isDisabledSkip || row.meta_message_id) {
        return [{ affectedRows: 0 }];
      }
      row.recipient_phone = rec;
      row.customer_name = cName;
      row.template_name = tpl;
      row.template_language = lang;
      row.template_status = tplStat;
      row.payload = payload;
      row.status = 'sending';
      row.error_message = null;
      row.claim_token = claimTok;
      row.correlation_id = corrId;
      row.lease_expires_at = new Date(Date.now() + Number(leaseSec) * 1000);
      row.attempts = (row.attempts || 0) + 1;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('INSERT INTO whatsapp_notification_logs')) {
      const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, wamid, status, errMsg, schedAt, sentAt] = params;
      const existing = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (existing) {
        if (!['sending', 'acceptance_uncertain', 'queued', 'accepted', 'sent', 'delivered', 'read', 'failed'].includes(existing.status)) {
          existing.status = status;
          existing.error_message = errMsg;
          existing.payload = payload || existing.payload;
        }
        existing.meta_message_id = existing.meta_message_id || wamid;
        return [{ affectedRows: 1 }];
      }
      const row = {
        id: state.nextNotifId++,
        store_id: sId,
        order_id: oId,
        order_number: oNum,
        is_custom_forge: cf,
        event_type: ev,
        recipient_phone: rec,
        customer_name: cName,
        template_name: tpl,
        template_language: lang,
        template_status: tplStat,
        payload,
        meta_message_id: wamid,
        status,
        error_message: errMsg,
        claim_token: null,
        correlation_id: null,
        lease_expires_at: null,
        attempts: 1,
        scheduled_at: schedAt,
        sent_at: sentAt,
        created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ insertId: row.id }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET claim_token = CASE')) {
      const [newStatus, errMsg, newStatus2, sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.claim_token === claimTok);
      if (!row) return [{ affectedRows: 0 }];
      if (row.status === 'sending') {
        row.status = newStatus2;
        row.error_message = errMsg;
        if (newStatus === 'skipped') row.claim_token = null;
      }
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET meta_message_id = COALESCE')) {
      const [wamid, sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.claim_token === claimTok);
      if (!row) return [{ affectedRows: 0 }];
      if (['sending', 'acceptance_uncertain'].includes(row.status)) {
        row.status = 'queued';
        row.error_message = null;
      }
      row.meta_message_id = row.meta_message_id || wamid;
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM whatsapp_notification_logs WHERE meta_message_id = ? AND store_id = 2')) {
      const row = state.notifLogs.find((r) => r.meta_message_id === params[0] && r.store_id === 2);
      return [row ? [row] : []];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET status = ?,')) {
      const id = params[params.length - 2];
      const expectedStatus = params[params.length - 1];
      const row = state.notifLogs.find((r) => r.id === id && r.status === expectedStatus);
      if (row) {
        row.status = params[0];
        row.error_message = params[1];
        if (q.includes('sent_at = COALESCE')) row.sent_at = row.sent_at || params[2];
        row.lease_expires_at = null;
      }
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (q.includes('FROM whatsapp_notification_logs ORDER BY id DESC')) {
      return [state.notifLogs.slice(-25).reverse()];
    }

    if (q.startsWith('INSERT IGNORE INTO whatsapp_qa_test_logs')) {
      state.qaTestLogs.push({ test_reference: params[2], status: 'sending', claim_token: params[9] });
      return [{ affectedRows: 1, insertId: state.qaTestLogs.length }];
    }
    if (q.startsWith('UPDATE whatsapp_qa_test_logs')) {
      return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM whatsapp_qa_test_logs')) {
      return [[]];
    }

    return [[]];
  }

  return { state, execSql, seedOrder };
}

test('THE MARSHANS — Independent Per-Event WhatsApp Activation Controls', async (t) => {
  const origEnv = { ...process.env };
  const origExecute = pool.execute.bind(pool);
  const harness = createHarness();
  const sentPayloads = [];

  const resetEnvForTest = () => {
    delete process.env.MARSHANS_WHATSAPP_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_FEEDBACK_CUTOFF_AT;
    delete process.env.MARSHANS_WHATSAPP_TEST_MODE;
    delete process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST;
    delete process.env.CHIPAKK_WHATSAPP_ENABLED;
    delete process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN;

    process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'test_isolated_token';
    process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
    process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v21.0';
  };

  pool.execute = harness.execSql;
  whatsappConsentService.clearConsentSchemaCache();
  whatsappService.clearNotificationSchemaCache();
  whatsappService.clearWebhookEventCache();
  whatsappService.setMetaApiTransportForTest(async (payload) => {
    sentPayloads.push(payload);
    return { statusCode: 200, body: { messages: [{ id: `wamid.ev_${sentPayloads.length}` }] } };
  });

  t.after(() => {
    pool.execute = origExecute;
    whatsappService.setMetaApiTransportForTest(null);
    whatsappService.clearNotificationSchemaCache();
    whatsappConsentService.clearConsentSchemaCache();
    whatsappService.clearWebhookEventCache();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  await t.test('1. All four event flags default strictly to false and require master + event switch', () => {
    resetEnvForTest();
    const cfgDefault = whatsappService.getConfig(2);
    assert.equal(cfgDefault.isEnabled, false);
    assert.equal(cfgDefault.eventFlags.order_confirmation, false);
    assert.equal(cfgDefault.eventFlags.shipping_update, false);
    assert.equal(cfgDefault.eventFlags.out_for_delivery, false);
    assert.equal(cfgDefault.eventFlags.order_delivered, false);
    assert.equal(cfgDefault.eventFlags.customer_feedback, false);
    assert.equal(cfgDefault.isSendingActive, false);
    assert.equal(cfgDefault.activationState, 'DISABLED');

    // Enabling master alone keeps all events inactive (NO_EVENTS_ENABLED)
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    const cfgMasterOnly = whatsappService.getConfig(2);
    assert.equal(cfgMasterOnly.isSendingActive, false);
    assert.equal(cfgMasterOnly.activationState, 'NO_EVENTS_ENABLED');
    assert.equal(whatsappService.isSendingActive(2), false);
    for (const ev of Object.values(whatsappService.EVENT_TYPES)) {
      assert.equal(whatsappService.isSendingActive(2, ev), false);
      assert.equal(cfgMasterOnly.eventActivation[ev].enabled, false);
      assert.equal(cfgMasterOnly.eventActivation[ev].sending_active, false);
    }
  });

  await t.test('2. Exhaustive flag combinations (16 states x master ON/OFF) & master emergency kill switch', async () => {
    const flagVars = [
      ['MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED', whatsappService.EVENT_TYPES.ORDER_CONFIRMATION],
      ['MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED', whatsappService.EVENT_TYPES.SHIPPING_UPDATE],
      ['MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED', whatsappService.EVENT_TYPES.OUT_FOR_DELIVERY],
      ['MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED', whatsappService.EVENT_TYPES.ORDER_DELIVERED]
    ];

    let baseId = 5000;
    for (const masterVal of ['false', 'true']) {
      for (let mask = 0; mask < 16; mask++) {
        resetEnvForTest();
        process.env.MARSHANS_WHATSAPP_ENABLED = masterVal;
        process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
        flagVars.forEach(([envName], idx) => {
          process.env[envName] = (mask & (1 << idx)) ? 'true' : 'false';
        });

        const cfg = whatsappService.getConfig(2);
        const masterOn = masterVal === 'true';
        const expectedAnyOn = masterOn && mask > 0;
        assert.equal(cfg.isSendingActive, expectedAnyOn);
        assert.equal(whatsappService.isSendingActive(2), expectedAnyOn);

        // Verify per-event state & runtime dispatch gate on all single-event masks + extreme masks
        if ([0, 1, 2, 4, 8, 15].includes(mask)) {
          const orderBase = baseId++;
          const ordConf = harness.seedOrder({ id: orderBase * 10 + 1, payment_method: 'ONLINE', payment_status: 'paid', fulfillment_status: 'PROCESSING' });
          const ordShip = harness.seedOrder({ id: orderBase * 10 + 2, fulfillment_status: 'SHIPPED', awb_code: 'SR500111' });
          const ordOfd = harness.seedOrder({ id: orderBase * 10 + 3, fulfillment_status: 'OUT_FOR_DELIVERY', awb_code: 'SR500222' });
          const ordDeliv = harness.seedOrder({ id: orderBase * 10 + 4, fulfillment_status: 'DELIVERED', awb_code: 'SR500333' });

          const before = sentPayloads.length;
          const rConf = await whatsappService.notifyOrderConfirmation({ order: ordConf, orderId: ordConf.id, storeId: 2 });
          const rShip = await whatsappService.notifyShippingUpdate({ order: ordShip, orderId: ordShip.id, storeId: 2 });
          const rOfd = await whatsappService.notifyOutForDelivery({ order: ordOfd, orderId: ordOfd.id, storeId: 2 });
          const rDeliv = await whatsappService.notifyOrderDelivered({ order: ordDeliv, orderId: ordDeliv.id, storeId: 2 });

          const expectConf = masterOn && Boolean(mask & 1);
          const expectShip = masterOn && Boolean(mask & 2);
          const expectOfd = masterOn && Boolean(mask & 4);
          const expectDeliv = masterOn && Boolean(mask & 8);

          assert.equal(rConf.status, expectConf ? 'queued' : 'skipped');
          assert.equal(rShip.status, expectShip ? 'queued' : 'skipped');
          assert.equal(rOfd.status, expectOfd ? 'queued' : 'skipped');
          assert.equal(rDeliv.status, expectDeliv ? 'queued' : 'skipped');

          if (!masterOn) {
            assert.equal(rConf.reason, 'DISABLED');
            assert.equal(rShip.reason, 'DISABLED');
          } else {
            if (!expectConf) assert.equal(rConf.reason, 'EVENT_DISABLED');
            if (!expectShip) assert.equal(rShip.reason, 'EVENT_DISABLED');
            if (!expectOfd) assert.equal(rOfd.reason, 'EVENT_DISABLED');
            if (!expectDeliv) assert.equal(rDeliv.reason, 'EVENT_DISABLED');
          }

          const expectedCalls = Number(expectConf) + Number(expectShip) + Number(expectOfd) + Number(expectDeliv);
          assert.equal(sentPayloads.length, before + expectedCalls);
        }
      }
    }
  });

  await t.test('3. Order Confirmation only mode preserves Prepaid verification, COD confirmation, and blocks other events', async () => {
    resetEnvForTest();
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'false';

    const before = sentPayloads.length;

    const paidPrepaid = harness.seedOrder({ id: 6001, payment_method: 'ONLINE', payment_status: 'paid', fulfillment_status: 'PROCESSING' });
    const pendingPrepaid = harness.seedOrder({ id: 6002, payment_method: 'ONLINE', payment_status: 'pending', fulfillment_status: 'PROCESSING' });
    const failedPrepaid = harness.seedOrder({ id: 6003, payment_method: 'ONLINE', payment_status: 'failed', fulfillment_status: 'PROCESSING' });
    const validCod = harness.seedOrder({ id: 6004, payment_method: 'COD', payment_status: 'pending', fulfillment_status: 'PROCESSING' });
    const failedCod = harness.seedOrder({ id: 6005, payment_method: 'COD', payment_status: 'failed', fulfillment_status: 'PROCESSING' });
    const validShip = harness.seedOrder({ id: 6006, fulfillment_status: 'SHIPPED', awb_code: 'SR600600', whatsapp_feedback_opt_in: 1 });
    const validOfd = harness.seedOrder({ id: 6007, fulfillment_status: 'OUT_FOR_DELIVERY', awb_code: 'SR600700', etd: '30 Dec 2026', whatsapp_feedback_opt_in: 1 });
    const validDeliv = harness.seedOrder({ id: 6008, fulfillment_status: 'DELIVERED', awb_code: 'SR600800', delivered_at: new Date(), whatsapp_feedback_opt_in: 1 });

    assert.equal((await whatsappService.notifyOrderConfirmation({ order: paidPrepaid, orderId: 6001, storeId: 2 })).status, 'queued');
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: pendingPrepaid, orderId: 6002, storeId: 2 })).reason, 'PAYMENT_NOT_PAID');
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: failedPrepaid, orderId: 6003, storeId: 2 })).reason, 'PAYMENT_NOT_PAID');
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: validCod, orderId: 6004, storeId: 2 })).status, 'queued');
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: failedCod, orderId: 6005, storeId: 2 })).reason, 'PAYMENT_NOT_PAID');

    const blockedShip = await whatsappService.notifyShippingUpdate({ order: validShip, orderId: 6006, storeId: 2 });
    const blockedOfd = await whatsappService.notifyOutForDelivery({ order: validOfd, orderId: 6007, storeId: 2 });
    const blockedDeliv = await whatsappService.notifyOrderDelivered({ order: validDeliv, orderId: 6008, storeId: 2 });
    const blockedFb = await whatsappService.notifyCustomerFeedback({ order: validDeliv, orderId: 6008, storeId: 2 });

    assert.equal(blockedShip.reason, 'EVENT_DISABLED');
    assert.equal(blockedOfd.reason, 'EVENT_DISABLED');
    assert.equal(blockedDeliv.reason, 'EVENT_DISABLED');
    assert.equal(blockedFb.reason, 'FEEDBACK_TEMPLATE_DISABLED');
    assert.equal(sentPayloads.length, before + 2);
  });

  await t.test('4. Preserves consent opt-out, duplicate prevention, webhook correlation & tracking safety', async () => {
    resetEnvForTest();
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';

    // 4a. Duplicate prevention + webhook status correlation
    const before = sentPayloads.length;
    const ord = harness.seedOrder({ id: 7001, fulfillment_status: 'PROCESSING' });
    const first = await whatsappService.notifyOrderConfirmation({ order: ord, orderId: 7001, storeId: 2 });
    const dup = await whatsappService.notifyOrderConfirmation({ order: ord, orderId: 7001, storeId: 2 });
    assert.equal(first.status, 'queued');
    assert.equal(dup.status, 'already_sent');
    assert.equal(sentPayloads.length, before + 1);

    const whRes = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{
          id: '2546993972470762',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '1406196542585589' },
              statuses: [{
                id: first.meta_message_id,
                status: 'delivered',
                timestamp: String(Math.floor(Date.now() / 1000)),
                biz_opaque_callback_data: first.correlation_id
              }]
            }
          }]
        }]
      }
    });
    assert.equal(whRes.statuses_updated, 1);

    // 4b. Customer STOP opt-out blocks Order Confirmation even when active
    const optedOutPhone = '9876507002';
    const ord2 = harness.seedOrder({
      id: 7002,
      customer_phone: optedOutPhone,
      whatsapp_consent_phone: `91${optedOutPhone}`,
      fulfillment_status: 'PROCESSING'
    });
    await whatsappConsentService.recordOptOut({
      phone: optedOutPhone,
      source: 'whatsapp_inbound_stop',
      inboundMessageId: 'wamid.stop_ev_7002',
      eventTimestamp: new Date(Date.now() + 2000)
    });
    const blockedOpt = await whatsappService.notifyOrderConfirmation({ order: ord2, orderId: 7002, storeId: 2 });
    assert.equal(blockedOpt.reason, 'CUSTOMER_OPTED_OUT');

    // 4c. Deployed tracking safety protection preserved when SHIPPING_UPDATE_ENABLED=true
    const noAwbShip = harness.seedOrder({ id: 7003, fulfillment_status: 'SHIPPED', awb_code: null });
    const badTrackRes = await whatsappService.notifyShippingUpdate({ order: noAwbShip, orderId: 7003, storeId: 2 });
    assert.equal(badTrackRes.reason, 'TRACKING_NOT_AVAILABLE');
  });

  await t.test('5. Prevents automatic replay of historical orders when enabling an event', async () => {
    resetEnvForTest();
    const before = sentPayloads.length;

    // 5a. Post-025 order arrives while ORDER_CONFIRMATION_ENABLED=false -> logged as skipped/EVENT_DISABLED
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'false';
    const preActivationOrd = harness.seedOrder({ id: 8001, fulfillment_status: 'PROCESSING' });
    const skippedRes = await whatsappService.notifyOrderConfirmation({ order: preActivationOrd, orderId: 8001, storeId: 2 });
    assert.equal(skippedRes.status, 'skipped');
    assert.equal(skippedRes.reason, 'EVENT_DISABLED');

    // Turn ON ORDER_CONFIRMATION_ENABLED=true -> replaying that same pre-activation order is blocked!
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    const replayBlocked = await whatsappService.notifyOrderConfirmation({ order: preActivationOrd, orderId: 8001, storeId: 2 });
    assert.equal(replayBlocked.status, 'skipped');
    assert.equal(replayBlocked.reason, 'HISTORICAL_EVENT_DISABLED');

    // 5b. Pre-Migration-025 historical order (NULL consent) stays blocked
    const nullConsentHistOrd = harness.seedOrder({
      id: 8002,
      whatsapp_opt_in: null,
      whatsapp_consent_phone: null,
      whatsapp_consent_at: null,
      fulfillment_status: 'PROCESSING'
    });
    const histNullRes = await whatsappService.notifyOrderConfirmation({ order: nullConsentHistOrd, orderId: 8002, storeId: 2 });
    assert.equal(histNullRes.reason, 'CONSENT_NOT_GRANTED');

    // 5c. Already-progressed historical order (DELIVERED/SHIPPED) stays blocked for late confirmation
    const progressedHistOrd = harness.seedOrder({ id: 8003, fulfillment_status: 'DELIVERED' });
    const progressedRes = await whatsappService.notifyOrderConfirmation({ order: progressedHistOrd, orderId: 8003, storeId: 2 });
    assert.equal(progressedRes.reason, 'FULFILLMENT_STAGE_STALE');

    // 5d. Historical order from 48h ago with NO existing notification log stays blocked
    const oldUnloggedOrd = harness.seedOrder({
      id: 8005,
      fulfillment_status: 'PROCESSING',
      created_at: new Date(Date.now() - 48 * 3600 * 1000)
    });
    const oldUnloggedRes = await whatsappService.notifyOrderConfirmation({ order: oldUnloggedOrd, orderId: 8005, storeId: 2 });
    assert.equal(oldUnloggedRes.status, 'skipped');
    assert.equal(oldUnloggedRes.reason, 'HISTORICAL_ORDER_TOO_OLD');

    // 5e. Disabled shipping/OFD records do NOT interfere with future legitimate events on the same order
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    const multiStageOrd = harness.seedOrder({ id: 8006, fulfillment_status: 'PROCESSING', awb_code: 'SR800600' });
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: multiStageOrd, orderId: 8006, storeId: 2 })).status, 'queued');
    multiStageOrd.fulfillment_status = 'SHIPPED';
    assert.equal((await whatsappService.notifyShippingUpdate({ order: multiStageOrd, orderId: 8006, storeId: 2 })).reason, 'EVENT_DISABLED');
    multiStageOrd.fulfillment_status = 'OUT_FOR_DELIVERY';
    assert.equal((await whatsappService.notifyOutForDelivery({ order: multiStageOrd, orderId: 8006, storeId: 2 })).reason, 'EVENT_DISABLED');
    multiStageOrd.fulfillment_status = 'DELIVERED';
    assert.equal((await whatsappService.notifyOrderDelivered({ order: multiStageOrd, orderId: 8006, storeId: 2 })).status, 'queued');

    // 5f. Brand-new order placed AFTER activation sends immediately
    const freshOrd = harness.seedOrder({ id: 8004, fulfillment_status: 'PROCESSING' });
    const freshRes = await whatsappService.notifyOrderConfirmation({ order: freshOrd, orderId: 8004, storeId: 2 });
    assert.equal(freshRes.status, 'queued');
    assert.equal(sentPayloads.length, before + 3);
  });

  await t.test('6. Feedback, isolated QA & Store 1 CHIPAKK remain unchanged; Health & Admin Status expose per-event states safely', async () => {
    resetEnvForTest();
    // 6a. Isolated QA works under TEST_MODE=true even when master & all 4 event flags are false
    process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
    process.env.MARSHANS_WHATSAPP_TEST_MODE = 'true';
    process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST = '9876500111';
    const before = sentPayloads.length;
    const qaRes = await whatsappService.dispatchInternalQaTestMessage({
      recipientPhone: '9876500111',
      eventType: 'order_confirmation',
      actorUid: 'qa_admin_1',
      actorEmail: 'ops@themarshans.shop',
      idempotencyKey: 'ev_qa_isolated_1'
    });
    assert.equal(qaRes.ok, true);
    assert.equal(qaRes.data.status, 'queued');
    assert.equal(sentPayloads.length, before + 1);

    // 6b. Store 1 (CHIPAKK) stays completely isolated even when Store 2 master + confirmation are active
    process.env.MARSHANS_WHATSAPP_TEST_MODE = 'false';
    delete process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST;
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';

    const chipakkRes = await whatsappService.notifyOrderConfirmation({
      order: { id: 9001, store_id: 1, order_number: 'CHP-9001', payment_status: 'paid', customer_phone: '9876543210' },
      orderId: 9001,
      storeId: 1
    });
    assert.equal(chipakkRes.reason, 'STORE_ISOLATION_EXCLUDED');

    // 6c. /api/health & GET /api/admin/whatsapp/status expose per-event activation without secrets
    const app = express();
    app.get('/api/health', getHealth);
    app.get('/api/admin/whatsapp/status', getWhatsAppStatusHandler);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address();
      const fetchJson = (p) => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${p}`, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
        }).on('error', reject);
      });

      const health = await fetchJson('/api/health');
      assert.equal(health.status, 200);
      const mHealth = health.json.data.whatsapp.marshans;
      const cHealth = health.json.data.whatsapp.chipakk;
      assert.equal(mHealth.enabled, true);
      assert.equal(mHealth.sending_active, true);
      assert.equal(mHealth.events.order_confirmation.enabled, true);
      assert.equal(mHealth.events.order_confirmation.sending_active, true);
      assert.equal(mHealth.events.order_confirmation.activation_state, 'ACTIVE');
      assert.equal(mHealth.events.shipping_update.enabled, false);
      assert.equal(mHealth.events.shipping_update.sending_active, false);
      assert.equal(mHealth.events.shipping_update.activation_state, 'EVENT_DISABLED');
      assert.equal(mHealth.events.out_for_delivery.activation_state, 'EVENT_DISABLED');
      assert.equal(mHealth.events.order_delivered.activation_state, 'EVENT_DISABLED');
      assert.equal(cHealth.enabled, false);
      assert.equal(cHealth.sending_active, false);
      assert.equal(cHealth.events, undefined);
      assert.equal(JSON.stringify(health.json).includes('test_isolated_token'), false);

      const adminStatus = await fetchJson('/api/admin/whatsapp/status');
      assert.equal(adminStatus.status, 200);
      const adminData = adminStatus.json.data;
      assert.equal(adminData.event_flags.order_confirmation, true);
      assert.equal(adminData.event_flags.shipping_update, false);
      assert.equal(adminData.events.order_confirmation.activation_state, 'ACTIVE');
      assert.equal(adminData.events.shipping_update.activation_state, 'EVENT_DISABLED');
      assert.equal(adminData.stores[2].events.order_confirmation.sending_active, true);
      assert.equal(adminData.stores[1].is_enabled, false);
      assert.equal(JSON.stringify(adminStatus.json).includes('test_isolated_token'), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('7. Strict UTC activation cutoff fails closed and blocks recent historical orders across all events', async () => {
    resetEnvForTest();
    const before = sentPayloads.length;

    // 7a. Enabled Store 2 without MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT fails closed (ACTIVATION_CUTOFF_MISSING)
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    const missingCfg = whatsappService.getConfig(2);
    assert.equal(missingCfg.isSendingActive, false);
    assert.equal(missingCfg.activationState, 'ACTIVATION_CUTOFF_MISSING');
    assert.equal(missingCfg.activationCutoffConfigured, false);
    assert.equal(missingCfg.activationCutoffValid, false);
    assert.equal(missingCfg.eventActivation.order_confirmation.sending_active, false);
    assert.equal(missingCfg.eventActivation.order_confirmation.activation_state, 'ACTIVATION_CUTOFF_MISSING');
    assert.equal(whatsappService.isSendingActive(2, whatsappService.EVENT_TYPES.ORDER_CONFIRMATION), false);

    const recentAnchorMs = Date.now() - 2 * 3600 * 1000;
    const recentOrdMissingCutoff = harness.seedOrder({
      id: 9101,
      fulfillment_status: 'PROCESSING',
      created_at: new Date(recentAnchorMs + 5 * 60 * 1000)
    });
    const rMissing = await whatsappService.notifyOrderConfirmation({ order: recentOrdMissingCutoff, orderId: 9101, storeId: 2 });
    assert.equal(rMissing.status, 'skipped');
    assert.equal(rMissing.reason, 'ACTIVATION_CUTOFF_MISSING');
    assert.equal(sentPayloads.length, before);

    // 7b. Non-UTC / timezone-less / calendar-invalid cutoff values fail closed (ACTIVATION_CUTOFF_INVALID)
    for (const badCutoff of [
      '2026-12-26 04:00:00',
      '2026-12-26T04:00:00',
      '2026-12-26T09:30:00+05:30',
      '2026-12-26',
      '2026-02-30T00:00:00Z',
      'not-a-timestamp'
    ]) {
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = badCutoff;
      const badCfg = whatsappService.getConfig(2);
      assert.equal(badCfg.isSendingActive, false, `Expected false for bad cutoff '${badCutoff}'`);
      assert.equal(badCfg.activationState, 'ACTIVATION_CUTOFF_INVALID');
      assert.equal(badCfg.activationCutoffValid, false);
      const rInvalid = await whatsappService.notifyOrderConfirmation({ order: recentOrdMissingCutoff, orderId: 9101, storeId: 2 });
      assert.equal(rInvalid.status, 'skipped');
      assert.equal(rInvalid.reason, 'ACTIVATION_CUTOFF_INVALID');
    }
    assert.equal(sentPayloads.length, before);

    // 7c. Fixed UTC cutoff blocks recent pre-cutoff orders (1 min and 2h old, zero prior logs, valid consent) across ALL 5 Store 2 events + Custom Forge
    const fixedCutoffDate = new Date(Date.now() - 3 * 3600 * 1000);
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = fixedCutoffDate.toISOString();
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'true';

    const validCfg = whatsappService.getConfig(2);
    assert.equal(validCfg.isSendingActive, true);
    assert.equal(validCfg.activationCutoffConfigured, true);
    assert.equal(validCfg.activationCutoffValid, true);
    assert.equal(validCfg.activationCutoffAt, fixedCutoffDate.toISOString());

    const recentRetailPre = harness.seedOrder({
      id: 9102,
      order_number: 'MRSH-EV-9102',
      fulfillment_status: 'PROCESSING',
      awb_code: 'SR910200',
      whatsapp_feedback_opt_in: 1,
      created_at: new Date(fixedCutoffDate.getTime() - 60 * 1000)
    });
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: recentRetailPre, orderId: 9102, storeId: 2 })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    recentRetailPre.fulfillment_status = 'SHIPPED';
    assert.equal((await whatsappService.notifyShippingUpdate({ order: recentRetailPre, orderId: 9102, storeId: 2 })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    recentRetailPre.fulfillment_status = 'OUT_FOR_DELIVERY';
    assert.equal((await whatsappService.notifyOutForDelivery({ order: recentRetailPre, orderId: 9102, storeId: 2 })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    recentRetailPre.fulfillment_status = 'DELIVERED';
    assert.equal((await whatsappService.notifyOrderDelivered({ order: recentRetailPre, orderId: 9102, storeId: 2 })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    assert.equal((await whatsappService.notifyCustomerFeedback({ order: recentRetailPre, orderId: 9102, storeId: 2 })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');

    const recentCfPre = harness.seedOrder({
      id: 9103,
      order_number: 'CF-MRSH-2026-9103',
      production_status: 'order_placed',
      awb_code: 'SR910300',
      whatsapp_feedback_opt_in: 1,
      created_at: new Date(fixedCutoffDate.getTime() - 2 * 3600 * 1000)
    }, true);
    assert.equal((await whatsappService.notifyOrderConfirmation({ order: recentCfPre, orderId: 9103, storeId: 2, isCustomForge: true })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    recentCfPre.production_status = 'shipped';
    assert.equal((await whatsappService.notifyShippingUpdate({ order: recentCfPre, orderId: 9103, storeId: 2, isCustomForge: true })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    recentCfPre.production_status = 'delivered';
    assert.equal((await whatsappService.notifyOrderDelivered({ order: recentCfPre, orderId: 9103, storeId: 2, isCustomForge: true })).reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');

    const repeatPre = await whatsappService.notifyOrderConfirmation({ order: recentCfPre, orderId: 9103, storeId: 2, isCustomForge: true });
    assert.equal(repeatPre.status, 'skipped');
    assert.equal(repeatPre.reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');

    // 7d. Missing/unverifiable order created_at fails closed (ORDER_CREATED_AT_UNAVAILABLE)
    const missingTsOrd = harness.seedOrder({
      id: 9104,
      fulfillment_status: 'PROCESSING',
      created_at: null
    });
    const rNoTs = await whatsappService.notifyOrderConfirmation({ order: missingTsOrd, orderId: 9104, storeId: 2 });
    assert.equal(rNoTs.status, 'skipped');
    assert.equal(rNoTs.reason, 'ORDER_CREATED_AT_UNAVAILABLE');
    assert.equal(sentPayloads.length, before);

    // 7e. Per-event cutoff override can tighten (never weaken) global cutoff
    const exactGlobalCutoff = new Date(Math.floor((Date.now() - 2 * 3600 * 1000) / 1000) * 1000);
    const exactOverrideCutoff = new Date(exactGlobalCutoff.getTime() + 3600 * 1000);
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = exactGlobalCutoff.toISOString();
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_CUTOFF_AT = new Date(exactGlobalCutoff.getTime() - 24 * 3600 * 1000).toISOString();
    assert.equal(whatsappService.getConfig(2).eventActivation.shipping_update.activation_cutoff_at, exactGlobalCutoff.toISOString());
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_CUTOFF_AT = exactOverrideCutoff.toISOString();
    assert.equal(whatsappService.getConfig(2).eventActivation.shipping_update.activation_cutoff_at, exactOverrideCutoff.toISOString());

    const exactBoundaryOrd = harness.seedOrder({
      id: 9105,
      fulfillment_status: 'PROCESSING',
      awb_code: 'SR910500',
      created_at: exactGlobalCutoff
    });
    const rPostConf = await whatsappService.notifyOrderConfirmation({ order: exactBoundaryOrd, orderId: 9105, storeId: 2 });
    assert.equal(rPostConf.status, 'queued');
    exactBoundaryOrd.fulfillment_status = 'SHIPPED';
    const rPreShipOverride = await whatsappService.notifyShippingUpdate({ order: exactBoundaryOrd, orderId: 9105, storeId: 2 });
    assert.equal(rPreShipOverride.status, 'skipped');
    assert.equal(rPreShipOverride.reason, 'HISTORICAL_BEFORE_ACTIVATION_CUTOFF');
    assert.equal(sentPayloads.length, before + 1);

    // 7f. Health readiness exposes cutoff metadata without leaking secrets & keeps Store 1 isolated
    const health2 = whatsappService.describeReadiness(2);
    assert.equal(health2.activation_cutoff_configured, true);
    assert.equal(health2.activation_cutoff_valid, true);
    assert.equal(health2.activation_cutoff_at, exactGlobalCutoff.toISOString());
    assert.equal(health2.events.shipping_update.activation_cutoff_at, exactOverrideCutoff.toISOString());
    const health1 = whatsappService.describeReadiness(1);
    assert.equal(health1.activation_cutoff_at, undefined);
  });
});
