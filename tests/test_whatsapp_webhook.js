/**
 * Meta WhatsApp Cloud API Webhook Integration Test Suite — THE MARSHANS (Store ID 2)
 * tests/test_whatsapp_webhook.js
 *
 * Tests GET verification, POST X-Hub-Signature-256 verification, status updates
 * (sent, delivered, read, failed), inbound messages, duplicate event suppression,
 * out-of-order regression immunity, Store ID 2 isolation, secret sanitization,
 * and Express route mounting on server/app.js.
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { createFakePool, installFakePool } = require('./helpers/fake_db');

// Seed in-memory whatsapp_notification_logs rows before loading app
const mockLogs = [
  {
    id: 101,
    store_id: 2,
    order_id: 501,
    order_number: 'MRSH-2026-0501',
    is_custom_forge: 0,
    event_type: 'order_confirmation',
    recipient_phone: '919876543210',
    customer_name: 'Aarav Rao',
    template_name: 'marshans_order_confirmation',
    status: 'queued',
    meta_message_id: 'wamid.HBgMOTE5ODc2NTQzMjEwVAgARGBIQUI1MA==',
    error_message: null,
    sent_at: null
  },
  {
    id: 102,
    store_id: 2,
    order_id: 502,
    order_number: 'CF-MRSH-2026-0042',
    is_custom_forge: 1,
    event_type: 'shipping_update',
    recipient_phone: '919123456789',
    customer_name: 'Diya Menon',
    template_name: 'marshans_shipping_update',
    status: 'sent',
    meta_message_id: 'wamid.HBgMOTE5MTIzNDU2Nzg5VAgARGBIQUI1Mg==',
    error_message: null,
    sent_at: new Date('2026-12-10T10:00:00Z')
  },
  {
    id: 201,
    store_id: 1, // Store 1 (CHIPAKK) row — must NEVER be mutated by Store 2 webhook
    order_id: 999,
    order_number: 'CHK-2026-0999',
    is_custom_forge: 0,
    event_type: 'order_confirmation',
    recipient_phone: '919000000000',
    customer_name: 'Chipakk Row',
    template_name: 'none',
    status: 'queued',
    meta_message_id: 'wamid.CHIPAKK_ISOLATED_001',
    error_message: null,
    sent_at: null
  }
];

let updateCallCount = 0;

const fakePool = createFakePool([
  [/SELECT TABLE_NAME FROM INFORMATION_SCHEMA\.TABLES/i, () => [[{ TABLE_NAME: 'whatsapp_notification_logs' }]]],
  [/SELECT id, store_id, status, error_message, sent_at.*FROM whatsapp_notification_logs WHERE meta_message_id = \? AND store_id = 2 LIMIT 1/i, (sql, params) => {
    const row = mockLogs.find((r) => r.meta_message_id === params[0] && r.store_id === 2);
    return [[row].filter(Boolean)];
  }],
  [/UPDATE whatsapp_notification_logs SET status = \?, error_message = \?, sent_at = COALESCE\(sent_at, \?\).*WHERE id = \? AND store_id = 2/i, (sql, params) => {
    updateCallCount++;
    const status = params[0];
    const errorMessage = params[1];
    const sentAt = params[2];
    const id = params[params.length - 2];
    const row = mockLogs.find((r) => r.id === id && r.store_id === 2);
    if (row) {
      row.status = status;
      row.error_message = errorMessage;
      if (!row.sent_at) row.sent_at = sentAt;
    }
    return [{ affectedRows: row ? 1 : 0 }];
  }],
  [/UPDATE whatsapp_notification_logs SET status = \?, error_message = \?.*WHERE id = \? AND store_id = 2/i, (sql, params) => {
    updateCallCount++;
    const status = params[0];
    const errorMessage = params[1];
    const id = params[params.length - 2];
    const row = mockLogs.find((r) => r.id === id && r.store_id === 2);
    if (row) {
      row.status = status;
      row.error_message = errorMessage;
    }
    return [{ affectedRows: row ? 1 : 0 }];
  }],
  [/SELECT id, store_id, order_number.*FROM whatsapp_notification_logs ORDER BY id DESC LIMIT 25/i, () => [mockLogs.slice(0, 25)]]
]);

installFakePool(fakePool);

const app = require('../server/app');
const whatsappService = require('../server/services/whatsappNotificationService');

function signPayload(rawBody, appSecret) {
  return 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
}

function makeMarshansWebhookPayload({
  wabaId = '2546993972470762',
  phoneNumberId = '1406196542585589',
  field = 'messages',
  messagingProduct = 'whatsapp',
  statuses = [],
  messages = []
} = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field,
            value: {
              messaging_product: messagingProduct,
              metadata: {
                display_phone_number: '919999999999',
                phone_number_id: phoneNumberId
              },
              ...(statuses.length > 0 ? { statuses } : {}),
              ...(messages.length > 0 ? { messages } : {})
            }
          }
        ]
      }
    ]
  };
}

let totalChecks = 0;
let passedChecks = 0;

async function check(title, fn) {
  totalChecks++;
  try {
    await fn();
    passedChecks++;
    console.log(`[PASS] ${title}`);
  } catch (err) {
    console.error(`[FAIL] ${title}:`, err.message);
    throw err;
  }
}

async function runTests() {
  console.log('\n===============================================================');
  console.log('🔐 THE MARSHANS — META WHATSAPP WEBHOOK INTEGRATION TEST SUITE');
  console.log('===============================================================\n');

  const origEnv = { ...process.env };
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const VERIFY_TOKEN = 'test_marshans_verify_token_12345';
  const APP_SECRET = 'test_meta_app_secret_9876543210';
  const WABA_ID = '2546993972470762';
  const PHONE_NUMBER_ID = '1406196542585589';

  const configureValidEnv = () => {
    process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN = VERIFY_TOKEN;
    process.env.MARSHANS_WHATSAPP_APP_SECRET = APP_SECRET;
    process.env.MARSHANS_WHATSAPP_WABA_ID = WABA_ID;
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = PHONE_NUMBER_ID;
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'test_access_token_xyz';
  };

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: GET VERIFICATION ENDPOINT
    // -------------------------------------------------------------------------
    console.log('--- SUITE 1: GET /api/whatsapp/webhook VERIFICATION ---');

    await check('1.1 Fails closed with 503 when MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN is missing', async () => {
      configureValidEnv();
      delete process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN;
      const res = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=&hub.challenge=ch_123`
      );
      assert.strictEqual(res.status, 503);
    });

    await check('1.2 Returns 200 and raw plain-text challenge for valid hub.mode & hub.verify_token', async () => {
      configureValidEnv();
      const res = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=1158201444`
      );
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/plain/i);
      const body = await res.text();
      assert.strictEqual(body, '1158201444');
    });

    await check('1.3 Rejects invalid verification token with 403', async () => {
      configureValidEnv();
      const res = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=ch_999`
      );
      assert.strictEqual(res.status, 403);
    });

    await check('1.4 Rejects invalid hub.mode or missing hub.challenge with 403', async () => {
      configureValidEnv();
      const badModeRes = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=unsubscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=ch_111`
      );
      assert.strictEqual(badModeRes.status, 403);

      const noChallengeRes = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}`
      );
      assert.strictEqual(noChallengeRes.status, 403);
    });

    await check('1.5 Rejects Store 1 (CHIPAKK) explicit header and unknown store (3) on GET verification with 403', async () => {
      configureValidEnv();
      const res1 = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=ch_111`,
        { headers: { 'X-Store-ID': '1' } }
      );
      assert.strictEqual(res1.status, 403);

      const res3 = await fetch(
        `${baseUrl}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=ch_111`,
        { headers: { 'X-Store-ID': '3' } }
      );
      assert.strictEqual(res3.status, 403);
    });

    // -------------------------------------------------------------------------
    // SUITE 2: POST SIGNATURE VALIDATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 2: POST X-Hub-Signature-256 VALIDATION ---');

    await check('2.1 Fails closed with 503 when MARSHANS_WHATSAPP_APP_SECRET is not configured', async () => {
      configureValidEnv();
      delete process.env.MARSHANS_WHATSAPP_APP_SECRET;
      const rawBody = JSON.stringify(makeMarshansWebhookPayload());
      const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, 'any_secret')
        },
        body: rawBody
      });
      assert.strictEqual(res.status, 503);
    });

    await check('2.2 Rejects POST with missing or tampered X-Hub-Signature-256 (401) without touching DB', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const beforeUpdates = updateCallCount;
      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{ id: mockLogs[0].meta_message_id, status: 'sent', timestamp: '1700000001' }]
      }));

      const missingSigRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody
      });
      assert.strictEqual(missingSigRes.status, 401);

      const badSigRes = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, 'wrong_app_secret')
        },
        body: rawBody
      });
      assert.strictEqual(badSigRes.status, 401);
      assert.strictEqual(updateCallCount, beforeUpdates);
      assert.strictEqual(mockLogs[0].status, 'queued');
    });

    await check('2.3 Rejects Store 1 (X-Store-ID: 1) and unsupported store (X-Store-ID: 3) on POST with 403', async () => {
      configureValidEnv();
      const rawBody = JSON.stringify(makeMarshansWebhookPayload());
      for (const storeHdr of ['1', '3']) {
        const resBad = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Store-ID': storeHdr,
            'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
          },
          body: rawBody
        });
        assert.strictEqual(resBad.status, 403);
      }
    });

    // -------------------------------------------------------------------------
    // SUITE 3: MESSAGE STATUS EVENTS (sent, delivered, read, failed)
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 3: MESSAGE STATUS UPDATES (sent, delivered, read, failed) ---');

    await check('3.1 Processes sent -> delivered -> read lifecycle updates cleanly on Store 2 log row', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const targetId = mockLogs[0].meta_message_id;

      for (const [st, ts] of [['sent', '1700000100'], ['delivered', '1700000200'], ['read', '1700000300']]) {
        const rawBody = JSON.stringify(makeMarshansWebhookPayload({
          statuses: [{ id: targetId, status: st, timestamp: ts, recipient_id: '919876543210' }]
        }));
        const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
          },
          body: rawBody
        });
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        assert.strictEqual(body.success, true);
        assert.strictEqual(body.data.statuses_updated, 1);
        assert.strictEqual(mockLogs[0].status, st);
      }
      assert.ok(mockLogs[0].sent_at instanceof Date);
    });

    await check('3.2 Processes failed status with Meta error details on Store 2 log row', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const targetId = mockLogs[1].meta_message_id;

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{
          id: targetId,
          status: 'failed',
          timestamp: '1700000500',
          recipient_id: '919123456789',
          errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Recipient unavailable' } }]
        }]
      }));
      const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.data.statuses_updated, 1);
      assert.strictEqual(mockLogs[1].status, 'failed');
      assert.match(mockLogs[1].error_message, /131026.*Message undeliverable.*Recipient unavailable/);
    });

    // -------------------------------------------------------------------------
    // SUITE 4: DUPLICATE EVENT & OUT-OF-ORDER PROTECTION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 4: DUPLICATE & OUT-OF-ORDER EVENT PROTECTION ---');

    await check('4.1 Duplicate status webhook replay is suppressed (both cache and DB level)', async () => {
      configureValidEnv();
      const targetId = mockLogs[0].meta_message_id;
      const beforeUpdates = updateCallCount;

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{ id: targetId, status: 'read', timestamp: '1700000300', recipient_id: '919876543210' }]
      }));

      // Hit 1: caught by in-memory fingerprint cache
      const res1 = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res1.status, 200);
      const body1 = await res1.json();
      assert.strictEqual(body1.data.duplicates_skipped, 1);
      assert.strictEqual(updateCallCount, beforeUpdates);

      // Hit 2: even after cache clear (e.g. server restart), DB status equality prevents duplicate update
      whatsappService.clearWebhookEventCache();
      const res2 = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res2.status, 200);
      const body2 = await res2.json();
      assert.strictEqual(body2.data.duplicates_skipped, 1);
      assert.strictEqual(updateCallCount, beforeUpdates);
    });

    await check('4.2 Out-of-order stale status (sent after read) does not regress status', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const beforeUpdates = updateCallCount;

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{ id: mockLogs[0].meta_message_id, status: 'sent', timestamp: '1700000050' }]
      }));
      const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.data.ignored_stale, 1);
      assert.strictEqual(mockLogs[0].status, 'read');
      assert.strictEqual(updateCallCount, beforeUpdates);
    });

    await check('4.3 Inbound customer messages are processed safely and duplicate deliveries skipped', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        messages: [{
          from: '919876543210',
          id: 'wamid.INBOUND_MSG_001',
          timestamp: '1700000900',
          type: 'text',
          text: { body: 'Hi, checking on my Lady Justice order' }
        }]
      }));

      const res1 = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res1.status, 200);
      const body1 = await res1.json();
      assert.strictEqual(body1.data.messages_processed, 1);

      const res2 = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res2.status, 200);
      const body2 = await res2.json();
      assert.strictEqual(body2.data.messages_processed, 0);
      assert.strictEqual(body2.data.duplicates_skipped, 1);
    });

    // -------------------------------------------------------------------------
    // SUITE 5: STORE ID 2 ACCOUNT ISOLATION & SECRETS SANITIZATION
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 5: STORE ID 2 ISOLATION & SECRET SANITIZATION ---');

    await check('5.1 Ignores foreign/CHIPAKK WABA ID and foreign phone_number_id events cleanly', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const beforeUpdates = updateCallCount;

      const foreignWabaBody = JSON.stringify(makeMarshansWebhookPayload({
        wabaId: '9999999999999999',
        statuses: [{ id: mockLogs[2].meta_message_id, status: 'delivered', timestamp: '1700001000' }]
      }));
      const resWaba = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(foreignWabaBody, APP_SECRET)
        },
        body: foreignWabaBody
      });
      assert.strictEqual(resWaba.status, 200);
      const bodyWaba = await resWaba.json();
      assert.strictEqual(bodyWaba.data.ignored_foreign_accounts, 1);

      const foreignPhoneBody = JSON.stringify(makeMarshansWebhookPayload({
        phoneNumberId: '8888888888888888',
        statuses: [{ id: mockLogs[2].meta_message_id, status: 'delivered', timestamp: '1700001001' }]
      }));
      const resPhone = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(foreignPhoneBody, APP_SECRET)
        },
        body: foreignPhoneBody
      });
      assert.strictEqual(resPhone.status, 200);
      const bodyPhone = await resPhone.json();
      assert.strictEqual(bodyPhone.data.ignored_foreign_accounts, 1);

      assert.strictEqual(updateCallCount, beforeUpdates);
      assert.strictEqual(mockLogs[2].status, 'queued');
    });

    await check('5.2 Store 1 database row is strictly immune even with matching Store 2 WABA/Phone envelope', async () => {
      configureValidEnv();
      whatsappService.clearWebhookEventCache();
      const beforeUpdates = updateCallCount;

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{ id: mockLogs[2].meta_message_id, status: 'delivered', timestamp: '1700001100' }]
      }));
      const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.data.statuses_unmatched, 1);
      assert.strictEqual(updateCallCount, beforeUpdates);
      assert.strictEqual(mockLogs[2].status, 'queued');
    });

    await check('5.2b Disabled / unconfigured production WABA & Phone Number fails closed cleanly on webhook without DB writes', async () => {
      configureValidEnv();
      delete process.env.MARSHANS_WHATSAPP_WABA_ID;
      delete process.env.MARSHANS_WHATSAPP_BUSINESS_ACCOUNT_ID;
      delete process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID;
      whatsappService.clearWebhookEventCache();
      const beforeUpdates = updateCallCount;

      const rawBody = JSON.stringify(makeMarshansWebhookPayload({
        statuses: [{ id: mockLogs[0].meta_message_id, status: 'delivered', timestamp: '1700001200' }]
      }));
      const res = await fetch(`${baseUrl}/api/whatsapp/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, APP_SECRET)
        },
        body: rawBody
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.data.account_unconfigured, true);
      assert.strictEqual(body.data.statuses_updated, 0);
      assert.strictEqual(updateCallCount, beforeUpdates);
    });

    await check('5.3 getWhatsAppStatus exposes webhook readiness booleans without leaking secrets', async () => {
      configureValidEnv();
      const status = await whatsappService.getWhatsAppStatus();
      assert.strictEqual(status.webhook_verify_token_configured, true);
      assert.strictEqual(status.app_secret_configured, true);
      const serialized = JSON.stringify(status);
      assert.strictEqual(serialized.includes(VERIFY_TOKEN), false);
      assert.strictEqual(serialized.includes(APP_SECRET), false);
      assert.strictEqual(serialized.includes('test_access_token_xyz'), false);
    });

    console.log('\n===============================================================');
    console.log(`TOTAL WEBHOOK CHECKS: ${totalChecks}`);
    console.log(`PASSED:               ${passedChecks}`);
    console.log('FAILED:               0');
    console.log('===============================================================');
    console.log('✅ ALL WHATSAPP WEBHOOK INTEGRATION CHECKS PASSED!\n');
  } finally {
    process.env = origEnv;
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('\n❌ WHATSAPP WEBHOOK TEST SUITE FAILED:', err);
  process.exit(1);
});
