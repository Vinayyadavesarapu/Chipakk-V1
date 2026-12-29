/**
 * WhatsApp Cloud API Integration Test Suite — THE MARSHANS (Store ID 2)
 * tests/test_whatsapp_lifecycle_integration.js
 *
 * Verifies all 5 Meta approved templates, event triggers, payment gates,
 * shipping lifecycle, 24h feedback scheduling, store isolation, duplicate prevention,
 * and Admin diagnostics.
 */

const assert = require('assert');
const whatsappService = require('../server/services/whatsappNotificationService');

let totalChecks = 0;
let passedChecks = 0;

function check(title, fn) {
  totalChecks++;
  try {
    fn();
    passedChecks++;
    console.log(`[PASS] ${title}`);
  } catch (err) {
    console.error(`[FAIL] ${title}: ${err.message}`);
    throw err;
  }
}

async function asyncCheck(title, fn) {
  totalChecks++;
  try {
    await fn();
    passedChecks++;
    console.log(`[PASS] ${title}`);
  } catch (err) {
    console.error(`[FAIL] ${title}: ${err.message}`);
    throw err;
  }
}

async function runTestSuite() {
  console.log('\n===============================================================');
  console.log('📱 THE MARSHANS — WHATSAPP CLOUD API & LIFECYCLE SUITE');
  console.log('===============================================================\n');

  // Backup original env
  const origEnv = { ...process.env };

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: STORE ISOLATION & BOUNDARY ENFORCEMENT
    // -------------------------------------------------------------------------
    console.log('--- SUITE 1: STRICT STORE 1 / STORE 2 ISOLATION ---');

    check('1.1 CHIPAKK_WHATSAPP_ENABLED defaults false and Store 1 NEVER inherits Store 2 credentials/approval/templates', () => {
      delete process.env.CHIPAKK_WHATSAPP_ENABLED;
      delete process.env.CHIPAKK_WHATSAPP_TEMPLATE_APPROVAL_STATUS;
      delete process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID;
      delete process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN;
      delete process.env.CHIPAKK_WHATSAPP_WABA_ID;
      delete process.env.CHIPAKK_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION;

      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = 'test_phone_id';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'test_access_token';
      process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';

      assert.strictEqual(whatsappService.isSendingActive(1), false);
      assert.strictEqual(whatsappService.isSendingActive(2), true);
      assert.strictEqual(whatsappService.isSendingActive(3), false);
      assert.strictEqual(whatsappService.isSendingActive(null), false);

      const chipakkCfg = whatsappService.getConfig(1);
      assert.strictEqual(chipakkCfg.isEnabled, false);
      assert.strictEqual(chipakkCfg.isApproved, false);
      assert.strictEqual(chipakkCfg.approvalStatus, 'PENDING');
      assert.strictEqual(chipakkCfg.phoneNumberId, '');
      assert.strictEqual(chipakkCfg.accessToken, '');
      assert.strictEqual(chipakkCfg.wabaId, '');
      assert.strictEqual(chipakkCfg.templates.order_confirmation, '');
    });

    await asyncCheck('1.2 Store 1 notifications are strictly skipped even when Store 2 is active and paid', async () => {
      const res = await whatsappService.notifyOrderConfirmation({
        order: { id: 101, store_id: 1, payment_status: 'paid', customer_phone: '9876543210' },
        orderId: 101,
        storeId: 1
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.status, 'skipped');
      assert.strictEqual(res.reason, 'STORE_ISOLATION_EXCLUDED');

      const outRes = await whatsappService.notifyOutForDelivery({
        order: { id: 102, store_id: 1, customer_phone: '9876543210' },
        orderId: 102,
        storeId: 1
      });
      assert.strictEqual(outRes.status, 'skipped');
      assert.strictEqual(outRes.reason, 'STORE_ISOLATION_EXCLUDED');
    });

    await asyncCheck('1.3 Store mismatch (Store 1 order dispatched as Store 2) is rejected cleanly', async () => {
      const mismatchRes = await whatsappService.notifyOrderConfirmation({
        order: { id: 103, store_id: 1, payment_status: 'paid', customer_phone: '9876543210' },
        orderId: 103,
        storeId: 2
      });
      assert.strictEqual(mismatchRes.status, 'skipped');
      assert.strictEqual(mismatchRes.reason, 'STORE_ISOLATION_MISMATCH');
    });

    check('1.4 Configurable Graph API version validates supported range and falls back safely to v21.0', () => {
      delete process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION;
      assert.strictEqual(whatsappService.getConfig(2).graphApiVersion, 'v21.0');
      assert.strictEqual(whatsappService.resolveGraphApiVersion('v27.0'), 'v27.0');
      assert.strictEqual(whatsappService.resolveGraphApiVersion('25.0'), 'v25.0');
      assert.strictEqual(whatsappService.resolveGraphApiVersion('v99.0'), 'v21.0');
      assert.strictEqual(whatsappService.resolveGraphApiVersion('v28.0'), 'v21.0');
      assert.strictEqual(whatsappService.resolveGraphApiVersion('bad-ver'), 'v21.0');
    });

    // -------------------------------------------------------------------------
    // SUITE 2: META TEMPLATE APPROVAL GATING & ACTIVATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 2: META TEMPLATE APPROVAL GATING & ACTIVATION ---');

    check('2.1 Default template status is PENDING when env is not set', () => {
      delete process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS;
      delete process.env.MARSHANS_WHATSAPP_ENABLED;
      const cfg = whatsappService.getConfig();
      assert.strictEqual(cfg.approvalStatus, 'PENDING');
      assert.strictEqual(cfg.isApproved, false);
      assert.strictEqual(cfg.isSendingActive, false);
    });

    check('2.2 Disabled when MARSHANS_WHATSAPP_ENABLED is false', () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '123456';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'token_abc';
      const cfg = whatsappService.getConfig();
      assert.strictEqual(cfg.activationState, 'DISABLED');
      assert.strictEqual(cfg.isSendingActive, false);
    });

    check('2.3 Missing credentials triggers CREDENTIALS_MISSING even if enabled', () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      delete process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID;
      delete process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN;
      const cfg = whatsappService.getConfig();
      assert.strictEqual(cfg.activationState, 'CREDENTIALS_MISSING');
      assert.strictEqual(cfg.isSendingActive, false);
    });

    check('2.4 Unapproved template status triggers PENDING_APPROVAL and blocks sending', () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'PENDING';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '123456';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'token_abc';
      const cfg = whatsappService.getConfig();
      assert.strictEqual(cfg.activationState, 'PENDING_APPROVAL');
      assert.strictEqual(cfg.isSendingActive, false);
    });

    check('2.5 Template status APPROVED with valid credentials enables ACTIVE sending', () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '123456';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'token_abc';
      const cfg = whatsappService.getConfig();
      assert.strictEqual(cfg.activationState, 'ACTIVE');
      assert.strictEqual(cfg.isSendingActive, true);
    });

    // -------------------------------------------------------------------------
    // SUITE 3: PAYMENT GATING & ORDER CONFIRMATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 3: PAYMENT GATING & ORDER CONFIRMATION ---');

    const { pool: suite3Pool } = require('../server/config/database');
    const origSuite3Exec = suite3Pool.execute.bind(suite3Pool);
    const suite3Orders = new Map([
      [201, { id: 201, order_number: 'MRSH-2026-201', store_id: 2, payment_method: 'ONLINE', payment_status: 'pending', fulfillment_status: 'NEW', customer_phone: '9876543210', whatsapp_opt_in: 1, whatsapp_consent_phone: '919876543210', whatsapp_consent_at: new Date(), created_at: new Date() }],
      [202, { id: 202, order_number: 'MRSH-2026-202', store_id: 2, payment_method: 'ONLINE', payment_status: 'failed', fulfillment_status: 'NEW', customer_phone: '9876543210', whatsapp_opt_in: 1, whatsapp_consent_phone: '919876543210', whatsapp_consent_at: new Date(), created_at: new Date() }]
    ]);
    const suite3CfOrders = new Map([
      [301, { id: 301, order_number: 'CF-MRSH-2026-301', store_id: 2, payment_method: 'ONLINE', payment_status: 'pending', production_status: 'order_placed', customer_phone: '9876543210', whatsapp_opt_in: 1, whatsapp_consent_phone: '919876543210', whatsapp_consent_at: new Date(), created_at: new Date() }]
    ]);
    suite3Pool.execute = async (sql, params = []) => {
      const q = String(sql);
      if (q.includes('INFORMATION_SCHEMA.TABLES')) {
        return [[{ TABLE_NAME: 'whatsapp_notification_logs' }, { TABLE_NAME: 'whatsapp_consent_events' }, { TABLE_NAME: 'whatsapp_phone_preferences' }]];
      }
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
        return [[{ COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }, { COLUMN_NAME: 'whatsapp_opt_in' }, { COLUMN_NAME: 'whatsapp_feedback_opt_in' }, { COLUMN_NAME: 'whatsapp_consent_phone' }, { COLUMN_NAME: 'whatsapp_consent_at' }, { COLUMN_NAME: 'whatsapp_consent_source' }, { COLUMN_NAME: 'whatsapp_consent_version' }]];
      }
      if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1')) {
        const o = suite3Orders.get(Number(params[1]));
        return [o && Number(o.store_id) === Number(params[0]) ? [o] : []];
      }
      if (q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
        const o = suite3CfOrders.get(Number(params[1]));
        return [o && Number(o.store_id) === Number(params[0]) ? [o] : []];
      }
      return [[]];
    };
    try {
      await asyncCheck('3.1 Pending payment order is strictly skipped for confirmation', async () => {
        const res = await whatsappService.notifyOrderConfirmation({
          order: suite3Orders.get(201),
          orderId: 201,
          storeId: 2
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'skipped');
        assert.strictEqual(res.reason, 'PAYMENT_NOT_PAID');
      });

      await asyncCheck('3.2 Failed payment order is strictly skipped for confirmation', async () => {
        const res = await whatsappService.notifyOrderConfirmation({
          order: suite3Orders.get(202),
          orderId: 202,
          storeId: 2
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'skipped');
        assert.strictEqual(res.reason, 'PAYMENT_NOT_PAID');
      });

      await asyncCheck('3.3 Custom Forge pending payment order is strictly skipped', async () => {
        const res = await whatsappService.notifyOrderConfirmation({
          order: suite3CfOrders.get(301),
          orderId: 301,
          storeId: 2,
          isCustomForge: true
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'skipped');
        assert.strictEqual(res.reason, 'PAYMENT_NOT_PAID');
      });
    } finally {
      suite3Pool.execute = origSuite3Exec;
    }

    // -------------------------------------------------------------------------
    // SUITE 4: TEMPLATE BODY PARAMETERS & PAYLOAD BUILDERS
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 4: TEMPLATE BODY PARAMETERS & PAYLOAD BUILDERS ---');

    check('4.1 Template marshans_order_confirmation parameters match approved Meta 5-param schema', () => {
      const order = {
        store_id: 2,
        order_number: 'MRSH-2026-1001',
        customer_name: 'Aditi Rao',
        total_price: 369900,
        payment_method: 'UPI',
        payment_status: 'paid',
        items: [{ product_name: 'Lady Justice Statue', finishing: '1 foot', quantity: 1 }]
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.ORDER_CONFIRMATION,
        order,
        false
      );
      assert.strictEqual(params.length, 5);
      assert.strictEqual(params[0].text, 'Aditi Rao');
      assert.strictEqual(params[1].text, 'MRSH-2026-1001');
      assert.strictEqual(params[2].text, 'Lady Justice Statue (1 foot)');
      assert.strictEqual(params[3].text, '₹3,699');
      assert.strictEqual(params[4].text, 'Paid');
    });

    check('4.1b Store 2 COD order confirmation sets Payment Status to Cash on Delivery', () => {
      const order = {
        store_id: 2,
        order_number: 'CF-MRSH-2026-COD1',
        customer_name: 'Rahul',
        total_price_paise: 411900,
        payment_method: 'COD',
        payment_status: 'pending',
        items: [{ product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 foot', quantity: 1 }]
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.ORDER_CONFIRMATION,
        order,
        true
      );
      assert.strictEqual(params.length, 5);
      assert.strictEqual(params[0].text, 'Rahul');
      assert.strictEqual(params[1].text, 'CF-MRSH-2026-COD1');
      assert.strictEqual(params[2].text, 'Lady Justice (1 foot)');
      assert.strictEqual(params[3].text, '₹4,119');
      assert.strictEqual(params[4].text, 'Cash on Delivery');
    });

    check('4.2 Template marshans_shipping_update parameters format correctly (5 params)', () => {
      const order = {
        store_id: 2,
        order_number: 'MRSH-2026-1002',
        customer_name: 'Rahul Sharma'
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.SHIPPING_UPDATE,
        order,
        false,
        { courier: 'Blue Dart', tracking_no: 'BD123456789' }
      );
      assert.strictEqual(params.length, 5);
      assert.strictEqual(params[0].text, 'Rahul Sharma');
      assert.strictEqual(params[1].text, 'MRSH-2026-1002');
      assert.strictEqual(params[2].text, 'Blue Dart');
      assert.strictEqual(params[3].text, 'BD123456789');
      assert.ok(params[4].text.includes('BD123456789'));
    });

    check('4.3 Template marshans_out_for_delivery parameters match approved Meta 6-param schema', () => {
      const order = {
        store_id: 2,
        order_number: 'MRSH-2026-1003',
        customer_name: 'Pooja Hegde',
        courier_name: 'Blue Dart',
        awb_code: 'BD998877',
        etd: '25 Dec 2026',
        shipping_address: { city: 'Bengaluru', state: 'Karnataka' }
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.OUT_FOR_DELIVERY,
        order,
        false
      );
      assert.strictEqual(params.length, 6);
      assert.strictEqual(params[0].text, 'Pooja Hegde');
      assert.strictEqual(params[1].text, 'MRSH-2026-1003');
      assert.strictEqual(params[2].text, 'Blue Dart');
      assert.strictEqual(params[3].text, 'BD998877');
      assert.strictEqual(params[4].text, '25 Dec 2026');
      assert.ok(params[5].text.includes('BD998877'));
    });

    check('4.4 Template marshans_order_delivered parameters match approved Meta 4-param schema (Product + Delivered On)', () => {
      const order = {
        store_id: 2,
        order_number: 'MRSH-2026-1004',
        customer_name: 'Vikram Seth',
        items: [{ product_name: 'Lady Justice Statue', size_label: '1.5 feet', quantity: 1 }]
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.ORDER_DELIVERED,
        order,
        false,
        { delivery_date: '25 Nov 2026' }
      );
      assert.strictEqual(params.length, 4);
      assert.strictEqual(params[0].text, 'Vikram Seth');
      assert.strictEqual(params[1].text, 'MRSH-2026-1004');
      assert.strictEqual(params[2].text, 'Lady Justice Statue (1.5 feet)');
      assert.strictEqual(params[3].text, '25 Nov 2026');
    });

    check('4.5 Template marshans_customer_feedback parameters match approved Meta 2-param schema', () => {
      const order = {
        store_id: 2,
        order_number: 'MRSH-2026-1005',
        customer_name: 'Vikram Seth'
      };
      const params = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.CUSTOMER_FEEDBACK,
        order,
        false
      );
      assert.strictEqual(params.length, 2);
      assert.strictEqual(params[0].text, 'Vikram Seth');
      assert.ok(params[1].text.includes('/review?order=MRSH-2026-1005'));
    });

    // -------------------------------------------------------------------------
    // SUITE 5: PHONE NUMBER SAFETY & NORMALIZATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 5: PHONE NUMBER SAFETY & NORMALIZATION ---');

    check('5.1 Standard 10-digit phone resolves to 91XXXXXXXXXX', () => {
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone('9876543210'), '919876543210');
    });

    check('5.2 Formatted +91 number resolves to 91XXXXXXXXXX', () => {
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone('+91 98765-43210'), '919876543210');
    });

    check('5.3 Number with leading zero resolves to 91XXXXXXXXXX', () => {
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone('09876543210'), '919876543210');
    });

    check('5.4 Invalid or missing numbers return null', () => {
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone(''), null);
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone(null), null);
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone('12345'), null);
      assert.strictEqual(whatsappService.resolveWhatsAppRecipientPhone('abcd'), null);
    });

    // -------------------------------------------------------------------------
    // SUITE 6: SHIPPING LIFECYCLE & GATED DISPATCH (WITH EXPLICIT CONSENT MOCK)
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 6: SHIPPING LIFECYCLE & GATED DISPATCH ---');

    const { pool: lifecyclePool } = require('../server/config/database');
    const whatsappConsentService = require('../server/services/whatsappConsentService');
    const origLifecycleExecute = lifecyclePool.execute.bind(lifecyclePool);

    const consentedMockOrders = new Map();
    const lifecycleLogs = [];
    const consentAtNow = new Date();
    function makeConsentedOrder(base) {
      const full = {
        whatsapp_opt_in: 1,
        whatsapp_feedback_opt_in: 1,
        whatsapp_consent_phone: '919876543210',
        whatsapp_consent_at: consentAtNow,
        whatsapp_consent_source: 'store2_direct_prepaid',
        whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12',
        created_at: consentAtNow,
        ...base
      };
      consentedMockOrders.set(Number(full.id), full);
      return full;
    }

    const createLifecyclePoolMock = () => async (sql, params = []) => {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      if (q.includes('INFORMATION_SCHEMA.TABLES')) {
        return [[
          { TABLE_NAME: 'whatsapp_notification_logs' },
          { TABLE_NAME: 'whatsapp_consent_events' },
          { TABLE_NAME: 'whatsapp_phone_preferences' }
        ]];
      }
      if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
        return [[
          { COLUMN_NAME: 'whatsapp_opt_in' }, { COLUMN_NAME: 'whatsapp_feedback_opt_in' },
          { COLUMN_NAME: 'whatsapp_consent_phone' }, { COLUMN_NAME: 'whatsapp_consent_at' },
          { COLUMN_NAME: 'whatsapp_consent_source' }, { COLUMN_NAME: 'whatsapp_consent_version' },
          { COLUMN_NAME: 'claim_token' }, { COLUMN_NAME: 'correlation_id' }, { COLUMN_NAME: 'lease_expires_at' }
        ]];
      }
      if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1') || q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
        const o = consentedMockOrders.get(Number(params[1]));
        return [o && Number(o.store_id) === Number(params[0]) ? [o] : []];
      }
      if (q.includes('FROM payments WHERE order_id = ?') || q.includes('FROM custom_forge_payments WHERE order_id = ?')) {
        const o = consentedMockOrders.get(Number(params[0]));
        return [o && o.payment_status === 'paid' ? [{ order_id: o.id, status: 'captured', gateway_payment_id: `pay_lc_${o.id}`, amount: o.total_price || 1000 }] : []];
      }
      if (q.startsWith('SELECT created_at') && (q.includes('FROM orders WHERE id = ?') || q.includes('FROM custom_forge_orders WHERE id = ?'))) {
        const o = consentedMockOrders.get(Number(params[0]));
        return [o ? [{ created_at: o.created_at, created_at_epoch_sec: Math.floor(new Date(o.created_at).getTime() / 1000) }] : []];
      }
      if (q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in')) {
        const o = consentedMockOrders.get(Number(params[0]));
        return [o ? [o] : []];
      }
      if (q.includes('FROM whatsapp_phone_preferences')) return [[]];
      if (q.includes('FROM whatsapp_notification_logs') && q.includes('WHERE store_id = ? AND event_type = ? AND order_id = ? AND is_custom_forge = ?')) {
        const [sId, ev, oId, cf] = params;
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf);
        return [r ? [r] : []];
      }
      if (q.startsWith('INSERT IGNORE INTO whatsapp_notification_logs')) {
        const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec] = params;
        if (lifecycleLogs.some((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf)) {
          return [{ affectedRows: 0 }];
        }
        lifecycleLogs.push({ id: lifecycleLogs.length + 1, store_id: sId, order_id: oId, order_number: oNum, is_custom_forge: cf, event_type: ev, recipient_phone: rec, status: 'sending', claim_token: claimTok, correlation_id: corrId, lease_expires_at: leaseSec ? new Date(Date.now() + Number(leaseSec) * 1000) : null, meta_message_id: null, attempts: 1 });
        return [{ affectedRows: 1, insertId: lifecycleLogs.length }];
      }
      if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?, customer_name = ?, payload = ?')) {
        const [rec, cName, payload, sId, ev, oId, cf, tok] = params;
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf && x.status === 'sending' && (!tok || x.claim_token === tok));
        if (!r) return [{ affectedRows: 0 }];
        r.recipient_phone = rec; r.customer_name = cName; r.payload = payload;
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE whatsapp_notification_logs SET recipient_phone = ?') && q.includes('WHERE store_id = ? AND event_type = ?')) {
        const sId = params[9], ev = params[10], oId = params[11], cf = params[12];
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf && ['scheduled', 'gated', 'skipped', 'failed_definite', 'rejected'].includes(x.status));
        if (!r) return [{ affectedRows: 0 }];
        r.status = 'sending'; r.claim_token = params[6]; r.correlation_id = params[7]; r.attempts = (r.attempts || 0) + 1;
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE whatsapp_notification_logs SET meta_message_id = COALESCE')) {
        const [wamid, sId, ev, oId, cf, tok] = params;
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf && x.claim_token === tok);
        if (!r) return [{ affectedRows: 0 }];
        r.meta_message_id = r.meta_message_id || wamid; r.status = 'queued'; r.lease_expires_at = null;
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE whatsapp_notification_logs SET claim_token = CASE')) {
        const [ns, errM, ns2, sId, ev, oId, cf, tok] = params;
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf && x.claim_token === tok);
        if (!r) return [{ affectedRows: 0 }];
        if (r.status === 'sending') { r.status = ns2; r.error_message = errM; if (ns === 'skipped') r.claim_token = null; }
        r.lease_expires_at = null;
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith('INSERT INTO whatsapp_notification_logs')) {
        const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, wamid, status, errMsg] = params;
        const r = lifecycleLogs.find((x) => x.store_id === sId && x.event_type === ev && x.order_id === oId && x.is_custom_forge === cf);
        if (r) { r.status = status; r.error_message = errMsg; return [{ affectedRows: 1 }]; }
        lifecycleLogs.push({ id: lifecycleLogs.length + 1, store_id: sId, order_id: oId, order_number: oNum, is_custom_forge: cf, event_type: ev, status, error_message: errMsg, meta_message_id: wamid, attempts: 1 });
        return [{ insertId: lifecycleLogs.length }];
      }
      return [[]];
    };

    lifecyclePool.execute = createLifecyclePoolMock();

    try {
      await asyncCheck('6.1 Shipping update dispatches in gated status when pending approval', async () => {
        process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
        process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
        process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
        process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
        process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
        process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
        process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'PENDING';
        whatsappConsentService.clearConsentSchemaCache();
        whatsappService.clearNotificationSchemaCache();

        const ord = makeConsentedOrder({
          id: 401,
          order_number: 'MRSH-2026-401',
          store_id: 2,
          fulfillment_status: 'SHIPPED',
          courier_name: 'Delhivery Air',
          awb_code: 'TRK100',
          customer_name: 'Priya',
          customer_phone: '9876543210'
        });
        const res = await whatsappService.notifyShippingUpdate({
          order: ord,
          orderId: 401,
          storeId: 2,
          trackingInfo: { courier: 'Delhivery Air', tracking_no: 'TRK100' }
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'gated');
        assert.strictEqual(res.template_name, 'marshans_shipping_update');
      });

      await asyncCheck('6.2 Out for delivery dispatches in gated status when pending approval', async () => {
        const ord = makeConsentedOrder({
          id: 402,
          order_number: 'MRSH-2026-402',
          store_id: 2,
          fulfillment_status: 'OUT_FOR_DELIVERY',
          courier_name: 'Delhivery Air',
          awb_code: 'DLV40200',
          etd: '30 Dec 2026',
          customer_name: 'Priya',
          customer_phone: '9876543210'
        });
        const res = await whatsappService.notifyOutForDelivery({
          order: ord,
          orderId: 402,
          storeId: 2,
          extraData: {
            courier: 'Delhivery Air',
            tracking_no: 'DLV40200'
          }
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'gated');
        assert.strictEqual(res.template_name, 'marshans_out_for_delivery');
      });

      await asyncCheck('6.3 Order delivered dispatches and handles 24h feedback schedule', async () => {
        const ord = makeConsentedOrder({
          id: 403,
          order_number: 'MRSH-2026-403',
          store_id: 2,
          fulfillment_status: 'DELIVERED',
          delivered_at: new Date(),
          customer_name: 'Priya',
          customer_phone: '9876543210'
        });
        const res = await whatsappService.notifyOrderDelivered({
          order: ord,
          orderId: 403,
          storeId: 2
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.status, 'gated');
        assert.strictEqual(res.template_name, 'marshans_order_delivered');
      });
    } finally {
      lifecyclePool.execute = origLifecycleExecute;
      whatsappConsentService.clearConsentSchemaCache();
    }

    // -------------------------------------------------------------------------
    // SUITE 7: ADMIN DIAGNOSTIC STATUS & SECRETS SANITIZATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 7: ADMIN DIAGNOSTIC STATUS & SECRETS SANITIZATION ---');

    await asyncCheck('7.1 getWhatsAppStatus returns safe configuration without secrets', async () => {
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = 'phone_123';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'secret_access_token_xyz';
      process.env.MARSHANS_WHATSAPP_WABA_ID = 'waba_456';

      const status = await whatsappService.getWhatsAppStatus();
      assert.strictEqual(status.store_id, 2);
      assert.strictEqual(status.store_name, 'THE MARSHANS');
      assert.strictEqual(status.phone_number_id_configured, true);
      assert.strictEqual(status.access_token_configured, true);
      assert.strictEqual(status.waba_id_configured, true);
      // Access token must NEVER be returned in response!
      assert.strictEqual(status.access_token, undefined);
      assert.strictEqual(status.accessToken, undefined);
      assert.strictEqual(JSON.stringify(status).includes('secret_access_token_xyz'), false);
    });

    // -------------------------------------------------------------------------
    // SUITE 8: NON-BLOCKING RESILIENCE
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 8: NON-BLOCKING RESILIENCE ---');

    await asyncCheck('8.1 Null or undefined parameters never throw fatal exceptions', async () => {
      const res1 = await whatsappService.notifyOrderConfirmation({ order: null, orderId: null });
      assert.strictEqual(res1.success, false);
      assert.strictEqual(res1.status, 'skipped');

      const res2 = await whatsappService.notifyShippingUpdate({ order: null, orderId: null });
      assert.strictEqual(res2.success, false);
      assert.strictEqual(res2.status, 'skipped');

      const res3 = await whatsappService.notifyOrderDelivered({ order: null, orderId: null });
      assert.strictEqual(res3.success, false);
      assert.strictEqual(res3.status, 'skipped');
    });

    // -------------------------------------------------------------------------
    // SUITE 9: STORE 2 COD + MOCKED META CLOUD API DISPATCH & IMAGE RESOLUTION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 9: STORE 2 COD DISPATCH, MOCKED META SEND & CF IMAGES ---');

    await asyncCheck('9.1 Mocked Meta transport sends 5-param confirmation for Store 2 Prepaid & COD (plus parses JSON shipping_address)', async () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = 'mock_phone_id';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'mock_access_token';

      lifecycleLogs.length = 0;
      lifecyclePool.execute = createLifecyclePoolMock();
      whatsappConsentService.clearConsentSchemaCache();
      whatsappService.clearNotificationSchemaCache();

      try {
      const sentPayloads = [];
      whatsappService.setMetaApiTransportForTest(async (payload) => {
        sentPayloads.push(payload);
        return { statusCode: 200, body: { messages: [{ id: `wamid.mock_${sentPayloads.length}` }] } };
      });

      const codRes = await whatsappService.notifyOrderConfirmation({
        order: makeConsentedOrder({
          id: 901,
          order_number: 'CF-MRSH-2026-901',
          store_id: 2,
          payment_method: 'COD',
          payment_status: 'pending',
          production_status: 'order_placed',
          total_price: 411900,
          shipping_address: JSON.stringify({ name: 'Rahul', phone: '+91 98765-43210', city: 'Hyderabad' }),
          items: [{ product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 foot', quantity: 1 }]
        }),
        orderId: 901,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(codRes.success, true);
      assert.strictEqual(codRes.status, 'queued');
      assert.strictEqual(codRes.accepted_by_meta, true);
      assert.strictEqual(codRes.delivery_confirmed, false);
      assert.strictEqual(codRes.recipient, '919876543210');

      const prepaidRes = await whatsappService.notifyOrderConfirmation({
        order: makeConsentedOrder({
          id: 902,
          order_number: 'CF-MRSH-2026-902',
          store_id: 2,
          payment_method: 'ONLINE',
          payment_status: 'paid',
          production_status: 'order_placed',
          total_price: 507900,
          customer_name: 'Rahul',
          customer_phone: '09876543210',
          items: [{ product_name_snapshot: 'Lady Justice', size_label_snapshot: '1.5 feet', quantity: 1 }]
        }),
        orderId: 902,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(prepaidRes.success, true);
      assert.strictEqual(prepaidRes.status, 'queued');
      assert.strictEqual(prepaidRes.delivery_confirmed, false);

      // notifyOutForDelivery forwards Shiprocket extraData into 6-param template payload
      process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v27.0';
      let capturedCfgVer = null;
      whatsappService.setMetaApiTransportForTest(async (payload, cfg) => {
        sentPayloads.push(payload);
        capturedCfgVer = cfg.graphApiVersion;
        return { statusCode: 200, body: { messages: [{ id: `wamid.ofd_${sentPayloads.length}` }] } };
      });
      const ofdRes = await whatsappService.notifyOutForDelivery({
        order: makeConsentedOrder({
          id: 905,
          order_number: 'MRSH-2026-905',
          store_id: 2,
          fulfillment_status: 'OUT_FOR_DELIVERY',
          courier_name: 'Delhivery Air',
          awb_code: 'DLV778899',
          etd: '26 Dec 2026',
          customer_name: 'Anita',
          customer_phone: '9876543210'
        }),
        orderId: 905,
        storeId: 2,
        extraData: {
          courier: 'Delhivery Air',
          tracking_no: 'DLV778899',
          tracking_url: 'https://shiprocket.co/tracking/DLV778899'
        }
      });
      assert.strictEqual(ofdRes.status, 'queued');
      assert.strictEqual(ofdRes.delivery_confirmed, false);
      assert.strictEqual(capturedCfgVer, 'v27.0');
      const ofdParams = sentPayloads[2].template.components[0].parameters;
      assert.strictEqual(ofdParams.length, 6);
      assert.strictEqual(ofdParams[2].text, 'Delhivery Air');
      assert.strictEqual(ofdParams[3].text, 'DLV778899');
      assert.strictEqual(ofdParams[4].text, '26 Dec 2026');
      assert.strictEqual(ofdParams[5].text, 'https://shiprocket.co/tracking/DLV778899');

      // HTTP 200 without messages[0].id records acceptance_uncertain and blocks automatic resend
      whatsappService.setMetaApiTransportForTest(async () => ({ statusCode: 200, body: {} }));
      const emptyIdRes = await whatsappService.notifyShippingUpdate({
        order: makeConsentedOrder({
          id: 906,
          order_number: 'MRSH-2026-906',
          store_id: 2,
          fulfillment_status: 'SHIPPED',
          courier_name: 'Blue Dart',
          awb_code: 'BD001',
          customer_name: 'Anita',
          customer_phone: '9876543210'
        }),
        orderId: 906,
        storeId: 2,
        trackingInfo: { courier: 'Blue Dart', tracking_no: 'BD001' }
      });
      assert.strictEqual(emptyIdRes.success, false);
      assert.strictEqual(emptyIdRes.status, 'acceptance_uncertain');
      assert.strictEqual(emptyIdRes.retry_allowed, false);

      // Failed COD order must STILL be blocked
      const failedCod = await whatsappService.notifyOrderConfirmation({
        order: makeConsentedOrder({
          id: 903,
          order_number: 'CF-MRSH-2026-903',
          store_id: 2,
          payment_method: 'COD',
          payment_status: 'failed',
          production_status: 'order_placed',
          customer_phone: '9876543210'
        }),
        orderId: 903,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(failedCod.status, 'skipped');
      assert.strictEqual(failedCod.reason, 'PAYMENT_NOT_PAID');

      assert.strictEqual(sentPayloads.length, 3);
      assert.strictEqual(sentPayloads[0].template.components[0].parameters.length, 5);
      assert.strictEqual(sentPayloads[0].template.components[0].parameters[4].text, 'Cash on Delivery');
      assert.strictEqual(sentPayloads[1].template.components[0].parameters[4].text, 'Paid');

      // Mock Meta 4xx error is classified as definite pre-accept rejection without leaking token
      whatsappService.setMetaApiTransportForTest(async () => {
        const err = new Error('(#132000) Number of parameters does not match');
        err.statusCode = 400;
        err.isDefiniteRejection = true;
        throw err;
      });
      const errRes = await whatsappService.notifyOrderConfirmation({
        order: makeConsentedOrder({
          id: 904,
          order_number: 'CF-MRSH-2026-904',
          store_id: 2,
          payment_method: 'ONLINE',
          payment_status: 'paid',
          production_status: 'order_placed',
          total_price: 227900,
          customer_name: 'Rahul',
          customer_phone: '9876543210'
        }),
        orderId: 904,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(errRes.success, false);
      assert.strictEqual(errRes.status, 'failed_definite');
      assert.strictEqual(errRes.definite_rejection, true);
      assert.ok(errRes.error.includes('132000'));
      assert.strictEqual(errRes.error.includes('mock_access_token'), false);

      delete process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION;
      whatsappService.setMetaApiTransportForTest(null);
      } finally {
        lifecyclePool.execute = origLifecycleExecute;
        whatsappConsentService.clearConsentSchemaCache();
      }
    });

    await asyncCheck('9.1b Store 2 Direct Prepaid, Direct COD & Magic Checkout hydrate customer_phone/items and prevent read duplicates', async () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = 'mock_phone_id';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'mock_access_token';
      process.env.MARSHANS_COD_ENABLED = 'true';
      process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED = 'true';
      process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
      process.env.MARSHANS_SHIPROCKET_PASSWORD = 'mock-sr-password';
      process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
      process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_wa';
      process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'secret_wa_key';

      const crypto = require('crypto');
      const { pool } = require('../server/config/database');
      const origExecute = pool.execute.bind(pool);
      const origGetConn = pool.getConnection.bind(pool);
      const origFetch = global.fetch;

      const sentEvents = [];
      let logStatus = null;
      whatsappService.setMetaApiTransportForTest(async (payload) => {
        sentEvents.push(payload);
        return { statusCode: 200, body: { messages: [{ id: `wamid.e2e_${sentEvents.length}` }] } };
      });

      const shiprocketService = require('../server/services/shiprocketService');
      shiprocketService.clearCaches();
      const magicCheckoutService = require('../server/services/magicCheckoutService');
      magicCheckoutService.clearSchemaCache();

      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'tok_sr' }) };
        if (u.includes('serviceability')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 200,
              data: {
                available_courier_companies: [{ courier_company_id: 1, courier_name: 'Blue Dart Air', rate: 80, cod_charges: 40, cod: 1, etd: '24 Dec 2026' }]
              }
            })
          };
        }
        if (u.includes('/v1/external/orders/create/adhoc')) {
          return { ok: true, status: 200, json: async () => ({ order_id: 5511, shipment_id: 6611 }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      };

      const mockSql = async (sql, params = []) => {
        const q = String(sql);
        if (q.includes("TABLE_NAME = 'whatsapp_notification_logs'")) return [[{ TABLE_NAME: 'whatsapp_notification_logs' }]];
        if (q.includes('FROM whatsapp_notification_logs')) {
          const ev = params[1];
          return (logStatus && ev === 'order_confirmation')
            ? [[{ id: 1, status: logStatus, meta_message_id: ['queued', 'read'].includes(logStatus) ? 'wamid.e2e_1' : null, attempts: 1 }]]
            : [[]];
        }
        if (q.includes('INSERT IGNORE INTO whatsapp_notification_logs')) {
          if (logStatus) return [{ affectedRows: 0 }];
          logStatus = 'sending';
          return [{ affectedRows: 1, insertId: 1 }];
        }
        if (q.includes('INSERT INTO whatsapp_notification_logs')) {
          logStatus = 'queued';
          return [{ insertId: 1 }];
        }
        if (q.includes('UPDATE whatsapp_notification_logs SET meta_message_id = COALESCE') || (q.includes('UPDATE whatsapp_notification_logs') && !q.includes("status = 'skipped'"))) {
          logStatus = 'queued';
          return [{ affectedRows: 1 }];
        }
        if (q.includes('UPDATE whatsapp_notification_logs')) {
          logStatus = 'skipped';
          return [{ affectedRows: 1 }];
        }
        if (q.includes('INFORMATION_SCHEMA.TABLES')) {
          return [[
            { TABLE_NAME: 'custom_forge_products' },
            { TABLE_NAME: 'custom_forge_product_variants' },
            { TABLE_NAME: 'custom_forge_orders' },
            { TABLE_NAME: 'whatsapp_consent_events' },
            { TABLE_NAME: 'whatsapp_phone_preferences' }
          ]];
        }
        if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return [[
            { COLUMN_NAME: 'store_id' }, { COLUMN_NAME: 'customer_phone' }, { COLUMN_NAME: 'shipping_method' },
            { COLUMN_NAME: 'cod_fee' }, { COLUMN_NAME: 'actual_shipping_cost' }, { COLUMN_NAME: 'actual_cod_cost' },
            { COLUMN_NAME: 'shipping_subsidy' }, { COLUMN_NAME: 'coupon_code' }, { COLUMN_NAME: 'discount_total' },
            { COLUMN_NAME: 'second_customer_name' }, { COLUMN_NAME: 'marshans_product_id' },
            { COLUMN_NAME: 'whatsapp_opt_in' }, { COLUMN_NAME: 'whatsapp_feedback_opt_in' },
            { COLUMN_NAME: 'whatsapp_consent_phone' }, { COLUMN_NAME: 'whatsapp_consent_at' },
            { COLUMN_NAME: 'whatsapp_consent_source' }, { COLUMN_NAME: 'whatsapp_consent_version' }
          ]];
        }
        if (q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in')) {
          const isCf = q.includes('FROM custom_forge_orders');
          return [[{
            id: isCf ? 888 : 505, store_id: 2, customer_id: 77,
            whatsapp_opt_in: 1, whatsapp_feedback_opt_in: 0,
            whatsapp_consent_phone: '919876543210',
            whatsapp_consent_at: consentAtNow,
            whatsapp_consent_source: isCf ? 'store2_direct_cod' : 'store2_direct_prepaid',
            whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12'
          }]];
        }
        if (q.includes('FROM payments WHERE order_id = ?')) {
          return [[{ order_id: 505, status: 'captured', gateway_payment_id: 'pay_rzp_505', amount: 137900 }]];
        }
        if (q.includes('FROM whatsapp_phone_preferences')) return [[]];
        if (q.includes('FROM custom_forge_products')) {
          return [[{ id: 1, store_id: 2, slug: 'lady-justice', name: 'Lady Justice', hero_image_url: null, active: 1 }]];
        }
        if (q.includes('FROM custom_forge_product_variants')) {
          return [[{ id: 2, product_id: 1, variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 foot', height_mm: 305, price: 399900, custom_mode_allowed: 1, active: 1 }]];
        }
        if (q.includes('SELECT id, email FROM users WHERE firebase_uid')) return [[{ id: 77, email: 'rahul@gmail.com' }]];
        if (q.includes('SELECT email, full_name, phone FROM users')) return [[{ email: 'rahul@gmail.com', full_name: 'Rahul', phone: '9876543210' }]];
        if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1')) {
          return [[{
            id: 505, store_id: 2, order_number: 'MRSH-505', customer_id: 77,
            customer_name: 'Rahul', customer_email: 'rahul@gmail.com', customer_phone: '9876543210',
            shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
            subtotal: 129900, discount_total: 0, shipping_charge: 8000, cod_fee: 0, total_price: 137900,
            payment_method: 'RAZORPAY', payment_status: 'paid', fulfillment_status: 'processing',
            whatsapp_opt_in: 1, whatsapp_feedback_opt_in: 0, whatsapp_consent_phone: '919876543210',
            whatsapp_consent_at: consentAtNow, whatsapp_consent_source: 'store2_direct_prepaid',
            whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12', created_at: consentAtNow
          }]];
        }
        if (q.includes('FROM custom_forge_orders WHERE store_id = ? AND id = ? LIMIT 1')) {
          return [[{
            id: 888, store_id: 2, order_number: 'CF-MRSH-2026-888', customer_id: 77,
            customer_name: 'Rahul', customer_email: 'rahul@gmail.com', customer_phone: '9876543210',
            shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
            subtotal: 399900, shipping_charge: 8000, cod_fee: 4000, discount_total: 0, total_price: 411900,
            payment_method: 'COD', payment_status: 'pending', production_status: 'order_placed',
            whatsapp_opt_in: 1, whatsapp_feedback_opt_in: 0, whatsapp_consent_phone: '919876543210',
            whatsapp_consent_at: consentAtNow, whatsapp_consent_source: 'store2_direct_cod',
            whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12', created_at: consentAtNow
          }]];
        }
        if (q.includes('FROM orders WHERE id = ? AND store_id = 2')) {
          return [[{
            id: 505, store_id: 2, order_number: 'MRSH-505', customer_id: 77,
            customer_name: 'Rahul', customer_email: 'rahul@gmail.com', customer_phone: '9876543210',
            shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
            subtotal: 129900, discount_total: 0, shipping_charge: 8000, cod_fee: 0, total_price: 137900,
            payment_method: 'ONLINE', payment_status: 'pending', fulfillment_status: 'pending_payment',
            created_at: consentAtNow
          }]];
        }
        if (q.includes('FROM orders o') && q.includes('WHERE o.id = ?')) {
          return [[{
            id: 505, store_id: 2, order_number: 'MRSH-505', customer_id: 77,
            customer_name: 'Rahul', customer_email: 'rahul@gmail.com', customer_phone: '9876543210',
            shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
            subtotal: 129900, discount_total: 0, shipping_charge: 8000, cod_fee: 0, total_price: 137900,
            payment_method: 'RAZORPAY', payment_status: 'paid', fulfillment_status: 'processing',
            created_at: consentAtNow
          }]];
        }
        if (q.includes('FROM order_items oi')) {
          return [[{ id: 1, order_id: 505, product_id: 10, product_name: 'Lumo Lamp', sku: 'LUMO-1', unit_price: 129900, quantity: 1, total_price: 129900, product_image: '/uploads/lumo.png' }]];
        }
        if (q.includes('FROM custom_forge_orders')) {
          return [[{
            id: 888, store_id: 2, order_number: 'CF-MRSH-2026-888', customer_id: 77,
            customer_name: 'Rahul', customer_email: 'rahul@gmail.com', customer_phone: '9876543210',
            shipping_address: JSON.stringify({ name: 'Rahul', phone: '9876543210', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }),
            subtotal: 399900, shipping_charge: 8000, cod_fee: 4000, discount_total: 0, total_price: 411900,
            payment_method: 'COD', payment_status: 'pending', production_status: 'order_placed',
            created_at: consentAtNow
          }]];
        }
        if (q.includes('FROM custom_forge_order_items')) {
          return [[{ id: 1, order_id: 888, product_id: 1, variant_id: 2, product_name_snapshot: 'Lady Justice', variant_sku_snapshot: 'MRSH-CF-LJ-1FT', size_label_snapshot: '1 foot', unit_price: 399900, quantity: 1, total_price: 399900, hero_image_url: null }]];
        }
        if (q.includes('INSERT INTO custom_forge_orders') || q.includes('INSERT INTO orders')) return [{ insertId: 888 }];
        return [{ affectedRows: 1 }];
      };

      pool.execute = mockSql;
      pool.getConnection = async () => ({
        beginTransaction: async () => {},
        execute: mockSql,
        commit: async () => {},
        rollback: async () => {},
        release: () => {}
      });

      try {
        // 1) Direct COD Custom Forge order -> must hydrate & send 5-param confirmation ("Cash on Delivery")
        await magicCheckoutService.createStore2DirectOrder({
          firebaseUser: { uid: 'uid_rahul', email: 'rahul@gmail.com' },
          payload: {
            customer_email: 'rahul@gmail.com',
            customer_name: 'Rahul',
            customer_phone: '9876543210',
            payment_method: 'COD',
            custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
            shipping_address: {
              name: 'Rahul', phone: '9876543210',
              address_line1: 'Flat 101, Example Street', city: 'Hyderabad', state: 'Telangana', pincode: '500001'
            },
            whatsapp_consent: {
              order_updates: true,
              feedback: false,
              wording_version: 'mrsh_wa_tx_v1_2026_12'
            }
          }
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.strictEqual(sentEvents.length, 1);
        assert.strictEqual(sentEvents[0].template.components[0].parameters[2].text, 'Lady Justice (1 foot)');
        assert.strictEqual(sentEvents[0].template.components[0].parameters[4].text, 'Cash on Delivery');

        // 2) Duplicate check when DB status is 'queued' (Meta API accepted, pending webhook delivery) OR 'read' -> NEVER blindly retried
        logStatus = 'queued';
        const queuedDupRes = await whatsappService.notifyOrderConfirmation({
          order: { id: 888, store_id: 2, order_number: 'CF-MRSH-2026-888', payment_method: 'COD', payment_status: 'pending', customer_phone: '9876543210' },
          orderId: 888, storeId: 2, isCustomForge: true
        });
        assert.strictEqual(queuedDupRes.status, 'already_sent');
        assert.strictEqual(queuedDupRes.prior_status, 'queued');
        assert.strictEqual(queuedDupRes.delivery_confirmed, false);
        assert.strictEqual(sentEvents.length, 1);

        logStatus = 'read';
        const dupRes = await whatsappService.notifyOrderConfirmation({
          order: { id: 888, store_id: 2, order_number: 'CF-MRSH-2026-888', payment_method: 'COD', payment_status: 'pending', customer_phone: '9876543210' },
          orderId: 888, storeId: 2, isCustomForge: true
        });
        assert.strictEqual(dupRes.status, 'already_sent');
        assert.strictEqual(dupRes.delivery_confirmed, true);
        assert.strictEqual(sentEvents.length, 1);

        // 3) Direct Prepaid Retail verifyStore2DirectPayment -> must send after reloading updated 'paid' order
        logStatus = null;
        const rzpSig = crypto.createHmac('sha256', 'secret_wa_key').update('order_rzp_505|pay_rzp_505').digest('hex');
        await magicCheckoutService.verifyStore2DirectPayment({
          orderId: 505,
          razorpay_order_id: 'order_rzp_505',
          razorpay_payment_id: 'pay_rzp_505',
          razorpay_signature: rzpSig,
          firebaseUser: { uid: 'uid_rahul', email: 'rahul@gmail.com' }
        });
        await new Promise((r) => setTimeout(r, 40));
        assert.strictEqual(sentEvents.length, 2);
        assert.strictEqual(sentEvents[1].template.components[0].parameters[2].text, 'Lumo Lamp');
        assert.strictEqual(sentEvents[1].template.components[0].parameters[3].text, '₹1,379');
        assert.strictEqual(sentEvents[1].template.components[0].parameters[4].text, 'Paid');
      } finally {
        pool.execute = origExecute;
        pool.getConnection = origGetConn;
        global.fetch = origFetch;
        whatsappService.setMetaApiTransportForTest(null);
      }
    });

    check('9.2 Custom Forge Lady Justice image helper resolves authentic assets even when DB hero_image_url is NULL', () => {
      const customForgeService = require('../server/services/customForgeService');
      assert.strictEqual(
        customForgeService.resolveCustomForgeProductImage({ variant_sku_snapshot: 'MRSH-CF-LJ-1FT', size_label_snapshot: '1 foot', hero_image_url: null }),
        '/assets/products/custom-forge/name plate front.png'
      );
      assert.strictEqual(
        customForgeService.resolveCustomForgeProductImage({ variant_sku_snapshot: 'MRSH-CF-LJ-1.5FT', size_label_snapshot: '1.5 feet', hero_image_url: '/assets/placeholders/product-placeholder.svg' }),
        '/assets/products/custom-forge/name plate front.png'
      );
      assert.strictEqual(
        customForgeService.resolveCustomForgeProductImage({ variant_sku_snapshot: 'MRSH-CF-LJ-6IN', size_label_snapshot: '6 inches', hero_image_url: null }),
        '/assets/products/custom-forge/6 inches front.png'
      );
      assert.strictEqual(
        customForgeService.resolveCustomForgeProductImage({ variant_sku_snapshot: 'MRSH-CF-LJ-1FT', hero_image_url: '/uploads/custom-hero.png' }),
        '/uploads/custom-hero.png'
      );
    });

    check('9.3 describeReadiness returns safe booleans only without secrets', () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = 'secret_phone_123';
      process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'secret_token_999';
      process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
      process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v27.0';
      const summary = whatsappService.describeReadiness(2);
      assert.strictEqual(summary.sending_active, true);
      assert.strictEqual(summary.credentials_configured, true);
      assert.strictEqual(summary.graph_api_version, 'v27.0');
      assert.strictEqual(JSON.stringify(summary).includes('secret_token_999'), false);
      assert.strictEqual(JSON.stringify(summary).includes('secret_phone_123'), false);

      const chipakkSummary = whatsappService.describeReadiness(1);
      assert.strictEqual(chipakkSummary.enabled, false);
      assert.strictEqual(chipakkSummary.credentials_configured, false);
      assert.strictEqual(chipakkSummary.sending_active, false);
    });

    await asyncCheck('9.3b Store 1 WhatsApp reconciles 5/5/6/4/2 params when reusing approved Marshans templates and blocks WABA mismatch', async () => {
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_ORDER_CONFIRMATION = 'marshans_order_confirmation';
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_SHIPPING_UPDATE = 'marshans_shipping_update';
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY = 'marshans_out_for_delivery';
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_ORDER_DELIVERED = 'marshans_order_delivered';
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_CUSTOMER_FEEDBACK = 'marshans_customer_feedback';

      const chpOrder = {
        id: 8801,
        store_id: 1,
        order_number: 'CHP-WA-8801',
        customer_name: 'Kiran Nair',
        customer_phone: '9876543210',
        total_price: 349, // Store 1 whole rupees
        payment_method: 'ONLINE',
        payment_status: 'paid',
        items: [{ product_name: 'Holo Anime Pack', quantity: 2 }]
      };

      const pConf = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.ORDER_CONFIRMATION, chpOrder, false, {}, 1
      );
      assert.strictEqual(pConf.length, 5);
      assert.strictEqual(pConf[0].text, 'Kiran Nair');
      assert.strictEqual(pConf[1].text, 'CHP-WA-8801');
      assert.strictEqual(pConf[2].text, 'Holo Anime Pack x2');
      assert.strictEqual(pConf[3].text, '₹349');
      assert.strictEqual(pConf[4].text, 'Paid');

      const pShip = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.SHIPPING_UPDATE, chpOrder, false,
        { courier: 'Delhivery', tracking_no: 'SR1234567' }, 1
      );
      assert.strictEqual(pShip.length, 5);
      assert.strictEqual(pShip[4].text, 'https://shiprocket.co/tracking/SR1234567');

      const pOfd = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.OUT_FOR_DELIVERY, { ...chpOrder, etd: '28 Dec 2026' }, false,
        { courier: 'Delhivery', tracking_no: 'SR1234567' }, 1
      );
      assert.strictEqual(pOfd.length, 6);
      assert.strictEqual(pOfd[5].text, 'https://shiprocket.co/tracking/SR1234567');

      const pDeliv = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.ORDER_DELIVERED, chpOrder, false,
        { delivery_date: '29 Dec 2026' }, 1
      );
      assert.strictEqual(pDeliv.length, 4);
      assert.strictEqual(pDeliv[2].text, 'Holo Anime Pack x2');

      const pFb = whatsappService.buildTemplateBodyParameters(
        whatsappService.EVENT_TYPES.CUSTOMER_FEEDBACK, chpOrder, false, {}, 1
      );
      assert.strictEqual(pFb.length, 2);

      // WABA mismatch blocks Store 1 marshans_* reuse safely without calling Meta
      process.env.CHIPAKK_WHATSAPP_ENABLED = 'true';
      process.env.CHIPAKK_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
      process.env.CHIPAKK_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      process.env.CHIPAKK_WHATSAPP_PHONE_NUMBER_ID = '999888777';
      process.env.CHIPAKK_WHATSAPP_ACCESS_TOKEN = 'chp_tok';
      process.env.CHIPAKK_WHATSAPP_WABA_ID = '1111111111111111';
      process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
      process.env.CHIPAKK_WHATSAPP_ACTIVATION_CUTOFF_AT = '2026-12-26T00:00:00Z';

      const { pool: lifecyclePool } = require('../server/config/database');
      const prevPoolExec = lifecyclePool.execute;
      lifecyclePool.execute = async (sql) => {
        const q = String(sql);
        if (q.includes('INFORMATION_SCHEMA.TABLES')) {
          return [[{ TABLE_NAME: 'whatsapp_consent_events' }, { TABLE_NAME: 'whatsapp_phone_preferences' }]];
        }
        if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return [[
            { COLUMN_NAME: 'whatsapp_opt_in' }, { COLUMN_NAME: 'whatsapp_feedback_opt_in' },
            { COLUMN_NAME: 'whatsapp_consent_phone' }, { COLUMN_NAME: 'whatsapp_consent_at' },
            { COLUMN_NAME: 'whatsapp_consent_source' }, { COLUMN_NAME: 'whatsapp_consent_version' }
          ]];
        }
        if (q.includes('FROM payments WHERE order_id = ?')) {
          return [[{ order_id: 8801, status: 'captured', gateway_payment_id: 'pay_chp_8801', amount: 349 }]];
        }
        if (q.includes('FROM orders WHERE store_id = ? AND id = ? LIMIT 1') || q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in')) {
          return [[{
            ...chpOrder,
            whatsapp_opt_in: 1,
            whatsapp_feedback_opt_in: 0,
            whatsapp_consent_phone: '919876543210',
            whatsapp_consent_at: new Date(),
            whatsapp_consent_source: 'store1_retail_api',
            whatsapp_consent_version: 'mrsh_wa_tx_v1_2026_12',
            created_at: new Date()
          }]];
        }
        return [[]];
      };

      let metaCalls = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        metaCalls++;
        return { statusCode: 200, body: { messages: [{ id: 'wamid.should_block' }] } };
      });
      try {
        const mismatchRes = await whatsappService.notifyOrderConfirmation({
          order: { ...chpOrder, whatsapp_opt_in: 1, whatsapp_consent_phone: '919876543210', whatsapp_consent_at: new Date(), created_at: new Date() },
          orderId: 8801,
          storeId: 1
        });
        assert.strictEqual(mismatchRes.reason, 'TEMPLATE_WABA_MISMATCH');
        assert.strictEqual(metaCalls, 0);
      } finally {
        lifecyclePool.execute = prevPoolExec;
        whatsappService.setMetaApiTransportForTest(null);
      }
    });

    await asyncCheck('9.4 Disabled production config suppresses ALL Meta API calls across all 5 Store 2 events & Store 1', async () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
      delete process.env.CHIPAKK_WHATSAPP_ENABLED;
      let calls = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        calls++;
        return { statusCode: 200, body: { messages: [{ id: 'should_not_send' }] } };
      });

      const order2 = makeConsentedOrder({ id: 991, order_number: 'MRSH-991', store_id: 2, payment_status: 'paid', fulfillment_status: 'PROCESSING', awb_code: 'AWB991', courier_name: 'Delhivery', etd: '30 Dec 2026', delivered_at: new Date(), customer_phone: '9876543210' });
      const prev94Exec = lifecyclePool.execute;
      lifecyclePool.execute = createLifecyclePoolMock();
      try {
        const r1 = await whatsappService.notifyOrderConfirmation({ order: order2, orderId: 991, storeId: 2 });
        order2.fulfillment_status = 'SHIPPED';
        const r2 = await whatsappService.notifyShippingUpdate({ order: order2, orderId: 991, storeId: 2 });
        order2.fulfillment_status = 'OUT_FOR_DELIVERY';
        const r3 = await whatsappService.notifyOutForDelivery({ order: order2, orderId: 991, storeId: 2 });
        order2.fulfillment_status = 'DELIVERED';
        const r4 = await whatsappService.notifyOrderDelivered({ order: order2, orderId: 991, storeId: 2 });
        const r5 = await whatsappService.notifyCustomerFeedback({ order: order2, orderId: 991, storeId: 2 });
        const s1 = await whatsappService.notifyOrderConfirmation({
          order: { id: 992, order_number: 'CHP-992', store_id: 1, payment_status: 'paid', customer_phone: '9876543210' },
          orderId: 992,
          storeId: 1
        });

        for (const res of [r1, r2, r3, r4, r5, s1]) {
          assert.strictEqual(res.status, 'skipped');
        }
        assert.strictEqual(calls, 0);
      } finally {
        lifecyclePool.execute = prev94Exec;
        whatsappService.setMetaApiTransportForTest(null);
      }
    });

    console.log('\n===============================================================');
    console.log(`TOTAL CHECKS: ${totalChecks}`);
    console.log(`PASSED:       ${passedChecks}`);
    console.log('FAILED:       0');
    console.log('===============================================================');
    console.log('✅ ALL WHATSAPP CLOUD API & LIFECYCLE CHECKS PASSED!\n');
  } finally {
    // Restore environment
    process.env = origEnv;
  }
}

runTestSuite().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});
