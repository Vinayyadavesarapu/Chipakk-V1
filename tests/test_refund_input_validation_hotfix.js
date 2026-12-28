const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { pool } = require('../server/config/database');
const orderController = require('../server/controllers/orderController');
const paymentService = require('../server/services/paymentService');

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return this;
    }
  };
}

function createOrderHarness() {
  const state = {
    orders: {
      101: {
        id: 101,
        store_id: 2,
        order_number: 'MRSH-REF-101',
        payment_method: 'ONLINE',
        payment_status: 'paid',
        fulfillment_status: 'PROCESSING',
        total_price: 407900,
        refund_id: null,
        refund_amount: 0,
        refund_status: null
      },
      102: {
        id: 102,
        store_id: 1,
        order_number: 'CHK-REF-102',
        payment_method: 'ONLINE',
        payment_status: 'paid',
        fulfillment_status: 'PROCESSING',
        total_price: 500,
        refund_id: null,
        refund_amount: 0,
        refund_status: null
      }
    },
    cfOrders: {
      201: {
        id: 201,
        store_id: 2,
        order_number: 'CF-MRSH-201',
        payment_method: 'ONLINE',
        payment_status: 'paid',
        production_status: 'post_processing',
        total_price: 150000,
        refund_id: null,
        refund_amount: 0,
        refund_status: null
      }
    },
    payments: {
      101: 'pay_mrsh_101',
      102: 'pay_chp_102'
    },
    cfPayments: {
      201: 'pay_cf_201'
    }
  };

  pool.execute = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      return [[{ TABLE_NAME: 'custom_forge_orders' }, { TABLE_NAME: 'order_status_history' }, { TABLE_NAME: 'custom_forge_order_status_history' }]];
    }
    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
      return [[{ COLUMN_NAME: 'refund_id' }, { COLUMN_NAME: 'refund_amount' }, { COLUMN_NAME: 'refund_status' }, { COLUMN_NAME: 'refunded_at' }]];
    }
    if (q.includes('FROM custom_forge_orders WHERE')) {
      const [idNum, idStr] = params;
      const hit = Object.values(state.cfOrders).find((o) => o.id === Number(idNum) || o.order_number === String(idStr));
      return [hit ? [{ ...hit }] : []];
    }
    if (q.includes('FROM orders WHERE')) {
      const [idNum, idStr, sId] = params;
      const hit = Object.values(state.orders).find(
        (o) => (o.id === Number(idNum) || o.order_number === String(idStr)) && Number(o.store_id) === Number(sId)
      );
      return [hit ? [{ ...hit }] : []];
    }
    if (q.includes('FROM custom_forge_payments')) {
      const [oid] = params;
      const pid = state.cfPayments[Number(oid)];
      return [pid ? [{ gateway_payment_id: pid, amount: state.cfOrders[Number(oid)].total_price }] : []];
    }
    if (q.includes('FROM payments')) {
      const [oid] = params;
      const pid = state.payments[Number(oid)];
      return [pid ? [{ gateway_payment_id: pid, amount: state.orders[Number(oid)].total_price }] : []];
    }
    if (q.startsWith('UPDATE orders SET payment_status = ?')) {
      const oid = params[params.length - 1];
      const ord = state.orders[Number(oid)];
      ord.payment_status = params[0];
      if (q.includes('fulfillment_status = ?')) {
        ord.fulfillment_status = params[1];
        ord.refund_id = params[2];
        ord.refund_amount = params[3];
        ord.refund_status = params[4];
      } else {
        ord.refund_id = params[1];
        ord.refund_amount = params[2];
        ord.refund_status = params[3];
      }
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE custom_forge_orders SET payment_status = ?')) {
      const oid = params[params.length - 1];
      const ord = state.cfOrders[Number(oid)];
      ord.payment_status = params[0];
      if (q.includes('production_status = ?')) {
        ord.production_status = params[1];
        ord.refund_id = params[2];
        ord.refund_amount = params[3];
        ord.refund_status = params[4];
      } else {
        ord.refund_id = params[1];
        ord.refund_amount = params[2];
        ord.refund_status = params[3];
      }
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  };

  return state;
}

test('HTTP Admin Refund rejects all invalid amounts and idempotency keys with 400 and 0 Razorpay calls', async () => {
  const prevEnv = { ...process.env };
  const prevExec = pool.execute;
  const prevFetch = global.fetch;

  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_mrsh_narrow';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'sec_mrsh_narrow';
  process.env.CHIPAKK_RAZORPAY_KEY_ID = 'rzp_test_chp_narrow';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = 'sec_chp_narrow';

  const state = createOrderHarness();
  const gatewayCalls = [];

  const app = express();
  app.use(express.json());
  app.post('/api/admin/orders/:id/refund', (req, res, next) => {
    req.storeId = Number(req.headers['x-test-store'] || 2);
    req.user = { uid: 'admin_test', email: 'ops@themarshans.shop' };
    return orderController.adminOrderRefundHandler(req, res, next);
  });
  app.post('/api/admin/custom-forge/orders/:id/refund', (req, res, next) => {
    req.storeId = Number(req.headers['x-test-store'] || 2);
    req.body = { ...(req.body || {}), is_custom_forge: true };
    req.user = { uid: 'admin_test', email: 'ops@themarshans.shop' };
    return orderController.adminOrderRefundHandler(req, res, next);
  });
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, error: err.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith(`http://127.0.0.1:${port}`)) return prevFetch(url, opts);
    const m = u.match(/\/v1\/payments\/([^/]+)\/refund$/);
    if (m) {
      const body = JSON.parse(opts.body || '{}');
      gatewayCalls.push({
        paymentId: m[1],
        amount: body.amount,
        notes: body.notes,
        auth: opts.headers?.Authorization || opts.headers?.authorization || ''
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `rfnd_narrow_${gatewayCalls.length}`, amount: body.amount, status: 'processed' })
      };
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  try {
    const invalidJsonPayloads = [
      { amount_paise: 0 },
      { amount_paise: -500 },
      { amount_paise: null },
      { amount_paise: '' },
      { amount_paise: '   ' },
      { amount_paise: 'abc' },
      { amount_paise: 12.5 },
      { amount_paise: '12.5' },
      { amount_paise: true },
      { amount_paise: false },
      { amount_paise: [] },
      { amount_paise: {} },
      { amount_rupees: 0 },
      { amount_rupees: '0.00' },
      { amount_rupees: -10 },
      { amount_rupees: null },
      { amount_rupees: '' },
      { amount_rupees: '   ' },
      { amount_rupees: '10.999' },
      { amount_rupees: 10.125 },
      { amount_rupees: 'abc' },
      { amount_rupees: true },
      { amount_rupees: {} },
      { amount_paise: 1000, amount_rupees: 10 },
      { amount_paise: 1000, idempotency_key: '' },
      { amount_paise: 1000, idempotency_key: '   ' },
      { amount_paise: 1000, idempotency_key: null },
      { amount_paise: 1000, idempotency_key: 123 },
      { amount_paise: 1000, idempotency_key: 'k'.repeat(101) }
    ];

    for (const payload of invalidJsonPayloads) {
      const r = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(payload)}, got ${r.status}`);
    }

    // Blank / conflicting Idempotency-Key headers
    const rBlankHdr = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2', 'Idempotency-Key': '  ' },
      body: JSON.stringify({ amount_paise: 1000 })
    });
    assert.equal(rBlankHdr.status, 400);

    const rConflictHdr = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2', 'Idempotency-Key': 'k-hdr' },
      body: JSON.stringify({ amount_paise: 1000, idempotency_key: 'k-body' })
    });
    assert.equal(rConflictHdr.status, 400);

    // Non-JSON JS edge cases directly through handler and paymentService
    for (const badVal of [NaN, Infinity, -Infinity, 12.5, 0, -1, null, '', 'abc', false, [], {}]) {
      const mr = makeRes();
      await orderController.adminOrderRefundHandler(
        { storeId: 2, params: { id: '101' }, headers: {}, body: { amount_paise: badVal }, user: { email: 'ops@test' } },
        mr,
        (e) => { throw e; }
      );
      assert.equal(mr.out.statusCode, 400);

      await assert.rejects(
        () => paymentService.processOrderRefund({ orderId: 101, storeId: 2, amountPaise: badVal, reason: 'Direct invalid' }),
        (e) => e.statusCode === 400
      );
    }

    // Excessive refund > balance rejected with 400 (no silent clamping)
    const rExcess = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ amount_paise: 500000 })
    });
    assert.equal(rExcess.status, 400);

    assert.equal(gatewayCalls.length, 0, 'Invalid inputs must never invoke Razorpay refund API');
    assert.equal(state.orders[101].payment_status, 'paid');
    assert.equal(state.orders[101].refund_amount, 0);
  } finally {
    server.close();
    global.fetch = prevFetch;
    pool.execute = prevExec;
    process.env = prevEnv;
  }
});

test('HTTP Admin Refund supports first partial refund, repeat-refund rejection with Razorpay Dashboard guidance, subsequent refund webhook, first full refund, Store 1 isolation, and Custom Forge', async () => {
  const crypto = require('crypto');
  const prevEnv = { ...process.env };
  const prevExec = pool.execute;
  const prevFetch = global.fetch;

  process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_mrsh_narrow';
  process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'sec_mrsh_narrow';
  process.env.MARSHANS_RAZORPAY_WEBHOOK_SECRET = 'wh_sec_mrsh_narrow';
  process.env.CHIPAKK_RAZORPAY_KEY_ID = 'rzp_test_chp_narrow';
  process.env.CHIPAKK_RAZORPAY_KEY_SECRET = 'sec_chp_narrow';

  const state = createOrderHarness();
  state.orders[103] = {
    id: 103,
    store_id: 2,
    order_number: 'MRSH-REF-103',
    payment_method: 'ONLINE',
    payment_status: 'paid',
    fulfillment_status: 'PROCESSING',
    total_price: 250000,
    refund_id: null,
    refund_amount: 0,
    refund_status: null
  };
  state.payments[103] = 'pay_mrsh_103';

  // Extend harness to look up payments by gateway_payment_id for refund webhook verification
  const origMockExec = pool.execute;
  pool.execute = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (q.includes('FROM payments') && q.includes('gateway_payment_id =')) {
      const pid = params[0];
      const matchEntry = Object.entries(state.payments).find(([, v]) => v === pid);
      if (matchEntry) {
        const oid = Number(matchEntry[0]);
        return [[{ id: oid, order_id: oid, gateway_payment_id: pid, amount: state.orders[oid].total_price, status: 'captured' }]];
      }
      return [[]];
    }
    if (q.includes('FROM orders WHERE id =')) {
      const oid = Number(params[0]);
      const ord = state.orders[oid];
      return [ord ? [{ ...ord }] : []];
    }
    return origMockExec(sql, params);
  };

  const gatewayCalls = [];

  const app = express();
  app.use(express.json());
  app.post('/api/admin/orders/:id/refund', (req, res, next) => {
    req.storeId = Number(req.headers['x-test-store'] || 2);
    req.user = { uid: 'admin_test', email: 'ops@themarshans.shop' };
    return orderController.adminOrderRefundHandler(req, res, next);
  });
  app.post('/api/admin/custom-forge/orders/:id/refund', (req, res, next) => {
    req.storeId = Number(req.headers['x-test-store'] || 2);
    req.body = { ...(req.body || {}), is_custom_forge: true };
    req.user = { uid: 'admin_test', email: 'ops@themarshans.shop' };
    return orderController.adminOrderRefundHandler(req, res, next);
  });
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, error: err.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith(`http://127.0.0.1:${port}`)) return prevFetch(url, opts);
    const m = u.match(/\/v1\/payments\/([^/]+)\/refund$/);
    if (m) {
      const body = JSON.parse(opts.body || '{}');
      gatewayCalls.push({
        paymentId: m[1],
        amount: body.amount,
        notes: body.notes,
        auth: opts.headers?.Authorization || opts.headers?.authorization || ''
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: `rfnd_narrow_${gatewayCalls.length}`, amount: body.amount, status: 'processed' })
      };
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  try {
    // 1. First partial refund succeeds with exact rupees-to-paise conversion (19.99 -> 1999 paise) + Idempotency-Key forwarded
    const rPartial = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2', 'Idempotency-Key': 'idem-narrow-1999' },
      body: JSON.stringify({ amount_rupees: 19.99, reason: 'Partial goodwill refund' })
    });
    assert.equal(rPartial.status, 200);
    const jPartial = await rPartial.json();
    assert.equal(jPartial.data.refund_amount_paise, 1999);
    assert.equal(jPartial.data.payment_status, 'paid');
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].amount, 1999);
    assert.equal(gatewayCalls[0].notes.idempotency_key, 'idem-narrow-1999');
    assert.equal(state.orders[101].refund_amount, 1999);
    assert.equal(state.orders[101].refund_id, 'rfnd_narrow_1');
    assert.equal(state.orders[101].payment_status, 'paid');

    // 2. Repeat admin refund on order 101 is temporarily rejected (409) with manual Razorpay Dashboard guidance and 0 Razorpay calls
    const rRepeatPartial = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ amount_paise: 5000, reason: 'Second admin refund attempt' })
    });
    assert.equal(rRepeatPartial.status, 409);
    const jRepeatPartial = await rRepeatPartial.json();
    assert.match(String(jRepeatPartial.error?.message || jRepeatPartial.error || ''), /Razorpay Dashboard/i);
    assert.equal(gatewayCalls.length, 1, 'Repeat admin refund must NOT call Razorpay');

    const rRepeatOmitted = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ reason: 'Try full after partial' })
    });
    assert.equal(rRepeatOmitted.status, 409);
    assert.equal(gatewayCalls.length, 1);

    // Also reject when only refund_amount > 0 or refund_status or refunded_at is present
    state.orders[101].refund_id = null;
    state.orders[101].refund_status = null;
    state.orders[101].refund_amount = 1999;
    const rRepeatByAmt = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/101/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ amount_paise: 100 })
    });
    assert.equal(rRepeatByAmt.status, 409);
    assert.equal(gatewayCalls.length, 1);

    // 3. Subsequent Razorpay refund.processed webhook reconciles order 101 to refunded cleanly
    const whBody = JSON.stringify({
      event: 'refund.processed',
      payload: { refund: { entity: { id: 'rfnd_wh_manual_101', payment_id: 'pay_mrsh_101', amount: 407900, status: 'processed' } } }
    });
    const whSig = crypto.createHmac('sha256', 'wh_sec_mrsh_narrow').update(whBody).digest('hex');
    const whRes = await paymentService.handleWebhook(Buffer.from(whBody), whSig);
    assert.equal(whRes.status, 'reconciled_refund');
    assert.equal(whRes.refund_id, 'rfnd_wh_manual_101');
    assert.equal(state.orders[101].payment_status, 'refunded');

    // 4. First full refund on clean order 103 (omitted amount -> full order total 250000 paise), then repeat full refund rejected (400)
    const rFull = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/103/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ reason: 'Customer cancelled full order' })
    });
    assert.equal(rFull.status, 200);
    const jFull = await rFull.json();
    assert.equal(jFull.data.refund_amount_paise, 250000);
    assert.equal(jFull.data.payment_status, 'refunded');
    assert.equal(gatewayCalls.length, 2);
    assert.equal(gatewayCalls[1].amount, 250000);
    assert.equal(state.orders[103].payment_status, 'refunded');
    assert.equal(state.orders[103].fulfillment_status, 'CANCELLED');

    const rRepeatFull = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/103/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({})
    });
    assert.equal(rRepeatFull.status, 400);
    assert.equal(gatewayCalls.length, 2);

    // 5. Store 1 first partial refund uses Store 1 Razorpay credentials & whole-INR total conversion (500 -> 50000 paise)
    const rChp = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/102/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '1' },
      body: JSON.stringify({ amount_rupees: '150.50', reason: 'Chipakk partial' })
    });
    assert.equal(rChp.status, 200);
    assert.equal(gatewayCalls[2].paymentId, 'pay_chp_102');
    assert.equal(gatewayCalls[2].amount, 15050);
    const s1Creds = Buffer.from(gatewayCalls[2].auth.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
    assert.ok(s1Creds.startsWith('rzp_test_chp_narrow:'));

    // Store 1 repeat refund also blocked (409)
    const rChpRepeat = await prevFetch(`http://127.0.0.1:${port}/api/admin/orders/102/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '1' },
      body: JSON.stringify({ amount_paise: 1000 })
    });
    assert.equal(rChpRepeat.status, 409);
    assert.equal(gatewayCalls.length, 3);

    // 6. Store 1 cannot refund Store 2 Custom Forge (HTTP isolates to Store 1 retail -> 404; direct service -> 403)
    const rChpCf = await prevFetch(`http://127.0.0.1:${port}/api/admin/custom-forge/orders/201/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '1' },
      body: JSON.stringify({})
    });
    assert.equal(rChpCf.status, 404);
    await assert.rejects(
      () => paymentService.processOrderRefund({ orderId: 201, isCustomForge: true, storeId: 1 }),
      (e) => e.statusCode === 403
    );

    // 7. Store 2 Custom Forge first partial refund then repeat rejection
    const rCf1 = await prevFetch(`http://127.0.0.1:${port}/api/admin/custom-forge/orders/201/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ amount_paise: 50000, reason: 'CF partial' })
    });
    assert.equal(rCf1.status, 200);
    const jCf1 = await rCf1.json();
    assert.equal(jCf1.data.is_custom_forge, true);
    assert.equal(jCf1.data.payment_status, 'paid');

    const rCfRepeat = await prevFetch(`http://127.0.0.1:${port}/api/admin/custom-forge/orders/201/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-store': '2' },
      body: JSON.stringify({ reason: 'CF repeat' })
    });
    assert.equal(rCfRepeat.status, 409);
  } finally {
    server.close();
    global.fetch = prevFetch;
    pool.execute = prevExec;
    process.env = prevEnv;
  }
});
