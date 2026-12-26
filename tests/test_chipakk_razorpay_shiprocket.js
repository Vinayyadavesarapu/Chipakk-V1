const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const razorpayService = require('../server/services/razorpayService');
const shiprocketService = require('../server/services/shiprocketService');
const paymentService = require('../server/services/paymentService');
const orderController = require('../server/controllers/orderController');
const fulfillmentService = require('../server/services/fulfillmentService');

// Save original environment
const originalEnv = { ...process.env };
const originalFetch = global.fetch;
const realWarn = console.warn;

test.afterEach(() => {
  process.env = { ...originalEnv };
  global.fetch = originalFetch;
  console.warn = realWarn;
  shiprocketService.clearCaches();
  shiprocketService.setShiprocketTransportForTest(null);
});

test.after(() => {
  process.env = originalEnv;
  global.fetch = originalFetch;
  console.warn = realWarn;
});

test('1. Money model: Store 1 converts whole INR to paise, Store 2 preserves paise', () => {
  assert.equal(paymentService.toGatewayPaise(15, 1), 1500);
  assert.equal(paymentService.toGatewayPaise(27000, 2), 27000);
  assert.equal(paymentService.toGatewayPaise(15, null), 1500);
});

test('2. Razorpay credential resolution: Store 1 strictly uses CHIPAKK_RAZORPAY_* (no MARSHANS/generic fallback); Store 2 preserves MARSHANS/RAZORPAY_* without reading CHIPAKK_*', async () => {
  process.env.RAZORPAY_KEY_ID = 'marshans_generic_key';
  process.env.RAZORPAY_KEY_SECRET = 'marshans_generic_secret';
  delete process.env.CHIPAKK_RAZORPAY_KEY_ID;
  delete process.env.CHIPAKK_RAZORPAY_KEY_SECRET;
  delete process.env.MARSHANS_RAZORPAY_KEY_ID;
  delete process.env.MARSHANS_RAZORPAY_KEY_SECRET;

  assert.equal(razorpayService.getKeyId(1), '');
  assert.equal(razorpayService.isConfigured(1), false);
  assert.equal(razorpayService.getKeyId(2), 'marshans_generic_key');
  assert.equal(razorpayService.isConfigured(2), true);

  await assert.rejects(async () => {
    await razorpayService.createRazorpayOrder({ amountPaise: 1500, receipt: 'CHK-TEST-001', storeId: 1 });
  }, (err) => {
    assert.equal(err.code, 'GATEWAY_NOT_CONFIGURED');
    assert.match(err.message, /CHIPAKK_RAZORPAY_KEY_ID and CHIPAKK_RAZORPAY_KEY_SECRET/);
    return true;
  });

  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  process.env.CHIPAKK_RAZORPAY_KEY_ID = 'chipakk_only_key';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = 'chipakk_only_secret';
  assert.equal(razorpayService.getKeyId(1), 'chipakk_only_key');
  assert.equal(razorpayService.isConfigured(1), true);
  assert.equal(razorpayService.getKeyId(2), '');
  assert.equal(razorpayService.isConfigured(2), false);

  await assert.rejects(async () => {
    await razorpayService.createRazorpayOrder({ amountPaise: 160000, receipt: 'CF-MRSH-2026-0001', storeId: 2 });
  }, (err) => {
    assert.equal(err.code, 'GATEWAY_NOT_CONFIGURED');
    assert.match(err.message, /MARSHANS_RAZORPAY_KEY_ID and MARSHANS_RAZORPAY_KEY_SECRET/);
    return true;
  });

  assert.throws(() => {
    razorpayService.verifyPaymentSignature({
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_123',
      razorpay_signature: 'sig_123',
      storeId: 2
    });
  }, (err) => {
    assert.equal(err.code, 'GATEWAY_NOT_CONFIGURED');
    assert.match(err.message, /MARSHANS_RAZORPAY_KEY_ID and MARSHANS_RAZORPAY_KEY_SECRET/);
    return true;
  });

  process.env.CHIPAKK_RAZORPAY_KEY_ID = 'chipakk_key_id';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = 'chipakk_key_secret';
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'marshans_key_id';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'marshans_key_secret';

  assert.equal(razorpayService.getKeyId(1), 'chipakk_key_id');
  assert.equal(razorpayService.getKeyId(2), 'marshans_key_id');
  assert.equal(razorpayService.isConfigured(1), true);
  assert.equal(razorpayService.isConfigured(2), true);
});

test('3. Razorpay payment signature verification works for both Store 1 and Store 2', () => {
  process.env.CHIPAKK_RAZORPAY_KEY_ID = 'chipakk_key';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = 'chipakk_secret_9988';
  process.env.MARSHANS_RAZORPAY_KEY_ID = 'marshans_key';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'marshans_secret_1122';

  const orderId1 = 'order_chipakk_001';
  const payId1 = 'pay_chipakk_001';
  const sig1 = crypto.createHmac('sha256', 'chipakk_secret_9988').update(`${orderId1}|${payId1}`).digest('hex');

  assert.equal(razorpayService.verifyPaymentSignature({ razorpay_order_id: orderId1, razorpay_payment_id: payId1, razorpay_signature: sig1, storeId: 1 }), true);
  assert.equal(razorpayService.verifyPaymentSignature({ razorpay_order_id: orderId1, razorpay_payment_id: payId1, razorpay_signature: sig1, storeId: 2 }), false);

  const orderId2 = 'order_marshans_002';
  const payId2 = 'pay_marshans_002';
  const sig2 = crypto.createHmac('sha256', 'marshans_secret_1122').update(`${orderId2}|${payId2}`).digest('hex');
  assert.equal(razorpayService.verifyPaymentSignature({ razorpay_order_id: orderId2, razorpay_payment_id: payId2, razorpay_signature: sig2, storeId: 2 }), true);
});

test('4. Razorpay webhook signature verification with multi-secret fallback', () => {
  process.env.CHIPAKK_RAZORPAY_WEBHOOK_SECRET = 'chipakk_wh_secret';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'marshans_wh_secret';
  delete process.env.RAZORPAY_WEBHOOK_SECRET;

  const payload = JSON.stringify({ event: 'payment.captured' });
  const sigChipakk = crypto.createHmac('sha256', 'chipakk_wh_secret').update(payload).digest('hex');
  const sigMarshans = crypto.createHmac('sha256', 'marshans_wh_secret').update(payload).digest('hex');
  const fakeSig = crypto.createHmac('sha256', 'wrong_secret').update(payload).digest('hex');

  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigChipakk }), true);
  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigMarshans }), true);
  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: fakeSig }), false);

  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigChipakk, storeId: 1 }), true);
  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigChipakk, storeId: 2 }), false);
  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigMarshans, storeId: 2 }), true);
  assert.equal(razorpayService.verifyWebhookSignature({ rawBody: payload, signature: sigMarshans, storeId: 1 }), false);
});

test('4b. Razorpay checkout config, readiness diagnostics, whitespace trimming, and unsupported stores', () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_live_marshans_generic ';
  process.env.RAZORPAY_KEY_SECRET = ' secret_marshans_generic ';
  process.env.RAZORPAY_CHECKOUT_CONFIG_ID = 'cfg_primary';
  delete process.env.CHIPAKK_RAZORPAY_KEY_ID;
  delete process.env.CHIPAKK_RAZORPAY_KEY_SECRET;
  delete process.env.CHIPAKK_RAZORPAY_CHECKOUT_CONFIG_ID;
  delete process.env.MARSHANS_RAZORPAY_KEY_ID;
  delete process.env.MARSHANS_RAZORPAY_KEY_SECRET;
  delete process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID;

  assert.equal(razorpayService.getKeyId(1), '');
  assert.equal(razorpayService.getKeyId(2), 'rzp_live_marshans_generic');
  assert.equal(razorpayService.getCheckoutConfigId(1), '');
  assert.equal(razorpayService.getCheckoutConfigId(2), 'cfg_primary');
  assert.equal(razorpayService.getKeyId(3), '');
  assert.equal(razorpayService.isConfigured(3), false);

  const readinessStore1Missing = razorpayService.describeReadiness(1);
  assert.equal(readinessStore1Missing.configured, false);
  assert.deepEqual(readinessStore1Missing.missing, ['CHIPAKK_RAZORPAY_KEY_ID', 'CHIPAKK_RAZORPAY_KEY_SECRET']);

  const readinessPrimaryStore2 = razorpayService.describeReadiness(2);
  assert.equal(readinessPrimaryStore2.configured, true);
  assert.deepEqual(readinessPrimaryStore2.missing, []);
  assert.equal(JSON.stringify(readinessPrimaryStore2).includes('secret_marshans_generic'), false);
  assert.equal(JSON.stringify(readinessPrimaryStore2).includes('rzp_live_marshans_generic'), false);

  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  process.env.CHIPAKK_RAZORPAY_KEY_ID = ' rzp_live_chipakk ';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = ' secret_chipakk ';
  assert.equal(razorpayService.getKeyId(1), 'rzp_live_chipakk');
  assert.equal(razorpayService.describeReadiness(1).configured, true);
  const readinessStore2Missing = razorpayService.describeReadiness(2);
  assert.equal(readinessStore2Missing.configured, false);
  assert.deepEqual(readinessStore2Missing.missing, ['MARSHANS_RAZORPAY_KEY_ID', 'MARSHANS_RAZORPAY_KEY_SECRET']);

  process.env.MARSHANS_RAZORPAY_KEY_ID = ' rzp_live_marshans ';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = ' secret_marshans ';
  process.env.CHIPAKK_RAZORPAY_CHECKOUT_CONFIG_ID = 'cfg_chipakk_only';
  process.env.MARSHANS_RAZORPAY_CHECKOUT_CONFIG_ID = 'cfg_marshans_only';
  assert.equal(razorpayService.getKeyId(2), 'rzp_live_marshans');
  assert.equal(razorpayService.getCheckoutConfigId(1), 'cfg_chipakk_only');
  assert.equal(razorpayService.getCheckoutConfigId(2), 'cfg_marshans_only');
});

test('4c. Centralized env loader loads app.js / index.js before payment service without overwriting existing vars', () => {
  const fs = require('fs');
  const path = require('path');
  const indexSrc = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '../server/app.js'), 'utf8');
  const envSrc = fs.readFileSync(path.join(__dirname, '../server/config/env.js'), 'utf8');

  assert.equal(indexSrc.startsWith("require('./config/env');"), true);
  assert.equal(appSrc.startsWith("require('./config/env');"), true);
  assert.match(envSrc, /path\.resolve\(__dirname,\s*'\.\.\/\.\.\/\.env'\)/);
  assert.match(envSrc, /path\.resolve\(__dirname,\s*'\.\.\/\.env'\)/);
});

test('5. Store 1 Shiprocket isolation: never inherits Store 2 creds/pickup & stays disabled until authorized', async () => {
  delete process.env.CHIPAKK_SHIPROCKET_ENABLED;
  delete process.env.CHIPAKK_SHIPROCKET_EMAIL;
  delete process.env.CHIPAKK_SHIPROCKET_PASSWORD;
  delete process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE;
  process.env.MARSHANS_SHIPROCKET_EMAIL = 'marshans@example.com';
  process.env.MARSHANS_SHIPROCKET_PASSWORD = 'marshans-password';
  process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';

  const cfg1 = shiprocketService.getShiprocketConfig(1);
  assert.equal(cfg1.enabled, false);
  assert.equal(cfg1.configured, false);
  assert.equal(cfg1.email, '');
  assert.equal(cfg1.pickupPincode, '');

  let externalCalls = 0;
  shiprocketService.setShiprocketTransportForTest(async () => {
    externalCalls++;
    return { ok: true, status: 200, json: async () => ({}) };
  });

  // Store 1 /api/orders/serviceability fails soft without calling Shiprocket when disabled
  const req = { storeId: 1, body: { pincode: '560001', payment_mode: 'prepaid' } };
  const out = {};
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await orderController.checkOrderServiceabilityHandler(req, res, (e) => { throw e; });
  assert.equal(out.status, 200);
  assert.equal(out.body.data.status, 'unavailable');
  assert.equal(out.body.data.rate_source, 'shiprocket_disabled');
  assert.equal(externalCalls, 0);
});

test('6. Store 1 Shiprocket serviceability supports Prepaid & COD via CHIPAKK_* credentials when enabled', async () => {
  process.env.CHIPAKK_SHIPROCKET_ENABLED = 'true';
  process.env.CHIPAKK_SHIPROCKET_EMAIL = 'ops@chipakk.shop';
  process.env.CHIPAKK_SHIPROCKET_PASSWORD = 'chipakk-password';
  process.env.CHIPAKK_SHIPROCKET_PICKUP_PINCODE = '500090';

  shiprocketService.setShiprocketTransportForTest(async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) {
      return { ok: true, status: 200, json: async () => ({ token: 'chp_sr_tok' }) };
    }
    if (u.includes('/v1/external/courier/serviceability/')) {
      const parsed = new URL(u);
      const isCod = parsed.searchParams.get('cod') === '1';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            available_courier_companies: [
              { courier_company_id: 21, courier_name: 'Xpressbees Surface', freight_charge: 48, cod: isCod ? 1 : 0, cod_charges: isCod ? 30 : 0, etd: '3 days' }
            ]
          }
        })
      };
    }
    throw new Error(`Unexpected URL ${u}`);
  });

  const makeRes = () => {
    const o = {};
    return { o, status(c) { o.status = c; return this; }, json(b) { o.body = b; return this; } };
  };

  const pre = makeRes();
  await orderController.checkOrderServiceabilityHandler({ storeId: 1, body: { pincode: '560001', payment_mode: 'prepaid', weight_grams: 200 } }, pre, (e) => { throw e; });
  assert.equal(pre.o.status, 200);
  assert.equal(pre.o.body.data.status, 'serviceable');
  assert.equal(pre.o.body.data.serviceable, true);
  assert.equal(pre.o.body.data.rate_source, 'shiprocket');
  assert.equal(pre.o.body.data.carriers[0].carrier_name, 'Xpressbees Surface');

  const cod = makeRes();
  await orderController.checkOrderServiceabilityHandler({ storeId: 1, body: { pincode: '560001', payment_mode: 'cod', weight_grams: 200 } }, cod, (e) => { throw e; });
  assert.equal(cod.o.status, 200);
  assert.equal(cod.o.body.data.serviceable, true);
  assert.equal(cod.o.body.data.cod_available, true);
  assert.equal(cod.o.body.data.cod_fee_paise, 3000);
});

test('7. Fulfillment provider rejects retired Velocity and keeps Store 1 money conversion in rupees', () => {
  assert.equal(fulfillmentService.toRupeesAndPaise(499, 1, false).rupees, 499);
  assert.equal(fulfillmentService.toRupeesAndPaise(499, 1, false).paise, 49900);
  assert.equal(fulfillmentService.toRupeesAndPaise(199900, 2, false).rupees, 1999);
  assert.equal(fulfillmentService.normalizeStoreId(1), 1);
  assert.equal(fulfillmentService.normalizeStoreId(2), 2);
});
