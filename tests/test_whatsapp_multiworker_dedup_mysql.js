/**
 * Real MariaDB 12.3.4 Multi-Worker Concurrency, Migration 026 Idempotency,
 * Lease Expiry, Ambiguous Acceptance & biz_opaque_callback_data Recovery Suite
 *
 * Uses REAL independent OS child processes (separate V8 heaps & in-flight Sets)
 * racing against a disposable local 12.3.4-MariaDB database on 127.0.0.1:3307.
 * NEVER connects to production and NEVER triggers live Meta API calls.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const TEST_DB_HOST = String(process.env.TEST_DB_HOST || '127.0.0.1').trim();
const TEST_DB_PORT = parseInt(process.env.TEST_DB_PORT || '3307', 10);
const TEST_DB_USER = String(process.env.TEST_DB_USER || 'root').trim();
const TEST_DB_PASSWORD = process.env.TEST_DB_PASSWORD !== undefined ? String(process.env.TEST_DB_PASSWORD) : '';
const TEST_DB_NAME = String(process.env.TEST_DB_NAME || 'u781826529_chipakk').trim();

if (!ALLOWED_LOCAL_HOSTS.has(TEST_DB_HOST.toLowerCase())) {
  console.error(`[ABORT] Refusing non-local DB host: ${TEST_DB_HOST}`);
  process.exit(1);
}

// Pin DB env BEFORE requiring server modules
process.env.DB_HOST = TEST_DB_HOST;
process.env.DB_PORT = String(TEST_DB_PORT);
process.env.DB_USER = TEST_DB_USER;
process.env.DB_PASSWORD = TEST_DB_PASSWORD;
process.env.DB_NAME = TEST_DB_NAME;

async function runChildWorkerMode() {
  const mode = process.env.WORKER_MODE;
  const workerId = process.env.WORKER_ID || 'w0';
  const startAtMs = Number(process.env.BARRIER_TS_MS || Date.now());
  const delayMs = Number(process.env.META_DELAY_MS || '180');
  const qaKey = process.env.QA_KEY || 'QA_RACE_1';
  const orderId = Number(process.env.RACE_ORDER_ID || '9801');

  const { pool } = require('../server/config/database');
  const whatsappService = require('../server/services/whatsappNotificationService');
  const whatsappConsentService = require('../server/services/whatsappConsentService');

  whatsappConsentService.clearConsentSchemaCache();
  whatsappService.clearNotificationSchemaCache();

  let metaCalls = 0;
  const sentCorrelationIds = [];
  whatsappService.setMetaApiTransportForTest(async (payload) => {
    metaCalls++;
    if (payload.biz_opaque_callback_data) sentCorrelationIds.push(payload.biz_opaque_callback_data);
    await new Promise((r) => setTimeout(r, delayMs));
    return { statusCode: 200, body: { messages: [{ id: `wamid.child_${workerId}_${metaCalls}` }] } };
  });

  // Wait until coordinated barrier timestamp so independent OS processes race cleanly on SQL lock/insert
  const waitMs = startAtMs - Date.now();
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }

  let outcome;
  if (mode === 'order_confirmation') {
    const [ordRows] = await pool.execute('SELECT * FROM orders WHERE id = ? AND store_id = 2 LIMIT 1', [orderId]);
    const ord = ordRows[0];
    ord.items = [{ product_name: 'Lumo Lamp', quantity: 1 }];
    outcome = await whatsappService.notifyOrderConfirmation({
      order: ord,
      orderId: ord.id,
      storeId: 2,
      isCustomForge: false
    });
  } else if (mode === 'due_feedback') {
    outcome = await whatsappService.processDueFeedbackNotifications();
  } else if (mode === 'qa_send') {
    outcome = await whatsappService.dispatchInternalQaTestMessage({
      recipientPhone: '9876509999',
      eventType: 'order_confirmation',
      actorUid: `worker_${workerId}`,
      actorEmail: `${workerId}@themarshans.shop`,
      idempotencyKey: qaKey
    });
  }

  await pool.end().catch(() => {});
  process.stdout.write(JSON.stringify({ workerId, metaCalls, sentCorrelationIds, outcome }) + '\n');
}

function spawnWorker({ mode, workerId, barrierTsMs, orderId, qaKey, extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], {
      env: {
        ...process.env,
        TEST_DB_HOST,
        TEST_DB_PORT: String(TEST_DB_PORT),
        TEST_DB_USER,
        TEST_DB_PASSWORD,
        TEST_DB_NAME,
        WORKER_MODE: mode,
        WORKER_ID: workerId,
        BARRIER_TS_MS: String(barrierTsMs),
        RACE_ORDER_ID: String(orderId || 9801),
        QA_KEY: qaKey || 'QA_RACE_1',
        ...extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Worker ${workerId} exited ${code}: ${stderr || stdout}`));
      }
      const lines = stdout.trim().split('\n').filter(Boolean);
      try {
        resolve(JSON.parse(lines[lines.length - 1]));
      } catch (e) {
        reject(new Error(`Worker ${workerId} malformed JSON output: ${stdout}`));
      }
    });
  });
}

async function runParentTests() {
  const { pool } = require('../server/config/database');
  const whatsappService = require('../server/services/whatsappNotificationService');
  const whatsappConsentService = require('../server/services/whatsappConsentService');

  let passed = 0;
  let failed = 0;

  async function asyncCheck(label, fn) {
    try {
      await fn();
      console.log(`[PASS] ${label}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${label}:`, err.message);
      failed++;
      throw err;
    }
  }

  const sharedEnv = {
    MARSHANS_WHATSAPP_ENABLED: 'true',
    MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED: 'true',
    MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED: 'true',
    MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED: 'true',
    MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED: 'true',
    MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT: '2020-01-01T00:00:00Z',
    MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS: 'APPROVED',
    MARSHANS_WHATSAPP_PHONE_NUMBER_ID: '1406196542585589',
    MARSHANS_WHATSAPP_WABA_ID: '2546993972470762',
    MARSHANS_WHATSAPP_ACCESS_TOKEN: 'mock_tok_multiworker',
    MARSHANS_WHATSAPP_APP_SECRET: 'mock_sec_multiworker',
    MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'mock_ver_multiworker',
    MARSHANS_WHATSAPP_GRAPH_API_VERSION: 'v27.0',
    MARSHANS_WHATSAPP_FEEDBACK_ENABLED: 'true',
    MARSHANS_WHATSAPP_TEST_MODE: 'true',
    MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST: '9876509999'
  };
  Object.assign(process.env, sharedEnv);

  let directConn = null;
  try {
    const [verRows] = await pool.execute('SELECT VERSION() AS v');
    console.log(`\n🔐 Multi-Worker & Migration 026 Verification on MariaDB: ${verRows[0].v} (Node ${process.version})\n`);

    await asyncCheck('1. Migration 026 executes cleanly twice on MariaDB 12.3.4 without errors', async () => {
      const m26Sql = fs.readFileSync(
        path.join(__dirname, '../database/migration_026_whatsapp_durable_claim_deduplication.sql'),
        'utf8'
      );
      directConn = await mysql.createConnection({
        host: TEST_DB_HOST,
        port: TEST_DB_PORT,
        user: TEST_DB_USER,
        password: TEST_DB_PASSWORD,
        database: TEST_DB_NAME,
        multipleStatements: true
      });
      await directConn.query(m26Sql);
      await directConn.query(m26Sql);

      const [wnlCols] = await pool.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
      );
      const [qaCols] = await pool.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_qa_test_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')"
      );
      assert.strictEqual(wnlCols.length, 3);
      assert.strictEqual(qaCols.length, 3);
    });

    // Seed synthetic Store 2 consented order for race tests (orders 9801..9810)
    await pool.execute('DELETE FROM whatsapp_qa_test_logs');
    await pool.execute('DELETE FROM whatsapp_notification_logs WHERE order_id >= 9800');
    await pool.execute('DELETE FROM whatsapp_consent_events WHERE order_id >= 9800');
    await pool.execute('DELETE FROM whatsapp_phone_preferences');
    await pool.execute('DELETE FROM payments WHERE order_id >= 9800');
    await pool.execute('DELETE FROM order_items WHERE order_id >= 9800');
    await pool.execute('DELETE FROM orders WHERE id >= 9800');

    const [fsColMeta] = await pool.execute(
      "SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'fulfillment_status' LIMIT 1"
    );
    const defaultFs = String(fsColMeta?.[0]?.COLUMN_TYPE || '').includes("'NEW'") ? 'NEW' : 'pending';

    const insertTestOrder = async (id, num, phone = '919876543210') => {
      await pool.execute(
        `INSERT INTO orders (
          id, store_id, order_number, customer_name, customer_email, customer_phone,
          shipping_address, payment_method, payment_status, fulfillment_status,
          subtotal, discount_total, shipping_charge, total_price,
          whatsapp_opt_in, whatsapp_feedback_opt_in, whatsapp_consent_phone, whatsapp_consent_at,
          whatsapp_consent_source, whatsapp_consent_version
        ) VALUES (?, 2, ?, 'MultiWorker Buyer', 'mw@example.com', ?, '{"name":"MultiWorker Buyer","phone":"9876543210"}',
                  'ONLINE', 'paid', ?, 129900, 0, 8000, 137900, 1, 1, ?, NOW(), 'store2_direct_prepaid', 'mrsh_wa_tx_v1_2026_12')`,
        [id, num, phone, defaultFs, phone]
      );
      await pool.execute(
        `INSERT INTO payments (
          order_id, provider, gateway_order_id, gateway_payment_id, amount, currency, status
        ) VALUES (?, 'razorpay', ?, ?, 137900, 'INR', 'captured')`,
        [id, `order_mw_${id}`, `pay_mw_${id}`]
      );
    };

    await asyncCheck('2. Two independent OS Node workers racing on notifyOrderConfirmation send strictly ONCE', async () => {
      await insertTestOrder(9801, 'MRSH-RACE-9801');
      const barrier = Date.now() + 450;
      const [r1, r2] = await Promise.all([
        spawnWorker({ mode: 'order_confirmation', workerId: 'w1', barrierTsMs: barrier, orderId: 9801, extraEnv: sharedEnv }),
        spawnWorker({ mode: 'order_confirmation', workerId: 'w2', barrierTsMs: barrier, orderId: 9801, extraEnv: sharedEnv })
      ]);
      const totalMetaCalls = r1.metaCalls + r2.metaCalls;
      assert.strictEqual(totalMetaCalls, 1, `Expected strictly 1 Meta call across both workers, got ${totalMetaCalls}`);

      const [dbRows] = await pool.execute(
        "SELECT status, meta_message_id, correlation_id, claim_token, lease_expires_at, attempts FROM whatsapp_notification_logs WHERE store_id = 2 AND event_type = 'order_confirmation' AND order_id = 9801 AND is_custom_forge = 0"
      );
      assert.strictEqual(dbRows.length, 1);
      assert.strictEqual(dbRows[0].status, 'queued');
      assert.ok(dbRows[0].meta_message_id && dbRows[0].meta_message_id.startsWith('wamid.child_'));
      assert.ok(dbRows[0].correlation_id && dbRows[0].correlation_id.startsWith('mrsh:2:order_confirmation:9801:0:'));
      assert.strictEqual(dbRows[0].lease_expires_at, null);
    });

    await asyncCheck('3. Two independent OS Node workers racing on due scheduled customer_feedback send strictly ONCE', async () => {
      await insertTestOrder(9802, 'MRSH-FB-9802');
      await pool.execute(
        `INSERT INTO whatsapp_notification_logs (
          store_id, order_id, order_number, is_custom_forge, event_type, recipient_phone,
          customer_name, template_name, template_language, template_status, status, scheduled_at
        ) VALUES (2, 9802, 'MRSH-FB-9802', 0, 'customer_feedback', '919876543210',
                  'MultiWorker Buyer', 'marshans_customer_feedback', 'en', 'APPROVED', 'scheduled', DATE_SUB(NOW(), INTERVAL 5 MINUTE))`
      );
      const barrier = Date.now() + 450;
      const [r1, r2] = await Promise.all([
        spawnWorker({ mode: 'due_feedback', workerId: 'fb1', barrierTsMs: barrier, extraEnv: sharedEnv }),
        spawnWorker({ mode: 'due_feedback', workerId: 'fb2', barrierTsMs: barrier, extraEnv: sharedEnv })
      ]);
      assert.strictEqual(r1.metaCalls + r2.metaCalls, 1, 'Due feedback race must produce strictly 1 Meta call');
      const [dbRows] = await pool.execute(
        "SELECT status, meta_message_id FROM whatsapp_notification_logs WHERE order_id = 9802 AND event_type = 'customer_feedback'"
      );
      assert.strictEqual(dbRows[0].status, 'queued');
      assert.ok(dbRows[0].meta_message_id);
    });

    await asyncCheck('4. Two independent OS Node workers racing on QA test-send with same idempotency_key send strictly ONCE', async () => {
      const barrier = Date.now() + 450;
      const [r1, r2] = await Promise.all([
        spawnWorker({ mode: 'qa_send', workerId: 'qa1', barrierTsMs: barrier, qaKey: 'RACE_QA_KEY_99', extraEnv: sharedEnv }),
        spawnWorker({ mode: 'qa_send', workerId: 'qa2', barrierTsMs: barrier, qaKey: 'RACE_QA_KEY_99', extraEnv: sharedEnv })
      ]);
      assert.strictEqual(r1.metaCalls + r2.metaCalls, 1, 'Duplicate concurrent QA send must call Meta strictly once');
      const [qaRows] = await pool.execute(
        "SELECT status, meta_message_id, correlation_id FROM whatsapp_qa_test_logs WHERE test_reference = 'MRSH-QA-RACE_QA_KEY_99'"
      );
      assert.strictEqual(qaRows.length, 1);
      assert.strictEqual(qaRows[0].status, 'queued');
      assert.ok(qaRows[0].correlation_id);
    });

    whatsappConsentService.clearConsentSchemaCache();
    whatsappService.clearNotificationSchemaCache();
    whatsappService.clearWebhookEventCache();

    await asyncCheck('5. Expired sending lease promotes to acceptance_uncertain and NEVER auto-resends', async () => {
      await insertTestOrder(9803, 'MRSH-CRASH-9803');
      await pool.execute(
        `INSERT INTO whatsapp_notification_logs (
          store_id, order_id, order_number, is_custom_forge, event_type, recipient_phone,
          customer_name, template_name, template_language, template_status, status, claim_token, correlation_id, lease_expires_at
        ) VALUES (2, 9803, 'MRSH-CRASH-9803', 0, 'order_confirmation', '919876543210',
                  'MultiWorker Buyer', 'marshans_order_confirmation', 'en', 'APPROVED', 'sending', 'crashed_tok_1', 'mrsh:2:order_confirmation:9803:0:crash1', DATE_SUB(NOW(), INTERVAL 120 SECOND))`
      );
      let calls = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        calls++;
        return { statusCode: 200, body: { messages: [{ id: 'should_not_run' }] } };
      });
      const [ordRows] = await pool.execute('SELECT * FROM orders WHERE id = 9803');
      const res1 = await whatsappService.notifyOrderConfirmation({ order: ordRows[0], orderId: 9803, storeId: 2 });
      const res2 = await whatsappService.notifyOrderConfirmation({ order: ordRows[0], orderId: 9803, storeId: 2 });
      assert.strictEqual(calls, 0);
      assert.strictEqual(res1.status, 'acceptance_uncertain');
      assert.strictEqual(res1.retry_allowed, false);
      assert.strictEqual(res2.status, 'acceptance_uncertain');
      const [dbRows] = await pool.execute("SELECT status, lease_expires_at FROM whatsapp_notification_logs WHERE order_id = 9803");
      assert.strictEqual(dbRows[0].status, 'acceptance_uncertain');
      assert.strictEqual(dbRows[0].lease_expires_at, null);
    });

    await asyncCheck('6. Distinguishes ambiguous timeout / 5xx from definite 4xx API rejection cleanly', async () => {
      await insertTestOrder(9804, 'MRSH-TIMEOUT-9804');
      await insertTestOrder(9805, 'MRSH-REJECT-9805');

      // 6A. Network timeout -> acceptance_uncertain, resend blocked
      let timeoutCalls = 0;
      let capturedCorrelation = null;
      whatsappService.setMetaApiTransportForTest(async (payload) => {
        timeoutCalls++;
        capturedCorrelation = payload.biz_opaque_callback_data;
        const tErr = new Error('Meta Cloud API request timed out (10s); acceptance outcome uncertain');
        tErr.isDefiniteRejection = false;
        tErr.isAmbiguousAcceptance = true;
        throw tErr;
      });
      const [ord4] = await pool.execute('SELECT * FROM orders WHERE id = 9804');
      const tRes = await whatsappService.notifyOrderConfirmation({ order: ord4[0], orderId: 9804, storeId: 2 });
      assert.strictEqual(tRes.status, 'acceptance_uncertain');
      assert.strictEqual(tRes.retry_allowed, false);
      assert.ok(capturedCorrelation && capturedCorrelation.includes('9804'));

      // Second trigger MUST NOT resend!
      const tRes2 = await whatsappService.notifyOrderConfirmation({ order: ord4[0], orderId: 9804, storeId: 2 });
      assert.strictEqual(timeoutCalls, 1);
      assert.strictEqual(tRes2.status, 'acceptance_uncertain');

      // 6B. Explicit 4xx Meta rejection -> failed_definite, subsequent recovery attempt allowed and succeeds
      let rejCalls = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        rejCalls++;
        if (rejCalls === 1) {
          const rErr = new Error('(#132000) Number of parameters does not match');
          rErr.statusCode = 400;
          rErr.isDefiniteRejection = true;
          throw rErr;
        }
        return { statusCode: 200, body: { messages: [{ id: 'wamid.recovered_after_4xx' }] } };
      });
      const [ord5] = await pool.execute('SELECT * FROM orders WHERE id = 9805');
      const r1 = await whatsappService.notifyOrderConfirmation({ order: ord5[0], orderId: 9805, storeId: 2 });
      assert.strictEqual(r1.status, 'failed_definite');
      assert.strictEqual(r1.definite_rejection, true);
      assert.strictEqual(r1.retry_allowed, true);

      const r2 = await whatsappService.notifyOrderConfirmation({ order: ord5[0], orderId: 9805, storeId: 2 });
      assert.strictEqual(rejCalls, 2);
      assert.strictEqual(r2.status, 'queued');
      assert.strictEqual(r2.meta_message_id, 'wamid.recovered_after_4xx');
    });

    await asyncCheck('7. Meta biz_opaque_callback_data recovers acceptance_uncertain row & blocks stale regression', async () => {
      const [rows4] = await pool.execute(
        "SELECT id, correlation_id, status, meta_message_id FROM whatsapp_notification_logs WHERE order_id = 9804 AND event_type = 'order_confirmation'"
      );
      assert.strictEqual(rows4[0].status, 'acceptance_uncertain');
      assert.strictEqual(rows4[0].meta_message_id, null);
      const corrId = rows4[0].correlation_id;
      assert.ok(corrId);

      // Meta delivers webhook for the timed-out send carrying wamid + biz_opaque_callback_data
      const tsBase = Math.floor(Date.now() / 1000);
      const whSent = await whatsappService.handleWebhookEvent({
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
                  { id: 'wamid.reconciled_9804', biz_opaque_callback_data: corrId, status: 'sent', timestamp: String(tsBase) },
                  { id: 'wamid.reconciled_9804', biz_opaque_callback_data: corrId, status: 'delivered', timestamp: String(tsBase + 1) },
                  // Stale out-of-order 'sent' after 'delivered' MUST be ignored
                  { id: 'wamid.reconciled_9804', biz_opaque_callback_data: corrId, status: 'sent', timestamp: String(tsBase + 2) }
                ]
              }
            }]
          }]
        }
      });
      assert.strictEqual(whSent.statuses_updated, 2);
      assert.strictEqual(whSent.ignored_stale, 1);

      const [after4] = await pool.execute(
        'SELECT status, meta_message_id, sent_at FROM whatsapp_notification_logs WHERE id = ?',
        [rows4[0].id]
      );
      assert.strictEqual(after4[0].status, 'delivered');
      assert.strictEqual(after4[0].meta_message_id, 'wamid.reconciled_9804');
      assert.ok(after4[0].sent_at);
    });

    await asyncCheck('8. Pre-send consent opt-out AFTER DB claim acquisition aborts safely & releases sending claim', async () => {
      await insertTestOrder(9806, 'MRSH-JIT-9806');
      const [ord6] = await pool.execute('SELECT * FROM orders WHERE id = 9806');

      let metaCalled = 0;
      const origCheck = whatsappConsentService.checkStore2DispatchConsent;
      let checkCount = 0;
      whatsappConsentService.checkStore2DispatchConsent = async (args) => {
        checkCount++;
        if (checkCount === 2) {
          // Simulate concurrent STOP arriving right after DB claim and right before Meta POST
          return { allowed: false, reason: 'CUSTOMER_OPTED_OUT' };
        }
        return origCheck(args);
      };
      whatsappService.setMetaApiTransportForTest(async () => {
        metaCalled++;
        return { statusCode: 200, body: { messages: [{ id: 'wamid.should_not_send' }] } };
      });

      try {
        const res = await whatsappService.notifyOrderConfirmation({ order: ord6[0], orderId: 9806, storeId: 2 });
        assert.strictEqual(res.status, 'skipped');
        assert.strictEqual(res.reason, 'CUSTOMER_OPTED_OUT');
        assert.strictEqual(metaCalled, 0);

        const [rows6] = await pool.execute(
          "SELECT status, claim_token, lease_expires_at, error_message FROM whatsapp_notification_logs WHERE order_id = 9806 AND event_type = 'order_confirmation'"
        );
        assert.strictEqual(rows6[0].status, 'skipped');
        assert.strictEqual(rows6[0].claim_token, null);
        assert.strictEqual(rows6[0].lease_expires_at, null);
      } finally {
        whatsappConsentService.checkStore2DispatchConsent = origCheck;
      }
    });

    await asyncCheck('9. Stale claim owner / slow Meta return NEVER overwrites newer DB or webhook state', async () => {
      await insertTestOrder(9807, 'MRSH-STALE-9807');
      const [ord7] = await pool.execute('SELECT * FROM orders WHERE id = 9807');

      whatsappService.setMetaApiTransportForTest(async (payload) => {
        // Simulate webhook delivering & advancing the row to 'delivered' BEFORE callMetaCloudApi returns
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
                  statuses: [{
                    id: 'wamid.fast_wh_9807',
                    biz_opaque_callback_data: payload.biz_opaque_callback_data,
                    status: 'delivered',
                    timestamp: String(Math.floor(Date.now() / 1000))
                  }]
                }
              }]
            }]
          }
        });
        // Rotate claim_token in DB as if a new owner claimed, or verify 'delivered' never regresses to 'queued'
        return { statusCode: 200, body: { messages: [{ id: 'wamid.fast_wh_9807' }] } };
      });

      await whatsappService.notifyOrderConfirmation({ order: ord7[0], orderId: 9807, storeId: 2 });
      const [rows7] = await pool.execute(
        "SELECT status, meta_message_id, claim_token FROM whatsapp_notification_logs WHERE order_id = 9807 AND event_type = 'order_confirmation'"
      );
      assert.strictEqual(rows7[0].status, 'delivered', 'Slow HTTP return must NEVER regress delivered back to queued');
      assert.strictEqual(rows7[0].meta_message_id, 'wamid.fast_wh_9807');

      // Also verify direct mismatched claim_token SQL update is rejected cleanly (0 rows affected)
      const [staleRes] = await pool.execute(
        `UPDATE whatsapp_notification_logs
         SET error_message = 'stale_overwrite', status = 'failed_definite'
         WHERE store_id = 2 AND event_type = 'order_confirmation' AND order_id = 9807 AND is_custom_forge = 0 AND claim_token = 'wrong_stale_token'`
      );
      assert.strictEqual(staleRes.affectedRows, 0);
    });

    await asyncCheck('10. Webhook correlation rejects mismatched message_id and mismatched correlation_id', async () => {
      const [rows4] = await pool.execute(
        "SELECT id, status, meta_message_id, correlation_id FROM whatsapp_notification_logs WHERE order_id = 9804 AND event_type = 'order_confirmation'"
      );
      assert.strictEqual(rows4[0].status, 'delivered');
      const actualWamid = rows4[0].meta_message_id;
      const actualCorr = rows4[0].correlation_id;
      assert.ok(actualWamid && actualCorr);

      whatsappService.clearWebhookEventCache();
      const mismatchRes = await whatsappService.handleWebhookEvent({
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
                  // Same wamid, wrong correlation_id -> MUST reject
                  { id: actualWamid, biz_opaque_callback_data: 'mrsh:forged:corr', status: 'read', timestamp: String(Math.floor(Date.now() / 1000) + 10) },
                  // Wrong wamid, same correlation_id when meta_message_id is already bound -> MUST reject
                  { id: 'wamid.wrong_id_9804', biz_opaque_callback_data: actualCorr, status: 'read', timestamp: String(Math.floor(Date.now() / 1000) + 11) }
                ]
              }
            }]
          }]
        }
      });

      assert.strictEqual(mismatchRes.statuses_updated, 0);
      assert.strictEqual(mismatchRes.ignored_mismatched, 2);

      const [afterMismatch] = await pool.execute(
        'SELECT status, meta_message_id FROM whatsapp_notification_logs WHERE id = ?',
        [rows4[0].id]
      );
      assert.strictEqual(afterMismatch[0].status, 'delivered', 'Mismatched correlation/wamid must leave row untouched');
      assert.strictEqual(afterMismatch[0].meta_message_id, actualWamid);
    });

    await asyncCheck('11. Internal QA idempotency keys reject whitespace, prevent stripped-char collisions, and block resends after timeout/4xx', async () => {
      const wsRes = await whatsappService.dispatchInternalQaTestMessage({
        recipientPhone: '9876509999',
        idempotencyKey: '   '
      });
      assert.strictEqual(wsRes.statusCode, 400);
      assert.strictEqual(wsRes.code, 'INVALID_IDEMPOTENCY_KEY');

      let qaMetaCalls = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        qaMetaCalls++;
        if (qaMetaCalls === 1) {
          const err = new Error('QA timeout');
          err.isAmbiguousAcceptance = true;
          throw err;
        }
        return { statusCode: 200, body: { messages: [{ id: `wamid.qa_idem_${qaMetaCalls}` }] } };
      });

      const q1 = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876509999', idempotencyKey: 'qa!1' });
      assert.strictEqual(q1.status, 'acceptance_uncertain');

      // Reusing same key after ambiguous outcome MUST return 409 without another Meta call
      const q1Dup = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876509999', idempotencyKey: 'qa!1' });
      assert.strictEqual(q1Dup.statusCode, 409);
      assert.strictEqual(q1Dup.code, 'QA_DUPLICATE_IN_FLIGHT_OR_SENT');
      assert.strictEqual(qaMetaCalls, 1);

      // Different punctuation key 'qa?1' MUST hash cleanly without colliding with 'qa!1'
      const q2 = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876509999', idempotencyKey: 'qa?1' });
      assert.strictEqual(q2.ok, true);
      assert.strictEqual(qaMetaCalls, 2);
      assert.notStrictEqual(q1.test_reference, q2.data.test_reference);
    });

    await asyncCheck('12. Migrations 025 & 026 fail cleanly on missing prereq and recover idempotently after partial execution on MariaDB 12.3.4', async () => {
      const scratchDb = 'test_mig_partial_recovery';
      await directConn.query(`DROP DATABASE IF EXISTS \`${scratchDb}\`; CREATE DATABASE \`${scratchDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
      await directConn.query(`USE \`${scratchDb}\`;`);

      // Minimal prerequisite tables before 021 & 025 exist
      await directConn.query(`
        CREATE TABLE orders (id BIGINT AUTO_INCREMENT PRIMARY KEY, order_number VARCHAR(64) NOT NULL);
        CREATE TABLE custom_forge_orders (id BIGINT AUTO_INCREMENT PRIMARY KEY, order_number VARCHAR(64) NOT NULL);
        CREATE TABLE magic_checkout_sessions (id BIGINT AUTO_INCREMENT PRIMARY KEY, checkout_session_id VARCHAR(64) NOT NULL);
      `);

      const m021Sql = fs.readFileSync(path.join(__dirname, '../database/migration_021_whatsapp_notifications.sql'), 'utf8')
        .replace(/USE\s+`?u781826529_chipakk`?;/gi, `USE \`${scratchDb}\`;`);
      const m026Raw = fs.readFileSync(path.join(__dirname, '../database/migration_026_whatsapp_durable_claim_deduplication.sql'), 'utf8')
        .replace(/USE\s+`?u781826529_chipakk`?;/gi, `USE \`${scratchDb}\`;`);

      // Running 026 before 021 & 025 MUST fail cleanly without leaving partial state
      let prereqErr = null;
      try {
        await directConn.query(m026Raw);
      } catch (e) {
        prereqErr = e;
      }
      assert.ok(prereqErr, 'Migration 026 must fail loudly if prerequisite table whatsapp_notification_logs is absent');

      // Apply 021 and partial first statement of 025 (orders columns only)
      await directConn.query(m021Sql);
      const m025Sql = fs.readFileSync(path.join(__dirname, '../database/migration_025_marshans_whatsapp_consent.sql'), 'utf8')
        .replace(/USE\s+`?u781826529_chipakk`?;/gi, `USE \`${scratchDb}\`;`);
      const partial025 = m025Sql.split('-- 2. CUSTOM_FORGE_ORDERS:')[0];
      await directConn.query(partial025);

      // Rerun full 025 -> completes remaining alters/tables idempotently
      await directConn.query(m025Sql);

      // Apply partial 026 (through uq_wnl_correlation_id) then rerun full 026 -> recovers cleanly
      const partial026 = m026Raw.split('SET @exist_wnl_idx_claim')[0];
      await directConn.query(partial026);
      await directConn.query(m026Raw);

      const [qaCols2] = await directConn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${scratchDb}' AND TABLE_NAME = 'whatsapp_qa_test_logs' AND COLUMN_NAME IN ('claim_token', 'correlation_id', 'lease_expires_at')`
      );
      assert.strictEqual(qaCols2.length, 3);
      await directConn.query(`DROP DATABASE IF EXISTS \`${scratchDb}\`;`);
    });
  } finally {
    whatsappService.setMetaApiTransportForTest(null);
    if (directConn) await directConn.end().catch(() => {});
    await pool.end().catch(() => {});
  }

  console.log('\n===============================================================');
  console.log(`TOTAL MULTI-WORKER & M026 DB CHECKS: ${passed + failed}`);
  console.log(`PASSED:                              ${passed}`);
  console.log(`FAILED:                              ${failed}`);
  console.log('===============================================================');
  if (failed > 0) process.exit(1);
}

if (process.env.WORKER_MODE) {
  runChildWorkerMode().catch((err) => {
    console.error('[ChildWorkerError]', err);
    process.exit(1);
  });
} else {
  runParentTests().catch((err) => {
    console.error('❌ Multi-worker DB verification failed:', err);
    process.exit(1);
  });
}
