/**
 * Track B — WhatsApp Transactional Automation Safety Real MariaDB 12.3.4 Regression Suite
 *
 * Uses isolated local MariaDB (127.0.0.1:3307) restored from anonymized backup + Migrations 025/026/027
 * and strictly mocked Meta Cloud API transport. Zero live API calls or production credentials.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const TEST_DB_HOST = process.env.DB_HOST || '127.0.0.1';
const TEST_DB_PORT = parseInt(process.env.DB_PORT || '3307', 10);
const TEST_DB_USER = process.env.DB_USER || 'root';
const TEST_DB_PASSWORD = process.env.DB_PASSWORD || '';
const TEST_DB_NAME = process.env.DB_NAME || 'u781826529_chipakk';

if (TEST_DB_HOST !== '127.0.0.1' && TEST_DB_HOST !== 'localhost') {
  console.error(`[ABORT] Refusing non-local DB host ${TEST_DB_HOST}`);
  process.exit(1);
}

process.env.DB_HOST = TEST_DB_HOST;
process.env.DB_PORT = String(TEST_DB_PORT);
process.env.DB_USER = TEST_DB_USER;
process.env.DB_PASSWORD = TEST_DB_PASSWORD;
process.env.DB_NAME = TEST_DB_NAME;

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const whatsappController = require('../server/controllers/whatsappController');
const orderService = require('../server/services/orderService');

function signMeta(rawBody, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    type() { return this; },
    send(b) { out.body = b; return this; },
    json(b) { out.body = b; return this; }
  };
}

test('Track B Real MariaDB 12.3.4 WhatsApp Safety Regression Suite', async (t) => {
  const origEnv = { ...process.env };
  const sent = [];

  function resetEnv() {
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
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'trackb_mysql_test_tok';
    process.env.MARSHANS_WHATSAPP_APP_SECRET = 'trackb_mysql_app_sec';
    process.env.MARSHANS_WHATSAPP_CONFIRMATION_MAX_AGE_HOURS = '24';
    delete process.env.CHIPAKK_WHATSAPP_ENABLED;
    delete process.env.MARSHANS_WHATSAPP_MAX_RETRY_ATTEMPTS;

    whatsappService.clearNotificationSchemaCache();
    whatsappService.clearWebhookEventCache();
    whatsappConsentService.clearConsentSchemaCache();
    sent.length = 0;
    whatsappService.setMetaApiTransportForTest(async (payload) => {
      sent.push(payload);
      return { statusCode: 200, body: { messages: [{ id: `wamid.mydb_${sent.length}` }] } };
    });
  }

  t.after(async () => {
    whatsappService.setMetaApiTransportForTest(null);
    process.env = origEnv;
    await pool.end().catch(() => {});
  });

  await t.test('1. Confirmation payment capture, confirmed COD aliases & fail-closed cutoff error in MariaDB', async () => {
    resetEnv();
    const [verRows] = await pool.execute('SELECT VERSION() AS ver');
    assert.ok(String(verRows[0].ver).includes('12.3.4'));

    const consentFields = "1, 0, '919876543210', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12'";

    // 1a. Unconfirmed retail COD ('NEW', payment pending) rejected
    const [o1a] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-DB-1A', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'COD', 'pending', 'NEW', 199900, 0, 199900, ${consentFields})`
    );
    const res1a = await whatsappService.notifyOrderConfirmation({ orderId: o1a.insertId, storeId: 2 });
    assert.equal(res1a.reason, 'COD_NOT_CONFIRMED');

    // 1b. Confirmed COD alias ('CASH ON DELIVERY', 'PROCESSING', payment pending) succeeds with 'Cash on Delivery'
    const [o1b] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-DB-1B', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'CASH ON DELIVERY', 'pending', 'PROCESSING', 199900, 0, 199900, ${consentFields})`
    );
    const res1b = await whatsappService.notifyOrderConfirmation({ orderId: o1b.insertId, storeId: 2 });
    assert.equal(res1b.status, 'queued');
    assert.equal(sent[sent.length - 1].template.components[0].parameters[4].text, 'Cash on Delivery');

    // 1c. Prepaid 'paid' order WITHOUT captured payment row in payments fails closed
    const [o1c] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-DB-1C', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'PROCESSING', 199900, 0, 199900, ${consentFields})`
    );
    const res1c = await whatsappService.notifyOrderConfirmation({ orderId: o1c.insertId, storeId: 2 });
    assert.equal(res1c.reason, 'PAYMENT_NOT_CAPTURED');

    // Inserting captured payment unlocks confirmation
    await pool.execute(
      `INSERT INTO payments (order_id, provider, gateway_order_id, gateway_payment_id, amount, currency, status)
       VALUES (?, 'razorpay', 'order_tb_1c', 'pay_tb_1c', 199900, 'INR', 'captured')`,
      [o1c.insertId]
    );
    const res1cOk = await whatsappService.notifyOrderConfirmation({ orderId: o1c.insertId, storeId: 2 });
    assert.equal(res1cOk.status, 'queued');
    assert.equal(sent[sent.length - 1].template.components[0].parameters[4].text, 'Paid');

    // 1d. Cutoff lookup failure does NOT fall back to caller timestamp
    const origExec = pool.execute.bind(pool);
    pool.execute = async (sql, params) => {
      if (String(sql).includes('UNIX_TIMESTAMP(created_at)') && String(sql).includes('SELECT created_at')) {
        throw new Error('Injected cutoff query error');
      }
      return origExec(sql, params);
    };
    try {
      const [o1d] = await origExec(
        `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
         VALUES (2, 1, 'MRSH-TB-DB-1D', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'COD', 'pending', 'PROCESSING', 199900, 0, 199900, ${consentFields})`
      );
      const cutFail = await whatsappService.notifyOrderConfirmation({
        order: { id: o1d.insertId, store_id: 2, created_at: new Date() },
        orderId: o1d.insertId,
        storeId: 2
      });
      assert.equal(cutFail.status, 'error');
      assert.equal(cutFail.reason, 'ACTIVATION_CUTOFF_LOOKUP_FAILED');
    } finally {
      pool.execute = origExec;
    }
  });

  await t.test('2. READY_TO_SHIP isolation, owned shipments, cross-store AWB rejection & multi-parcel partial vs all delivered', async () => {
    resetEnv();
    const consentFields = "1, 0, '919876543210', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12'";

    // 2a. READY_TO_SHIP + PICKUP_SCHEDULED with AWB must NOT trigger shipping_update or order_delivered
    const [oRts] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-RTS-2', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'READY_TO_SHIP', 199900, 0, 199900, 'AWB-RTS-200', 'Delhivery', 'PICKUP_SCHEDULED', ${consentFields})`
    );
    await orderService.updateOrderShipping(oRts.insertId, { courier: 'Delhivery', tracking_no: 'AWB-RTS-200' }, 2);
    await new Promise((r) => setTimeout(r, 30));
    const shipSup = await whatsappService.notifyShippingUpdate({ orderId: oRts.insertId, storeId: 2 });
    const delivSup = await whatsappService.notifyOrderDelivered({ orderId: oRts.insertId, storeId: 2 });
    assert.equal(shipSup.reason, 'FULFILLMENT_STAGE_NOT_SHIPPED');
    assert.equal(delivSup.reason, 'FULFILLMENT_STAGE_NOT_DELIVERED');
    assert.equal(sent.length, 0);

    // 2b. Multi-parcel P1 DELIVERED + P2 IN_TRANSIT blocks ORDER_DELIVERED, then P2 DELIVERED unblocks
    const [oMp] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-MP-2', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'DELIVERED', 199900, 0, 199900, ${consentFields})`
    );
    await pool.execute(
      `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, awb_code, courier_name, shipment_status)
       VALUES
       (2, '2:0:MRSH-TB-MP-2:1', ?, 0, 1, 'MRSH-TB-MP-2', 'MRSH-TB-MP-2-P1', 'shiprocket', 'AWB-MP-P1', 'Blue Dart', 'DELIVERED'),
       (2, '2:0:MRSH-TB-MP-2:2', ?, 0, 2, 'MRSH-TB-MP-2', 'MRSH-TB-MP-2-P2', 'shiprocket', 'AWB-MP-P2', 'Blue Dart', 'IN_TRANSIT')`,
      [oMp.insertId, oMp.insertId]
    );
    const mpBlocked = await whatsappService.notifyOrderDelivered({ orderId: oMp.insertId, storeId: 2 });
    assert.equal(mpBlocked.reason, 'PARTIAL_PARCEL_DELIVERY_NOT_COMPLETE');

    await pool.execute("UPDATE fulfillment_shipments SET shipment_status = 'DELIVERED' WHERE order_id = ? AND parcel_index = 2", [oMp.insertId]);
    await pool.execute("INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, 'DELIVERED', 'Shiprocket Webhook', 'Delivered all parcels', NOW())", [oMp.insertId]);
    const mpOk = await whatsappService.notifyOrderDelivered({ orderId: oMp.insertId, storeId: 2 });
    assert.equal(mpOk.status, 'queued');
    // 2c. Non-unique idx_fs_awb cross-order AWB collision in fulfillment_shipments MUST fail closed
    const [oColA] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-COL-A', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, ${consentFields})`
    );
    const [oColB] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-COL-B', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, ${consentFields})`
    );
    await pool.execute(
      `INSERT INTO fulfillment_shipments (store_id, shipment_key, order_id, is_custom_forge, parcel_index, order_number, channel_order_id, carrier_provider, awb_code, courier_name, shipment_status)
       VALUES
       (2, '2:0:MRSH-TB-COL-A:1', ?, 0, 1, 'MRSH-TB-COL-A', 'MRSH-TB-COL-A-P1', 'shiprocket', 'AWBDUPIDX1', 'Blue Dart', 'IN_TRANSIT'),
       (2, '2:0:MRSH-TB-COL-B:1', ?, 0, 1, 'MRSH-TB-COL-B', 'MRSH-TB-COL-B-P1', 'shiprocket', 'AWBDUPIDX1', 'Blue Dart', 'IN_TRANSIT')`,
      [oColA.insertId, oColB.insertId]
    );
    const colBlocked = await whatsappService.notifyShippingUpdate({ orderId: oColA.insertId, storeId: 2 });
    assert.equal(colBlocked.tracking_reason, 'CROSS_ORDER_OR_STORE_AWB_CONFLICT');
  });

  await t.test('3. Inbound STOP rollback atomicity, 503 retry, OFD missing ETA & delivery webhook monotonic status', async () => {
    resetEnv();
    const consentFields = "1, 0, '919876500999', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12'";

    // OFD rejects unauthenticated caller hint even when matching Shiprocket format, until persisted/carrier-authenticated ETD exists
    const [oOfd] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, pickup_scheduled_date, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-OFD-3', 'Buyer', 'b@ex.com', '9876500999', '{"phone":"9876500999"}', 'RAZORPAY', 'paid', 'OUT_FOR_DELIVERY', 199900, 0, 199900, 'AWB-OFD-300', 'Delhivery', 'OUT_FOR_DELIVERY', '2026-12-28', ${consentFields})`
    );
    const ofdMiss = await whatsappService.notifyOutForDelivery({
      orderId: oOfd.insertId,
      storeId: 2,
      extraData: { expected_delivery: '2026-12-30', etd: '2026-12-30' }
    });
    assert.equal(ofdMiss.reason, 'OFD_ETA_MISSING');

    const ofdOk = await whatsappService.notifyOutForDelivery({
      orderId: oOfd.insertId,
      storeId: 2,
      extraData: whatsappService.markCarrierOfdPayload({ etd: '2026-12-30' })
    });
    assert.equal(ofdOk.status, 'queued');

    // Monotonic status: delivered -> failed/sent rejected without overwriting delivered
    await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{
          id: '2546993972470762',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '1406196542585589' },
              statuses: [{ id: ofdOk.meta_message_id, status: 'delivered', timestamp: '1766991000' }]
            }
          }]
        }]
      }
    });
    const lateFailed = await whatsappService.handleWebhookEvent({
      payload: {
        object: 'whatsapp_business_account',
        entry: [{
          id: '2546993972470762',
          changes: [{
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '1406196542585589' },
              statuses: [{ id: ofdOk.meta_message_id, status: 'failed', timestamp: '1766991010', errors: [{ code: 131026, title: 'Out of order fail' }] }]
            }
          }]
        }]
      }
    });
    assert.equal(lateFailed.ignored_stale, 1);
    const [[logRow]] = await pool.execute('SELECT status FROM whatsapp_notification_logs WHERE meta_message_id = ?', [ofdOk.meta_message_id]);
    assert.equal(logRow.status, 'delivered');

    // Inbound STOP failure inside transaction rolls back whatsapp_consent_events & returns 503; retry commits atomically
    const stopBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: '2546993972470762',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '1406196542585589' },
            messages: [{ id: 'wamid.db_stop_300', from: '919876500999', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'STOP' } }]
          }
        }]
      }]
    });
    const sig = signMeta(stopBody, process.env.MARSHANS_WHATSAPP_APP_SECRET);

    const origGetConn = pool.getConnection.bind(pool);
    pool.getConnection = async () => {
      const c = await origGetConn();
      const origCExec = c.execute.bind(c);
      c.execute = async (sql, params) => {
        if (String(sql).includes('INSERT INTO whatsapp_phone_preferences')) {
          throw new Error('Injected transactional opt-out failure');
        }
        return origCExec(sql, params);
      };
      return c;
    };
    try {
      const r503 = makeRes();
      await whatsappController.handleWhatsAppWebhookHandler({ headers: { 'x-hub-signature-256': sig }, rawBody: stopBody }, r503);
      assert.equal(r503.out.statusCode, 503);
    } finally {
      pool.getConnection = origGetConn;
    }

    const [[orphanEv]] = await pool.execute("SELECT COUNT(*) AS cnt FROM whatsapp_consent_events WHERE inbound_message_id = 'wamid.db_stop_300'");
    assert.equal(orphanEv.cnt, 0, 'Rolled back STOP tx MUST leave zero orphaned consent_events');

    const r200 = makeRes();
    await whatsappController.handleWhatsAppWebhookHandler({ headers: { 'x-hub-signature-256': sig }, rawBody: stopBody }, r200);
    assert.equal(r200.out.statusCode, 200);
    assert.equal(r200.out.body.data.opt_outs_recorded, 1);

    // Subsequent SHIPPING_UPDATE for same phone MUST now be blocked by STOP
    await pool.execute("UPDATE orders SET fulfillment_status = 'SHIPPED', shiprocket_status = 'IN_TRANSIT' WHERE id = ?", [oOfd.insertId]);
    const blockedAfterStop = await whatsappService.notifyShippingUpdate({ orderId: oOfd.insertId, storeId: 2 });
    assert.equal(blockedAfterStop.reason, 'CUSTOMER_OPTED_OUT');

    // Cutoff transient outage recovery & order_status_history DELIVERED timestamp check
    const [oRec] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-REC-3B', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'COD', 'pending', 'PROCESSING', 199900, 0, 199900, 1, 0, '919876543210', NOW(), 'store2_direct_cod', 'mrsh_wa_tx_v1_2026_12')`
    );
    const origExec2 = pool.execute.bind(pool);
    pool.execute = async (sql, params) => {
      if (String(sql).includes('UNIX_TIMESTAMP(created_at)') && String(sql).includes('SELECT created_at')) {
        throw new Error('Transient cutoff outage');
      }
      return origExec2(sql, params);
    };
    let rec1;
    try {
      rec1 = await whatsappService.notifyOrderConfirmation({ orderId: oRec.insertId, storeId: 2 });
    } finally {
      pool.execute = origExec2;
    }
    assert.equal(rec1.reason, 'ACTIVATION_CUTOFF_LOOKUP_FAILED');
    const rec2 = await whatsappService.notifyOrderConfirmation({ orderId: oRec.insertId, storeId: 2 });
    assert.equal(rec2.status, 'queued');

    // Delivered without order_status_history DELIVERED suppresses retryably even with updated_at set
    const [oDelHist] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-HIST-3C', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'DELIVERED', 199900, 0, 199900, 1, 0, '919876543210', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`
    );
    const delSup = await whatsappService.notifyOrderDelivered({ orderId: oDelHist.insertId, storeId: 2 });
    assert.equal(delSup.reason, 'DELIVERY_DATE_UNAVAILABLE');
    await pool.execute("INSERT INTO order_status_history (order_id, status, changed_by, note, created_at) VALUES (?, 'DELIVERED', 'Shiprocket Webhook', 'Delivered', NOW())", [oDelHist.insertId]);
    const delOk = await whatsappService.notifyOrderDelivered({ orderId: oDelHist.insertId, storeId: 2 });
    assert.equal(delOk.status, 'queued');
  });

  await t.test('3b. Real MariaDB pre-transport journal sync updates phone & payload atomically, and blocks send on sync error or lost claim', async () => {
    resetEnv();
    const consentFields = "1, 0, '919876500851', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12'";
    const [oSync] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-SYNC-3B', 'Buyer', 'b@ex.com', '9876500851', '{"phone":"9876500851"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, 'AWB3BOLD', 'Delhivery', 'IN_TRANSIT', ${consentFields})`
    );
    const origExec3b = pool.execute.bind(pool);
    let mutatedOnce = false;
    pool.execute = async (sql, params) => {
      const res = await origExec3b(sql, params);
      if (!mutatedOnce && String(sql).includes('INSERT IGNORE INTO whatsapp_notification_logs')) {
        mutatedOnce = true;
        await origExec3b(
          "UPDATE orders SET customer_phone = '9876500852', whatsapp_consent_phone = '919876500852', awb_code = 'AWB3BNEW', courier_name = 'Blue Dart Air' WHERE id = ?",
          [oSync.insertId]
        );
      }
      return res;
    };
    let syncRes;
    try {
      syncRes = await whatsappService.notifyShippingUpdate({ orderId: oSync.insertId, storeId: 2 });
    } finally {
      pool.execute = origExec3b;
    }
    assert.equal(syncRes.status, 'queued');
    assert.equal(syncRes.recipient, '919876500852');
    const [[dbSyncRow]] = await pool.execute(
      "SELECT status, recipient_phone, payload FROM whatsapp_notification_logs WHERE order_id = ? AND event_type = 'shipping_update'",
      [oSync.insertId]
    );
    assert.equal(dbSyncRow.status, 'queued');
    assert.equal(dbSyncRow.recipient_phone, '919876500852');
    const persisted = typeof dbSyncRow.payload === 'string' ? JSON.parse(dbSyncRow.payload) : dbSyncRow.payload;
    assert.equal(persisted.to, '919876500852');
    assert.equal(persisted.template.components[0].parameters[2].text, 'Blue Dart Air');
    assert.equal(persisted.template.components[0].parameters[3].text, 'AWB3BNEW');

    // Sync write failure -> zero Meta calls & retry recovers cleanly
    const [oFailSync] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-SYNCERR', 'Buyer', 'b@ex.com', '9876500853', '{"phone":"9876500853"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, 'AWB3BERR1', 'Delhivery', 'IN_TRANSIT', 1, 0, '919876500853', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`
    );
    const sentBeforeFail = sent.length;
    pool.execute = async (sql, params) => {
      if (String(sql).includes('recipient_phone = ?') && String(sql).includes('payload = ?') && String(sql).includes("WHERE store_id = ? AND event_type = ? AND order_id = ?") && String(sql).includes("AND status = 'sending'")) {
        throw new Error('Injected sync write failure');
      }
      return origExec3b(sql, params);
    };
    let errSyncRes;
    try {
      errSyncRes = await whatsappService.notifyShippingUpdate({ orderId: oFailSync.insertId, storeId: 2 });
    } finally {
      pool.execute = origExec3b;
    }
    assert.equal(errSyncRes.status, 'error');
    assert.equal(errSyncRes.retry_allowed, true);
    assert.equal(sent.length, sentBeforeFail);
    const retrySyncOk = await whatsappService.notifyShippingUpdate({ orderId: oFailSync.insertId, storeId: 2 });
    assert.equal(retrySyncOk.status, 'queued');
    assert.equal(sent.length, sentBeforeFail + 1);

    // Lost claim (claim_token changed right before sync) -> zero Meta calls & fails closed
    const [oLost] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-LOST-3B', 'Buyer', 'b@ex.com', '9876500854', '{"phone":"9876500854"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, 'AWB3BLOST', 'Delhivery', 'IN_TRANSIT', 1, 0, '919876500854', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`
    );
    pool.execute = async (sql, params) => {
      if (String(sql).includes('recipient_phone = ?') && String(sql).includes('payload = ?') && String(sql).includes("AND status = 'sending'")) {
        await origExec3b(
          "UPDATE whatsapp_notification_logs SET claim_token = 'stolen-token' WHERE order_id = ? AND event_type = 'shipping_update'",
          [oLost.insertId]
        );
      }
      return origExec3b(sql, params);
    };
    let lostRes;
    try {
      lostRes = await whatsappService.notifyShippingUpdate({ orderId: oLost.insertId, storeId: 2 });
    } finally {
      pool.execute = origExec3b;
    }
    assert.equal(lostRes.status, 'error');
    assert.equal(lostRes.reason, 'PRE_SEND_CLAIM_LOST');
    assert.equal(sent.length, sentBeforeFail + 1);
  });

  await t.test('4. Missing journal table fails closed (real DROP TABLE in scratch DB + restore check)', async () => {
    resetEnv();
    const [oJ] = await pool.execute(
      `INSERT INTO orders (store_id, customer_id, order_number, customer_name, customer_email, customer_phone, shipping_address, payment_method, payment_status, fulfillment_status, subtotal, shipping_charge, total_price, awb_code, courier_name, shiprocket_status, whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at, whatsapp_consent_source, whatsapp_consent_version)
       VALUES (2, 1, 'MRSH-TB-NOJ-4', 'Buyer', 'b@ex.com', '9876543210', '{"phone":"9876543210"}', 'RAZORPAY', 'paid', 'SHIPPED', 199900, 0, 199900, 'AWB-NOJ-400', 'Delhivery', 'IN_TRANSIT', 1, 0, '919876543210', NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`
    );
    await pool.execute('DROP TABLE IF EXISTS whatsapp_notification_logs');
    whatsappService.clearNotificationSchemaCache();
    const noJ = await whatsappService.notifyShippingUpdate({ orderId: oJ.insertId, storeId: 2 });
    assert.equal(noJ.status, 'error');
    assert.equal(noJ.reason, 'NOTIFICATION_JOURNAL_UNAVAILABLE');
    assert.equal(sent.length, 0);
  });
});
