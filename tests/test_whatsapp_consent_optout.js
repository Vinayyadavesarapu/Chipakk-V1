/**
 * Automated Test Suite: THE MARSHANS — Phase 2 WhatsApp Explicit Consent, Opt-Out & Internal QA
 * Run with: node tests/test_whatsapp_consent_optout.js
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const crypto = require('crypto');

const { pool } = require('../server/config/database');
const whatsappService = require('../server/services/whatsappNotificationService');
const whatsappConsentService = require('../server/services/whatsappConsentService');
const magicCheckoutService = require('../server/services/magicCheckoutService');
const customForgeService = require('../server/services/customForgeService');
const orderService = require('../server/services/orderService');
const shiprocketService = require('../server/services/shiprocketService');

let passed = 0;
let failed = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`[PASS] ${label}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${label}: ${err.message}`);
    failed++;
    throw err;
  }
}

async function asyncCheck(label, fn) {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
    passed++;
  } catch (err) {
    console.error(`[FAIL] ${label}: ${err.message}`);
    failed++;
    throw err;
  }
}

/**
 * In-memory Store 2 consent & order state backing mock MySQL pool.execute / getConnection
 */
function createStatefulConsentDbMock() {
  const state = {
    orders: new Map(),
    cfOrders: new Map(),
    payments: [],
    cfPayments: [],
    cfHistory: [],
    magicSessions: new Map(),
    consentEvents: [],
    phonePrefs: new Map(),
    notifLogs: [],
    qaTestLogs: [],
    auditLogs: [],
    users: new Map([[77, { id: 77, firebase_uid: 'uid_cust_1', email: 'cust1@example.com', full_name: 'Aarav', phone: '9876543210' }]]),
    nextOrderId: 1001,
    nextCfId: 2001,
    nextEventId: 1,
    nextNotifId: 1,
    nextQaId: 1,
    consentTablesMissing: false,
    consentColumnsMissing: false,
    throwConsentDbError: false
  };

  function normPhone(p) {
    return whatsappConsentService.normalizeWhatsAppPhone(p);
  }

  const execSql = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();

    if (q.includes('INFORMATION_SCHEMA.TABLES')) {
      if (state.throwConsentDbError) throw new Error('Simulated DB connection failure');
      const allTables = [
        'whatsapp_notification_logs',
        'whatsapp_qa_test_logs',
        'custom_forge_products',
        'custom_forge_product_variants',
        'custom_forge_orders',
        'custom_forge_order_items',
        'custom_forge_order_customizations',
        'custom_forge_order_status_history'
      ];
      if (!state.consentTablesMissing) {
        allTables.push('whatsapp_consent_events', 'whatsapp_phone_preferences');
      }
      const matched = allTables.filter((t) => q.includes(t) || q.includes('custom_forge_products')).map((t) => ({ TABLE_NAME: t }));
      return [matched.length > 0 ? matched : allTables.map((t) => ({ TABLE_NAME: t }))];
    }

    if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
      if (state.throwConsentDbError) throw new Error('Simulated DB column probe error');
      const cols = [
        'store_id', 'customer_phone', 'shipping_method',
        'cod_fee', 'actual_shipping_cost', 'actual_cod_cost', 'shipping_subsidy',
        'checkout_session_id', 'coupon_code', 'discount_total',
        'second_customer_name', 'marshans_product_id', 'tax_amount', 'supplier_gstin', 'status',
        'claim_token', 'correlation_id', 'lease_expires_at'
      ];
      if (!state.consentColumnsMissing) {
        cols.push(
          'whatsapp_opt_in', 'whatsapp_feedback_opt_in', 'whatsapp_consent_phone',
          'whatsapp_consent_at', 'whatsapp_consent_source', 'whatsapp_consent_version'
        );
      }
      return [cols.map((c) => ({ COLUMN_NAME: c }))];
    }

    // Users lookup
    if (q.includes('SELECT id, email FROM users WHERE firebase_uid')) {
      const uid = params[0];
      for (const u of state.users.values()) {
        if (u.firebase_uid === uid) return [[{ id: u.id, email: u.email }]];
      }
      return [[]];
    }
    if (q.includes('SELECT id FROM users WHERE firebase_uid')) {
      const uid = params[0];
      for (const u of state.users.values()) {
        if (u.firebase_uid === uid) return [[{ id: u.id }]];
      }
      return [[]];
    }
    if (q.includes('SELECT id, phone FROM users WHERE firebase_uid')) {
      const uid = params[0];
      for (const u of state.users.values()) {
        if (u.firebase_uid === uid) return [[{ id: u.id, phone: u.phone }]];
      }
      return [[]];
    }
    if (q.includes('SELECT email, full_name, phone FROM users WHERE id = ?')) {
      const u = state.users.get(Number(params[0]));
      return [u ? [u] : []];
    }

    // Products / Custom Forge catalog
    if (q.includes('FROM custom_forge_products')) {
      return [[{ id: 1, store_id: 2, slug: 'lady-justice', name: 'Lady Justice', hero_image_url: null, active: 1 }]];
    }
    if (q.includes('FROM custom_forge_product_variants')) {
      return [[{ id: 2, product_id: 1, variant_sku: 'MRSH-CF-LJ-1FT', size_label: '1 foot', height_mm: 305, price: 399900, custom_mode_allowed: 1, active: 1 }]];
    }
    if (q.includes('FROM products ') || q.includes('FROM marshans_products')) {
      return [[{ id: 10, product_id: 10, name: 'Test Sticker', sku: 'TST-1', price: 299, active: 1, store_id: 1 }]];
    }
    if (q.includes('FROM product_variants')) {
      return [[{ id: 100, product_id: 10, sku: 'TST-1-S', price: 299, option_combination: 'Glossy', active: 1 }]];
    }
    if (q.includes('FROM inventory WHERE variant_id')) {
      return [[{ stock: 25, reserved_stock: 0 }]];
    }
    if (q.includes('UPDATE inventory')) {
      return [{ affectedRows: 1 }];
    }

    // Store settings / shipping rules
    if (q.includes('FROM store_settings') || q.includes('FROM tax_profiles') || q.includes('FROM legal_suppliers')) {
      return [[]];
    }
    if (q.includes('FROM shipping_rules')) {
      return [[{ standard_fee: 8000, free_shipping_threshold: 0 }]];
    }

    // Magic checkout session insert/select/update
    if (q.startsWith('INSERT INTO magic_checkout_sessions')) {
      const hasConsent = q.includes('whatsapp_opt_in');
      const row = {
        id: state.magicSessions.size + 1,
        session_token: params[0],
        store_id: 2,
        firebase_uid: params[1],
        customer_id: params[2],
        guest_session_id: params[3],
        order_kind: params[4],
        razorpay_order_id: params[5],
        currency: 'INR',
        items_subtotal_paise: params[6],
        total_weight_grams: params[7],
        package_dimensions_cm: params[8],
        cod_eligible: params[9],
        items_snapshot: params[10],
        custom_forge_payload: params[11],
        status: 'initiated',
        whatsapp_opt_in: hasConsent ? params[12] : null,
        whatsapp_feedback_opt_in: hasConsent ? params[13] : null,
        whatsapp_consent_phone: hasConsent ? params[14] : null,
        whatsapp_consent_at: hasConsent ? params[15] : null,
        whatsapp_consent_source: hasConsent ? params[16] : null,
        whatsapp_consent_version: hasConsent ? params[17] : null
      };
      state.magicSessions.set(row.razorpay_order_id, row);
      return [{ insertId: row.id }];
    }
    if (q.includes('FROM magic_checkout_sessions WHERE (razorpay_order_id = ? OR session_token = ?)')) {
      for (const s of state.magicSessions.values()) {
        if (s.razorpay_order_id === params[0] || s.session_token === params[1]) return [[s]];
      }
      return [[]];
    }
    if (q.includes('FROM magic_checkout_sessions WHERE razorpay_order_id = ?')) {
      const s = state.magicSessions.get(params[0]);
      return [s ? [s] : []];
    }
    if (q.startsWith('UPDATE magic_checkout_sessions SET')) {
      const id = params[params.length - 1];
      for (const s of state.magicSessions.values()) {
        if (s.id === id) {
          s.status = 'completed';
          s.finalized_order_id = params[7];
          s.finalized_order_number = params[8];
          s.finalized_is_custom_forge = params[9];
          s.payment_mode = params[0];
        }
      }
      return [{ affectedRows: 1 }];
    }

    // Order inserts (retail & custom forge)
    if (q.startsWith('INSERT INTO custom_forge_orders')) {
      const colMatch = q.match(/INSERT INTO custom_forge_orders\s*\(([^)]+)\)/i);
      const valMatch = q.match(/VALUES\s*\(([\s\S]+?)\)\s*$/i);
      const colList = colMatch[1].split(',').map((s) => s.trim().replace(/`/g, ''));
      const valTokens = [];
      if (valMatch) {
        let buf = '';
        let depth = 0;
        let inStr = false;
        for (const ch of valMatch[1]) {
          if (ch === "'") inStr = !inStr;
          if (!inStr) {
            if (ch === '(') depth++;
            else if (ch === ')') depth = Math.max(0, depth - 1);
          }
          if (ch === ',' && depth === 0 && !inStr) {
            valTokens.push(buf.trim());
            buf = '';
          } else {
            buf += ch;
          }
        }
        if (buf.trim()) valTokens.push(buf.trim());
      }
      const row = { id: state.nextCfId++, store_id: 2, production_status: 'order_placed', payment_status: 'pending', created_at: new Date() };
      let pIdx = 0;
      for (let i = 0; i < colList.length; i++) {
        const col = colList[i];
        const tok = valTokens[i] || '?';
        if (tok === '?') {
          row[col] = params[pIdx++];
        } else if (/^NOW\(\)$/i.test(tok)) {
          row[col] = new Date();
        } else if (/^NULL$/i.test(tok)) {
          row[col] = null;
        } else if (/^'(.*)'$/.test(tok)) {
          row[col] = tok.slice(1, -1);
        } else if (/^-?\d+$/.test(tok)) {
          row[col] = Number(tok);
        }
      }
      row.store_id = 2;
      row.created_at = row.created_at || new Date();
      if (!colList.includes('whatsapp_opt_in')) {
        row.whatsapp_opt_in = null;
        row.whatsapp_feedback_opt_in = null;
        row.whatsapp_consent_phone = null;
        row.whatsapp_consent_at = null;
        row.whatsapp_consent_source = null;
        row.whatsapp_consent_version = null;
      }
      state.cfOrders.set(row.id, row);
      return [{ insertId: row.id }];
    }

    if (q.startsWith('INSERT INTO orders')) {
      const colMatch = q.match(/INSERT INTO orders \(([^)]+)\)/);
      const colList = colMatch[1].split(',').map((s) => s.trim());
      const row = {
        id: state.nextOrderId++,
        order_number: params[0],
        customer_id: params[1],
        customer_email: params[2],
        customer_name: params[3],
        store_id: colList.includes('store_id') && q.includes('VALUES (?, ?, ?, ?, 2,') ? 2 : (colList.includes('store_id') ? params[4] : 1),
        customer_phone: colList.includes('store_id') && q.includes('VALUES (?, ?, ?, ?, 2,') ? params[4] : params[5],
        payment_status: 'pending',
        fulfillment_status: 'processing',
        created_at: new Date(),
        whatsapp_opt_in: null,
        whatsapp_feedback_opt_in: null,
        whatsapp_consent_phone: null,
        whatsapp_consent_at: null,
        whatsapp_consent_source: null,
        whatsapp_consent_version: null
      };
      if (q.includes("'pending', 'processing'") || q.includes("'paid', 'processing'")) {
        row.payment_status = q.includes("'paid'") ? 'paid' : 'pending';
      }
      if (colList.includes('whatsapp_opt_in')) {
        const tail = params.length - 6;
        row.whatsapp_opt_in = params[tail];
        row.whatsapp_feedback_opt_in = params[tail + 1];
        row.whatsapp_consent_phone = params[tail + 2];
        row.whatsapp_consent_at = params[tail + 3];
        row.whatsapp_consent_source = params[tail + 4];
        row.whatsapp_consent_version = params[tail + 5];
      }
      state.orders.set(row.id, row);
      return [{ insertId: row.id }];
    }

    // Authoritative dispatch lookups & payment persistence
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
    if (q.startsWith('INSERT INTO custom_forge_payments')) {
      state.cfPayments.push({
        order_id: Number(params[0]),
        gateway_order_id: params[1],
        gateway_payment_id: params[2] || 'pay_cf',
        status: 'captured',
        amount: Number(params[4]) || 399900
      });
      return [{ insertId: state.cfPayments.length }];
    }
    if (q.startsWith('INSERT INTO payments')) {
      state.payments.push({ order_id: Number(params[0]), status: 'captured', gateway_payment_id: 'pay_ret', amount: 100000 });
      return [{ insertId: state.payments.length }];
    }
    if (q.includes('FROM payments WHERE order_id = ?')) {
      return [state.payments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.includes('FROM custom_forge_payments WHERE order_id = ?')) {
      return [state.cfPayments.filter((p) => Number(p.order_id) === Number(params[0]))];
    }
    if (q.startsWith('INSERT INTO custom_forge_order_status_history')) {
      state.cfHistory.push({ id: state.cfHistory.length + 1, order_id: Number(params[0]), new_status: params[1], note: params[2], changed_by: params[3] });
      return [{ insertId: state.cfHistory.length }];
    }
    if (q.includes('FROM custom_forge_order_status_history')) {
      return [state.cfHistory.filter((h) => Number(h.order_id) === Number(params[0]))];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM orders WHERE id = ?')) {
      const row = state.orders.get(Number(params[0]));
      return [row ? [{ created_at: row.created_at, created_at_epoch_sec: Math.floor(new Date(row.created_at).getTime() / 1000) }] : []];
    }
    if (q.startsWith('SELECT created_at') && q.includes('FROM custom_forge_orders WHERE id = ?')) {
      const row = state.cfOrders.get(Number(params[0]));
      return [row ? [{ created_at: row.created_at, created_at_epoch_sec: Math.floor(new Date(row.created_at).getTime() / 1000) }] : []];
    }

    // Authoritative consent lookup from DB
    if (q.includes('SELECT id, store_id, customer_id, whatsapp_opt_in')) {
      if (state.throwConsentDbError) throw new Error('Simulated DB error reading order consent');
      const id = Number(params[0]);
      const isCf = q.includes('FROM custom_forge_orders');
      const row = isCf ? state.cfOrders.get(id) : state.orders.get(id);
      return [row && Number(row.store_id) === 2 ? [row] : []];
    }

    // Order getters
    if (q.includes('FROM orders o') && (q.includes('WHERE o.id = ?') || q.includes('WHERE o.order_number = ?'))) {
      const key = params[0];
      for (const o of state.orders.values()) {
        if (o.id === Number(key) || o.order_number === key) {
          if (params.length > 1 && Number(o.store_id) !== Number(params[1])) return [[]];
          return [[o]];
        }
      }
      return [[]];
    }
    if (q.includes('FROM orders WHERE UPPER(order_number) = ? AND store_id = 2')) {
      for (const o of state.orders.values()) {
        if (String(o.order_number).toUpperCase() === params[0] && Number(o.store_id) === 2) return [[o]];
      }
      return [[]];
    }
    if (q.includes('FROM custom_forge_orders WHERE UPPER(order_number) = ? AND store_id = 2')) {
      for (const o of state.cfOrders.values()) {
        if (String(o.order_number).toUpperCase() === params[0] && Number(o.store_id) === 2) return [[o]];
      }
      return [[]];
    }
    if (q.includes('FROM custom_forge_orders o WHERE o.id = ?')) {
      const o = state.cfOrders.get(Number(params[0]));
      return [o ? [o] : []];
    }
    if (q.includes('FROM custom_forge_order_items')) {
      return [[{ id: 1, order_id: params[0], product_name_snapshot: 'Lady Justice', size_label_snapshot: '1 foot', unit_price: 399900, quantity: 1, total_price: 399900 }]];
    }
    if (q.includes('FROM order_items oi')) {
      return [[{ id: 1, order_id: params[0], product_name: 'Test Item', sku: 'TST', unit_price: 29900, quantity: 1, total_price: 29900 }]];
    }

    // Withdrawal ledger check for prior orders
    if (q.includes('FROM whatsapp_consent_events') && q.includes("consent_status = 'withdrawn'")) {
      const phone = params[0];
      const consentTs = new Date(params[1]).getTime();
      const hit = state.consentEvents.find((e) =>
        e.store_id === 2 &&
        e.phone_normalized === phone &&
        e.consent_status === 'withdrawn' &&
        new Date(e.created_at).getTime() >= consentTs
      );
      return [hit ? [{ id: hit.id, created_at: hit.created_at }] : []];
    }

    // Inbound message dedup check
    if (q.includes('SELECT id FROM whatsapp_consent_events WHERE inbound_message_id = ?')) {
      const wamid = params[0];
      const match = state.consentEvents.find((e) => e.inbound_message_id === wamid);
      return [match ? [{ id: match.id }] : []];
    }

    // Insert consent event
    if (q.startsWith('INSERT INTO whatsapp_consent_events')) {
      let ev;
      if (q.includes('inbound_message_id')) {
        if (params[5] && state.consentEvents.some((e) => e.inbound_message_id === params[5])) {
          const dup = new Error('Duplicate entry');
          dup.code = 'ER_DUP_ENTRY';
          throw dup;
        }
        ev = {
          id: state.nextEventId++,
          store_id: 2,
          phone_normalized: params[0],
          customer_id: params[1],
          order_id: params[2],
          is_custom_forge: params[3],
          scope: 'all',
          consent_status: 'withdrawn',
          consent_source: params[4],
          inbound_message_id: params[5],
          retention_expires_at: params[6],
          created_at: params[7]
        };
      } else if (q.includes("'order_updates', 'granted'")) {
        ev = {
          id: state.nextEventId++,
          store_id: 2,
          phone_normalized: params[0],
          customer_id: params[1],
          scope: 'order_updates',
          consent_status: 'granted',
          consent_source: params[2],
          wording_version: params[3],
          wording_sha256: params[4],
          retention_expires_at: params[5],
          created_at: params[6]
        };
      } else {
        const isFb = q.includes("'feedback'");
        ev = {
          id: state.nextEventId++,
          store_id: 2,
          phone_normalized: params[0],
          customer_id: params[1],
          order_id: params[2],
          is_custom_forge: params[3],
          magic_session_token: params[4],
          scope: isFb ? 'feedback' : 'order_updates',
          consent_status: params[5],
          consent_source: params[6],
          wording_version: params[7],
          wording_sha256: params[8],
          retention_expires_at: params[9],
          created_at: params[10]
        };
      }
      state.consentEvents.push(ev);
      return [{ insertId: ev.id }];
    }

    // Phone preference select / upsert
    if (q.includes('FROM whatsapp_phone_preferences WHERE store_id = 2 AND phone_normalized = ?')) {
      if (state.throwConsentDbError) throw new Error('Simulated DB error reading preferences');
      const p = state.phonePrefs.get(params[0]);
      return [p ? [p] : []];
    }
    if (q.startsWith('INSERT INTO whatsapp_phone_preferences')) {
      const phone = params[0];
      const existing = state.phonePrefs.get(phone);
      const isOptOut = q.includes('VALUES (2, ?, 1,');
      if (isOptOut) {
        const effTs = params[1];
        const source = params[2];
        const lastTs = params[3];
        const evId = params[4];
        if (existing && existing.last_event_timestamp && new Date(lastTs).getTime() < new Date(existing.last_event_timestamp).getTime()) {
          return [{ affectedRows: 0 }];
        }
        state.phonePrefs.set(phone, {
          store_id: 2,
          phone_normalized: phone,
          opted_out: 1,
          opted_out_at: effTs,
          opt_out_source: source,
          last_event_timestamp: lastTs,
          last_consent_event_id: evId
        });
      } else {
        const source = params[1];
        const ts = params[2];
        const evId = params[3];
        if (existing && existing.last_event_timestamp && new Date(ts).getTime() < new Date(existing.last_event_timestamp).getTime()) {
          return [{ affectedRows: 0 }];
        }
        state.phonePrefs.set(phone, {
          store_id: 2,
          phone_normalized: phone,
          opted_out: 0,
          opted_out_at: null,
          opt_out_source: source,
          last_event_timestamp: ts,
          last_consent_event_id: evId
        });
      }
      return [{ affectedRows: 1 }];
    }

    // Delete expired retention rows
    if (q.startsWith('DELETE FROM whatsapp_consent_events WHERE retention_expires_at')) {
      const before = state.consentEvents.length;
      const now = Date.now();
      state.consentEvents = state.consentEvents.filter((e) => !e.retention_expires_at || new Date(e.retention_expires_at).getTime() >= now);
      return [{ affectedRows: before - state.consentEvents.length }];
    }

    // Notification logs
    if (q.includes('SELECT id, status, meta_message_id') && q.includes('FROM whatsapp_notification_logs')) {
      const [sId, ev, oId, cf] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      return [row ? [row] : []];
    }
    if (q.startsWith('INSERT IGNORE INTO whatsapp_notification_logs')) {
      const [sId, oId, oNum, cf, ev, rec, cName, tpl, lang, tplStat, payload, claimTok, corrId, leaseSec] = params;
      const existing = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf);
      if (existing) {
        return [{ affectedRows: 0, insertId: 0 }];
      }
      const row = {
        id: state.nextNotifId++,
        store_id: sId, order_id: oId, order_number: oNum, is_custom_forge: cf, event_type: ev,
        recipient_phone: rec, customer_name: cName, template_name: tpl, template_language: lang,
        template_status: tplStat, payload, meta_message_id: null, status: 'sending', error_message: null,
        claim_token: claimTok || null, correlation_id: corrId || null,
        lease_expires_at: leaseSec ? new Date(Date.now() + Number(leaseSec) * 1000) : null,
        scheduled_at: null, sent_at: null, created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ affectedRows: 1, insertId: row.id }];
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
        store_id: sId, order_id: oId, order_number: oNum, is_custom_forge: cf, event_type: ev,
        recipient_phone: rec, customer_name: cName, template_name: tpl, template_language: lang,
        template_status: tplStat, payload, meta_message_id: wamid, status, error_message: errMsg,
        claim_token: null, correlation_id: null, lease_expires_at: null,
        scheduled_at: schedAt, sent_at: sentAt, created_at: new Date()
      };
      state.notifLogs.push(row);
      return [{ insertId: row.id }];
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
      if (!row || !['scheduled', 'gated', 'skipped', 'failed_definite', 'rejected'].includes(row.status) || row.meta_message_id) {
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
      return [{ affectedRows: 1 }];
    }
    if (q.includes("SET status = 'acceptance_uncertain'") && q.includes('WHERE id = ? AND status = \'sending\'')) {
      const id = params[0];
      const row = state.notifLogs.find((r) => r.id === id && r.status === 'sending');
      if (row) {
        row.status = 'acceptance_uncertain';
        row.lease_expires_at = null;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
    if (q.includes('FROM whatsapp_notification_logs') && q.includes('AND claim_token = ?')) {
      return [[]];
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
    if (q.startsWith('UPDATE whatsapp_notification_logs SET claim_token = CASE WHEN')) {
      const [newStat, errMsg, , sId, ev, oId, cf, claimTok] = params;
      const row = state.notifLogs.find((r) => r.store_id === sId && r.event_type === ev && r.order_id === oId && r.is_custom_forge === cf && r.claim_token === claimTok);
      if (!row) return [{ affectedRows: 0 }];
      if (row.status === 'sending') {
        row.status = newStat;
        row.error_message = errMsg;
        if (newStat === 'skipped') row.claim_token = null;
      }
      row.lease_expires_at = null;
      return [{ affectedRows: 1 }];
    }
    if (q.includes("UPDATE whatsapp_notification_logs SET status = 'skipped', error_message = 'CUSTOMER_OPTED_OUT'")) {
      const phone = params[0];
      const effTs = new Date(params[1]).getTime();
      let count = 0;
      for (const r of state.notifLogs) {
        if (r.store_id === 2 && r.event_type === 'customer_feedback' && r.status === 'scheduled' && r.recipient_phone === phone && new Date(r.created_at).getTime() <= effTs) {
          const ordRow = r.is_custom_forge ? state.cfOrders.get(r.order_id) : state.orders.get(r.order_id);
          if (ordRow && ordRow.whatsapp_consent_at && new Date(ordRow.whatsapp_consent_at).getTime() > effTs) {
            continue;
          }
          r.status = 'skipped';
          r.error_message = 'CUSTOMER_OPTED_OUT';
          count++;
        }
      }
      return [{ affectedRows: count }];
    }
    if (q.includes("WHERE store_id = 2 AND event_type = ? AND status = 'scheduled' AND scheduled_at <= NOW()")) {
      const now = Date.now();
      return [state.notifLogs.filter((r) => r.store_id === 2 && r.event_type === 'customer_feedback' && r.status === 'scheduled' && new Date(r.scheduled_at).getTime() <= now)];
    }
    if (q.includes('SELECT id, store_id, status, error_message, sent_at') && q.includes('FROM whatsapp_notification_logs WHERE meta_message_id = ? AND store_id = 2')) {
      const m = state.notifLogs.find((r) => r.meta_message_id === params[0] && r.store_id === 2);
      return [m ? [m] : []];
    }
    if (q.includes('SELECT id, store_id, status, error_message, sent_at') && q.includes('FROM whatsapp_notification_logs WHERE correlation_id = ? AND store_id = 2')) {
      const m = state.notifLogs.find((r) => r.correlation_id === params[0] && r.store_id === 2);
      return [m ? [m] : []];
    }
    if (q.startsWith('UPDATE whatsapp_notification_logs SET status = ?,')) {
      const id = params[params.length - 2];
      const expectedStatus = params[params.length - 1];
      const m = state.notifLogs.find((r) => r.id === id && r.status === expectedStatus);
      if (m) {
        m.status = params[0];
        m.error_message = params[1];
        if (q.includes('sent_at = COALESCE')) {
          m.sent_at = m.sent_at || params[2];
          if (params.length >= 6) m.meta_message_id = m.meta_message_id || params[3];
        } else if (params.length >= 5) {
          m.meta_message_id = m.meta_message_id || params[2];
        }
        m.lease_expires_at = null;
      }
      return [{ affectedRows: m ? 1 : 0 }];
    }

    // QA logs
    if (q.startsWith('INSERT IGNORE INTO whatsapp_qa_test_logs')) {
      const [actorUid, actorEmail, testRef, evType, recPhone, tplName, tplLang, gVer, payloadJson, claimTok, corrId, leaseSec] = params;
      if (state.qaTestLogs.some((r) => r.test_reference === testRef)) {
        return [{ affectedRows: 0, insertId: 0 }];
      }
      const row = {
        id: state.nextQaId++,
        store_id: 2,
        actor_uid: actorUid,
        actor_email: actorEmail,
        test_reference: testRef,
        event_type: evType,
        recipient_phone: recPhone,
        template_name: tplName,
        template_language: tplLang,
        graph_api_version: gVer,
        payload: payloadJson,
        meta_message_id: null,
        status: 'sending',
        claim_token: claimTok || null,
        correlation_id: corrId || null,
        lease_expires_at: leaseSec ? new Date(Date.now() + Number(leaseSec) * 1000) : null,
        error_message: null,
        sent_at: null,
        created_at: new Date()
      };
      state.qaTestLogs.push(row);
      return [{ affectedRows: 1, insertId: row.id }];
    }
    if (q.startsWith('UPDATE whatsapp_qa_test_logs SET status = CASE WHEN status IN')) {
      const [wamid, testRef, claimTok] = params;
      const m = state.qaTestLogs.find((r) => r.test_reference === testRef && r.claim_token === claimTok);
      if (m) {
        if (['sending', 'acceptance_uncertain'].includes(m.status)) {
          m.status = 'queued';
          m.error_message = null;
        }
        m.meta_message_id = m.meta_message_id || wamid;
        m.lease_expires_at = null;
      }
      return [{ affectedRows: m ? 1 : 0 }];
    }
    if (q.startsWith('UPDATE whatsapp_qa_test_logs SET status = CASE WHEN status = \'sending\'')) {
      const [newStat, errMsg, testRef, claimTok] = params;
      const m = state.qaTestLogs.find((r) => r.test_reference === testRef && r.claim_token === claimTok);
      if (m && m.status === 'sending') {
        m.status = newStat;
        m.error_message = errMsg;
      }
      if (m) m.lease_expires_at = null;
      return [{ affectedRows: m ? 1 : 0 }];
    }
    if (q.includes('FROM whatsapp_qa_test_logs WHERE meta_message_id = ? AND store_id = 2')) {
      const m = state.qaTestLogs.find((r) => r.meta_message_id === params[0] && r.store_id === 2);
      return [m ? [m] : []];
    }
    if (q.includes('FROM whatsapp_qa_test_logs WHERE correlation_id = ? AND store_id = 2')) {
      const m = state.qaTestLogs.find((r) => r.correlation_id === params[0] && r.store_id === 2);
      return [m ? [m] : []];
    }
    if (q.startsWith('UPDATE whatsapp_qa_test_logs SET status = ?,')) {
      const id = params[params.length - 2];
      const expectedStatus = params[params.length - 1];
      const m = state.qaTestLogs.find((r) => r.id === id && r.status === expectedStatus);
      if (m) {
        m.status = params[0];
        m.error_message = params[1];
        if (q.includes('sent_at = COALESCE')) {
          m.sent_at = m.sent_at || params[2];
          if (params.length >= 6) m.meta_message_id = m.meta_message_id || params[3];
        } else if (params.length >= 5) {
          m.meta_message_id = m.meta_message_id || params[2];
        }
        m.lease_expires_at = null;
      }
      return [{ affectedRows: m ? 1 : 0 }];
    }
    if (q.includes('FROM whatsapp_qa_test_logs')) {
      return [state.qaTestLogs];
    }

    if (q.startsWith('INSERT INTO audit_logs')) {
      state.auditLogs.push({ actor_id: params[0], action: params[2], entity_type: params[3] });
      return [{ insertId: state.auditLogs.length }];
    }

    return [{ affectedRows: 1 }];
  };

  return { state, execSql, normPhone };
}

async function runTests() {
  console.log('\n===============================================================');
  console.log('🔒 THE MARSHANS — PHASE 2 WHATSAPP CONSENT & QA TEST SUITE');
  console.log('===============================================================\n');

  const origEnv = { ...process.env };
  const origExecute = pool.execute.bind(pool);
  const origGetConn = pool.getConnection.bind(pool);
  const origFetch = global.fetch;

  const db = createStatefulConsentDbMock();
  pool.execute = db.execSql;
  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    execute: db.execSql,
    commit: async () => {},
    rollback: async () => {},
    release: () => {}
  });

  // Mock external Shiprocket & Razorpay API fetches cleanly
  let mockRzpOrderDetails = {};
  let rzpOrderCounter = 1;
  const razorpayService = require('../server/services/razorpayService');
  const origCreateRzp = razorpayService.createRazorpayOrder;
  const origFetchRzp = razorpayService.fetchRazorpayOrder;
  const origVerifySig = razorpayService.verifyPaymentSignature;

  razorpayService.createRazorpayOrder = async ({ storeId, amountPaise }) => ({
    gateway_order_id: `order_rzp_mock_${rzpOrderCounter++}`,
    amount: amountPaise,
    storeId
  });
  razorpayService.fetchRazorpayOrder = async (orderId) => mockRzpOrderDetails[orderId];
  razorpayService.verifyPaymentSignature = () => true;

  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/external/auth/login')) return { ok: true, status: 200, json: async () => ({ token: 'sr_tok' }) };
    if (u.includes('serviceability')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 200,
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Blue Dart', rate: 80, cod_charges: 40, cod: 1, etd: '28 Dec 2026' }] }
        })
      };
    }
    if (u.includes('/v1/external/orders/create/adhoc')) {
      return { ok: true, status: 200, json: async () => ({ order_id: 9911, shipment_id: 8811 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  try {
    process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_CONFIRMATION_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_SHIPPING_UPDATE_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_OUT_FOR_DELIVERY_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ORDER_DELIVERED_ENABLED = 'true';
    process.env.MARSHANS_WHATSAPP_ACTIVATION_CUTOFF_AT = '2020-01-01T00:00:00Z';
    process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
    process.env.MARSHANS_WHATSAPP_PHONE_NUMBER_ID = '1406196542585589';
    process.env.MARSHANS_WHATSAPP_WABA_ID = '2546993972470762';
    process.env.MARSHANS_WHATSAPP_ACCESS_TOKEN = 'mock_wa_token';
    process.env.MARSHANS_WHATSAPP_APP_SECRET = 'mock_app_secret';
    process.env.MARSHANS_WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'mock_verify_tok';
    process.env.MARSHANS_COD_ENABLED = 'true';
    process.env.MARSHANS_COD_CUSTOM_FORGE_ALLOWED = 'true';
    process.env.MARSHANS_SHIPROCKET_EMAIL = 'api@themarshans.shop';
    process.env.MARSHANS_SHIPROCKET_PASSWORD = 'mock-password';
    process.env.MARSHANS_SHIPROCKET_PICKUP_PINCODE = '500090';
    process.env.MARSHANS_RAZORPAY_KEY_ID = 'rzp_test_store2';
    process.env.MARSHANS_RAZORPAY_KEY_SECRET = 'rzp_secret_store2';

    shiprocketService.clearCaches();
    magicCheckoutService.clearSchemaCache();
    whatsappConsentService.clearConsentSchemaCache();

    // -------------------------------------------------------------------------
    // SUITE 1: MIGRATION 025 STRUCTURAL & IDEMPOTENCY AUDIT
    // -------------------------------------------------------------------------
    check('1.1 Migration 025 SQL has idempotent guards, NULL historical defaults, minimized ledger & dedicated QA table', () => {
      const sql = fs.readFileSync(path.join(__dirname, '../database/migration_025_marshans_whatsapp_consent.sql'), 'utf8');
      assert.ok(sql.includes('INFORMATION_SCHEMA.COLUMNS'));
      assert.ok(sql.includes('PREPARE stmt FROM'));
      assert.ok(sql.includes('ADD COLUMN `whatsapp_opt_in` TINYINT(1) DEFAULT NULL'));
      assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS `whatsapp_consent_events`'));
      assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS `whatsapp_phone_preferences`'));
      assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS `whatsapp_qa_test_logs`'));
      assert.ok(sql.includes('UNIQUE KEY `uq_wce_inbound_msg` (`inbound_message_id`)'));
      assert.ok(sql.includes('retention_expires_at'));
      assert.ok(!sql.includes('ip_address'));
      assert.ok(!sql.includes('user_agent'));
      assert.ok(sql.includes('DROP TABLE IF EXISTS `whatsapp_qa_test_logs`'));
      assert.ok(sql.includes('DROP COLUMN `whatsapp_opt_in`'));
    });

    // -------------------------------------------------------------------------
    // SUITE 2: WORDING / SOURCE / TIMESTAMP VALIDATION & STORE 1 UNTOUCHED
    // -------------------------------------------------------------------------
    check('2.1 Server generates timestamp, rejects unapproved wording versions, and only allows explicit boolean true', () => {
      const fakePastDate = '2020-01-01T00:00:00Z';
      const parsedBad = whatsappConsentService.parseCheckoutConsent({
        payload: {
          whatsapp_consent: {
            order_updates: true,
            feedback: true,
            wording_version: 'evil_unapproved_version_v9',
            timestamp: fakePastDate
          }
        },
        expectedSource: 'forged_source',
        buyerPhone: '9876543210'
      });
      assert.strictEqual(parsedBad.order_updates_granted, false);
      assert.strictEqual(parsedBad.feedback_granted, false);
      assert.strictEqual(parsedBad.consent_source, 'store2_direct_prepaid');
      assert.notStrictEqual(parsedBad.consent_at.toISOString(), fakePastDate);

      const parsedStringTrue = whatsappConsentService.parseCheckoutConsent({
        payload: { whatsapp_consent: { order_updates: 'true', wording_version: 'mrsh_wa_tx_v1_2026_12' } },
        expectedSource: 'store2_direct_prepaid',
        buyerPhone: '9876543210'
      });
      assert.strictEqual(parsedStringTrue.order_updates_granted, false);

      const parsedValid = whatsappConsentService.parseCheckoutConsent({
        payload: {
          whatsapp_consent: {
            order_updates: true,
            feedback: false,
            wording_version: 'mrsh_wa_tx_v1_2026_12',
            feedback_wording_version: 'mrsh_wa_fb_v1_2026_12'
          }
        },
        expectedSource: 'store2_direct_cod',
        buyerPhone: '+91 98765-43210'
      });
      assert.strictEqual(parsedValid.order_updates_granted, true);
      assert.strictEqual(parsedValid.feedback_granted, false);
      assert.strictEqual(parsedValid.bound_phone, '919876543210');
      assert.strictEqual(parsedValid.consent_source, 'store2_direct_cod');
      assert.strictEqual(parsedValid.wording_version, 'mrsh_wa_tx_v1_2026_12');
    });

    await asyncCheck('2.2 CHIPAKK (Store 1) retail order succeeds with zero Store 2 consent ledger writes', async () => {
      const beforeEvents = db.state.consentEvents.length;
      const chipakkOrder = await orderService.createCustomerOrder({
        store_id: 1,
        items: [{ product_id: 10, variant_id: 100, quantity: 1 }],
        payment_method: 'ONLINE',
        shipping_address: { name: 'Chipakk Buyer', phone: '9876543210', address: '123 Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' });
      assert.ok(chipakkOrder.id);
      assert.strictEqual(db.state.consentEvents.length, beforeEvents);
    });

    // -------------------------------------------------------------------------
    // SUITE 3: FAIL-CLOSED ENFORCEMENT (HISTORICAL, UNCONSENTED, DB ERRORS)
    // -------------------------------------------------------------------------
    const sentMessages = [];
    whatsappService.setMetaApiTransportForTest(async (payload) => {
      sentMessages.push(payload);
      return { statusCode: 200, body: { messages: [{ id: `wamid.qa_${sentMessages.length}` }] } };
    });

    await asyncCheck('3.1 Historical orders without consent (NULL) & missing consent tables/DB errors ALWAYS block WhatsApp', async () => {
      // Historical retail order inserted directly with NULL consent fields
      db.state.orders.set(9001, {
        id: 9001,
        store_id: 2,
        order_number: 'MRSH-HIST-9001',
        customer_name: 'Legacy User',
        customer_phone: '9876543210',
        payment_method: 'ONLINE',
        payment_status: 'paid',
        fulfillment_status: 'PROCESSING',
        created_at: new Date(),
        whatsapp_opt_in: null,
        whatsapp_feedback_opt_in: null,
        whatsapp_consent_phone: null,
        whatsapp_consent_at: null
      });
      db.state.payments.push({ order_id: 9001, status: 'captured', gateway_payment_id: 'pay_9001', amount: 100000 });
      const histRes = await whatsappService.notifyOrderConfirmation({
        order: db.state.orders.get(9001),
        orderId: 9001,
        storeId: 2
      });
      assert.strictEqual(histRes.status, 'skipped');
      assert.strictEqual(histRes.reason, 'CONSENT_NOT_GRANTED');
      assert.strictEqual(sentMessages.length, 0);

      // DB failure fails closed without throwing
      db.state.throwConsentDbError = true;
      const errRes = await whatsappService.notifyOrderConfirmation({
        order: { id: 9001, store_id: 2, order_number: 'MRSH-HIST-9001', payment_status: 'paid', fulfillment_status: 'PROCESSING', customer_phone: '9876543210', whatsapp_opt_in: 1, whatsapp_consent_at: new Date(), whatsapp_consent_phone: '919876543210' },
        orderId: 9001,
        storeId: 2
      });
      db.state.throwConsentDbError = false;
      assert.strictEqual(errRes.status, 'skipped');
      assert.strictEqual(errRes.reason, 'CONSENT_VERIFICATION_UNAVAILABLE');
      assert.strictEqual(sentMessages.length, 0);
    });

    // -------------------------------------------------------------------------
    // SUITE 4: ALL 4 STORE 2 CHECKOUT FLOWS (PREPAID, COD, MAGIC, CUSTOM FORGE)
    // -------------------------------------------------------------------------
    await asyncCheck('4.1 Direct COD unchecked allows purchase cleanly and blocks WhatsApp; Direct COD checked allows updates only', async () => {
      // Unchecked
      const codUnchecked = await magicCheckoutService.createStore2DirectOrder({
        firebaseUser: { uid: 'uid_cust_1', email: 'cust1@example.com' },
        payload: {
          customer_name: 'Aarav',
          customer_phone: '9876543210',
          payment_method: 'COD',
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
          shipping_address: { name: 'Aarav', phone: '9876543210', address_line1: '101 Jubilee Hills', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }
        }
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(codUnchecked.order_id);
      assert.strictEqual(sentMessages.length, 0);

      // Checked order_updates ONLY (feedback left unchecked)
      const codChecked = await magicCheckoutService.createStore2DirectOrder({
        firebaseUser: { uid: 'uid_cust_1', email: 'cust1@example.com' },
        payload: {
          customer_name: 'Aarav',
          customer_phone: '9876543210',
          payment_method: 'COD',
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
          shipping_address: { name: 'Aarav', phone: '9876543210', address_line1: '101 Jubilee Hills', city: 'Hyderabad', state: 'Telangana', pincode: '500001' },
          whatsapp_consent: { order_updates: true, feedback: false, wording_version: 'mrsh_wa_tx_v1_2026_12' }
        }
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(sentMessages.length, 1);

      // Delivery updates must send, while feedback must NOT schedule or send
      const cfRow = db.state.cfOrders.get(codChecked.id);
      assert.strictEqual(cfRow.whatsapp_opt_in, 1);
      assert.strictEqual(cfRow.whatsapp_feedback_opt_in, 0);
      assert.strictEqual(cfRow.whatsapp_consent_source, 'store2_direct_cod');
      cfRow.production_status = 'delivered';
      cfRow.delivered_at = new Date();
      const delivRes = await whatsappService.notifyOrderDelivered({ order: cfRow, orderId: cfRow.id, storeId: 2, isCustomForge: true, deliveryDate: cfRow.delivered_at });
      assert.strictEqual(delivRes.status, 'queued');
      assert.strictEqual(db.state.notifLogs.filter((l) => l.order_id === cfRow.id && l.event_type === 'customer_feedback').length, 0);
    });

    await asyncCheck('4.2 Custom Forge Prepaid (createCustomForgeOrder) binds consent & enforces phone match', async () => {
      const cfOrder = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'Diya',
        customer_phone: '9123456789',
        shipping_address: { name: 'Diya', phone: '9123456789', address: '45 Indiranagar Road', address_line1: '45 Indiranagar Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560038' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12', feedback_wording_version: 'mrsh_wa_fb_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);

      assert.strictEqual(cfOrder.whatsapp_opt_in, 1);
      assert.strictEqual(cfOrder.whatsapp_feedback_opt_in, 1);
      assert.strictEqual(cfOrder.whatsapp_consent_phone, '919123456789');
      assert.strictEqual(cfOrder.whatsapp_consent_source, 'store2_custom_forge');

      // Trying to dispatch when persisted customer_phone differs from whatsapp_consent_phone MUST fail closed (CONSENT_PHONE_MISMATCH)
      const cfDbRow = db.state.cfOrders.get(cfOrder.id);
      cfDbRow.production_status = 'shipped';
      cfDbRow.awb_code = 'SR402000';
      cfDbRow.customer_phone = '9999988888';
      const mismatchDispatch = await whatsappService.notifyShippingUpdate({
        order: cfDbRow,
        orderId: cfOrder.id,
        storeId: 2,
        isCustomForge: true
      });
      assert.strictEqual(mismatchDispatch.status, 'skipped');
      assert.strictEqual(mismatchDispatch.reason, 'CONSENT_PHONE_MISMATCH');
    });

    await asyncCheck('4.3 Razorpay Magic Checkout binds pre-session phone, NEVER trusts notes, and blocks phone changes', async () => {
      const countBefore = sentMessages.length;

      // Case A: Pre-session phone 9876500001 opted in -> Final Magic Checkout uses DIFFERENT phone 9876500002 -> MUST NOT transfer consent!
      const sessMismatch = await magicCheckoutService.createMagicCheckoutSession({
        payload: {
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
          whatsapp_consent: { order_updates: true, feedback: true, phone: '9876500001', wording_version: 'mrsh_wa_tx_v1_2026_12' }
        }
      });
      mockRzpOrderDetails[sessMismatch.razorpay_order_id] = {
        id: sessMismatch.razorpay_order_id,
        status: 'paid',
        amount_paid: 399900 + 8000,
        shipping_fee: 8000,
        cod_fee: 0,
        notes: { whatsapp_opt_in: 'true' },
        customer_details: {
          name: 'Magic Mismatch',
          email: 'm@example.com',
          contact: '9876500002',
          shipping_address: { name: 'Magic Mismatch', contact: '9876500002', line1: 'Line 1', city: 'Pune', state: 'Maharashtra', zipcode: '411001', country: 'India' }
        }
      };
      const finMismatch = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sessMismatch.razorpay_order_id,
        razorpayPaymentId: 'pay_mismatch_1',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'frontend_verify'
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(sentMessages.length, countBefore);
      assert.strictEqual(db.state.cfOrders.get(finMismatch.order_id).whatsapp_opt_in, 0);

      // Case B: No session consent, attacker injects Razorpay notes whatsapp_opt_in='true' -> MUST stay NULL/blocked!
      const sessForgedNotes = await magicCheckoutService.createMagicCheckoutSession({
        payload: { custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }] }
      });
      mockRzpOrderDetails[sessForgedNotes.razorpay_order_id] = {
        id: sessForgedNotes.razorpay_order_id,
        status: 'paid',
        amount_paid: 399900 + 8000,
        shipping_fee: 8000,
        cod_fee: 0,
        notes: { whatsapp_opt_in: 'true', consent_version: 'mrsh_wa_tx_v1_2026_12' },
        customer_details: {
          name: 'Forged Notes',
          email: 'f@example.com',
          contact: '9876500003',
          shipping_address: { name: 'Forged Notes', contact: '9876500003', line1: 'Line 1', city: 'Pune', state: 'Maharashtra', zipcode: '411001', country: 'India' }
        }
      };
      const finForged = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sessForgedNotes.razorpay_order_id,
        razorpayPaymentId: 'pay_forged_1',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'frontend_verify'
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(sentMessages.length, countBefore);
      assert.strictEqual(db.state.cfOrders.get(finForged.order_id).whatsapp_opt_in, null);

      // Case C: Pre-session phone matches final Magic Checkout phone 9876500004 -> Sends once & replay doesn't duplicate events
      const evBefore = db.state.consentEvents.length;
      const sessMatched = await magicCheckoutService.createMagicCheckoutSession({
        payload: {
          custom_forge_items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
          whatsapp_consent: { order_updates: true, feedback: true, phone: '9876500004', wording_version: 'mrsh_wa_tx_v1_2026_12' }
        }
      });
      mockRzpOrderDetails[sessMatched.razorpay_order_id] = {
        id: sessMatched.razorpay_order_id,
        status: 'paid',
        amount_paid: 399900 + 8000,
        shipping_fee: 8000,
        cod_fee: 0,
        customer_details: {
          name: 'Magic Match',
          email: 'ok@example.com',
          contact: '+91 9876500004',
          shipping_address: { name: 'Magic Match', contact: '9876500004', line1: 'Line 1', city: 'Pune', state: 'Maharashtra', zipcode: '411001', country: 'India' }
        }
      };
      const finMatch = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sessMatched.razorpay_order_id,
        razorpayPaymentId: 'pay_ok_1',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'frontend_verify'
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(sentMessages.length, countBefore + 1);
      assert.strictEqual(db.state.cfOrders.get(finMatch.order_id).whatsapp_consent_phone, '919876500004');
      const evAfterFirst = db.state.consentEvents.length;
      assert.strictEqual(evAfterFirst, evBefore + 2);

      // Idempotent replay of webhook verify does not create duplicate consent events
      const replayRes = await magicCheckoutService.finalizeMagicCheckoutOrder({
        razorpayOrderId: sessMatched.razorpay_order_id,
        razorpayPaymentId: 'pay_ok_1',
        razorpaySignature: 'sig_ok',
        paymentMode: 'ONLINE',
        source: 'webhook'
      });
      assert.strictEqual(replayRes.already_finalized, true);
      assert.strictEqual(db.state.consentEvents.length, evAfterFirst);
    });

    // -------------------------------------------------------------------------
    // SUITE 5: FEEDBACK GATING, OPT-OUT, STOP WEBHOOK & STALE REPLAY IMMUNITY
    // -------------------------------------------------------------------------
    await asyncCheck('5.1 Separate feedback toggle blocks customer_feedback; opt-out cancels scheduled feedback & honors STOP', async () => {
      process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'false';
      const ord = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'Feedback Test',
        customer_phone: '9876500005',
        shipping_address: { name: 'Feedback Test', phone: '9876500005', address: '10 MG Road Block A', address_line1: '10 MG Road Block A', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);

      const fbBlocked = await whatsappService.notifyCustomerFeedback({ order: ord, orderId: ord.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(fbBlocked.status, 'skipped');
      assert.strictEqual(fbBlocked.reason, 'FEEDBACK_TEMPLATE_DISABLED');

      // When enabled, delivered schedules feedback; then inbound STOP cancels scheduled row & blocks future sends
      process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'true';
      const cf51Row = db.state.cfOrders.get(ord.id);
      cf51Row.production_status = 'delivered';
      cf51Row.delivered_at = new Date();
      await whatsappService.notifyOrderDelivered({ order: cf51Row, orderId: ord.id, storeId: 2, isCustomForge: true, deliveryDate: cf51Row.delivered_at });
      const schedRow = db.state.notifLogs.find((r) => r.order_id === ord.id && r.event_type === 'customer_feedback');
      assert.ok(schedRow && schedRow.status === 'scheduled');

      whatsappService.clearWebhookEventCache();
      const stopRes = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                messages: [{
                  id: 'wamid.inbound.stop_1',
                  from: '919876500005',
                  timestamp: String(Math.floor(Date.now() / 1000) + 1),
                  type: 'text',
                  text: { body: 'STOP' }
                }]
              }
            }]
          }]
        }
      });
      assert.strictEqual(stopRes.opt_outs_recorded, 1);
      assert.strictEqual(schedRow.status, 'skipped');
      assert.strictEqual(schedRow.error_message, 'CUSTOMER_OPTED_OUT');

      // Replayed inbound STOP wamid is deduplicated cleanly
      const stopDup = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                messages: [{
                  id: 'wamid.inbound.stop_1',
                  from: '919876500005',
                  timestamp: String(Math.floor(Date.now() / 1000) + 1),
                  type: 'text',
                  text: { body: 'STOP' }
                }]
              }
            }]
          }]
        }
      });
      assert.strictEqual(stopDup.duplicates_skipped, 1);

      // Sending on that opted-out order is now blocked
      const postStopSend = await whatsappService.notifyShippingUpdate({ order: ord, orderId: ord.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(postStopSend.status, 'skipped');
      assert.strictEqual(postStopSend.reason, 'CUSTOMER_OPTED_OUT');

      // Delayed older STOP webhook from past timestamp CANNOT corrupt newer opt-in preference
      await whatsappConsentService.updateCustomerPreference({ phone: '9876500006', optedOut: false, source: 'customer_account_pref' });
      const staleStop = await whatsappConsentService.recordOptOut({
        phone: '9876500006',
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.inbound.stale_stop_1',
        eventTimestamp: new Date(Date.now() - 3600 * 1000)
      });
      assert.strictEqual(staleStop.outcome, 'ignored_stale_replay');
      const prefCheck = await whatsappConsentService.getPhonePreference({ phone: '9876500006' });
      assert.strictEqual(prefCheck.opted_out, false);

      // Normal question does NOT opt out
      assert.strictEqual(whatsappConsentService.parseInboundOptOutKeyword('Where is my order?').isOptOut, false);
    });

    await asyncCheck('5.2 Guest opt-out rejects order_number + phone/email alone and requires HMAC guest token or owning Firebase auth', async () => {
      const ord = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'Guest OptOut',
        customer_phone: '9876500007',
        shipping_address: { name: 'Guest OptOut', phone: '9876500007', address: '22 Park Street Lane', address_line1: '22 Park Street Lane', city: 'Kolkata', state: 'West Bengal', pincode: '700016' },
        whatsapp_consent: { order_updates: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);

      // Attacker knowing order_number + phone/email MUST fail with 403
      let rejectedNoToken = false;
      try {
        await magicCheckoutService.optOutStore2GuestOrder({ orderNumber: ord.order_number, contact: '9876500007' });
      } catch (err) {
        rejectedNoToken = err.statusCode === 403;
      }
      assert.strictEqual(rejectedNoToken, true);

      // Tampered HMAC guest token MUST fail with 403
      let rejectedTampered = false;
      try {
        await magicCheckoutService.optOutStore2GuestOrder({ orderNumber: ord.order_number, guestOrderToken: 'invalid.token' });
      } catch (err) {
        rejectedTampered = err.statusCode === 403;
      }
      assert.strictEqual(rejectedTampered, true);

      // Valid HMAC guest token succeeds cleanly
      const tok = magicCheckoutService.signGuestOrderToken({ orderId: ord.id, orderNumber: ord.order_number, isCustomForge: true });
      const optRes = await magicCheckoutService.optOutStore2GuestOrder({ orderNumber: ord.order_number, guestOrderToken: tok });
      assert.strictEqual(optRes.opted_out, true);
      const afterOpt = await whatsappService.notifyOrderDelivered({ order: ord, orderId: ord.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(afterOpt.reason, 'CUSTOMER_OPTED_OUT');
    });

    await asyncCheck('5.3 Old orders before STOP stay permanently blocked after newer re-consent; delayed STOP cannot cancel newer feedback', async () => {
      process.env.MARSHANS_WHATSAPP_FEEDBACK_ENABLED = 'true';
      const phone = '9876500019';
      // T1: Order 1 placed with consent
      const ord1 = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'Old Order User',
        customer_phone: phone,
        shipping_address: { name: 'Old Order User', phone, address: '11 Road St', address_line1: '11 Road St', city: 'Hyderabad', state: 'Telangana', pincode: '500001' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);
      const t1 = new Date(Date.now() - 20000);
      db.state.cfOrders.get(ord1.id).whatsapp_consent_at = t1;

      // T2: Customer sends STOP at T2
      const t2 = new Date(Date.now() - 10000);
      await whatsappConsentService.recordOptOut({
        phone,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.stop_t2_test',
        eventTimestamp: t2
      });

      // T3: Later, customer places Order 2 and explicitly checks consent box again (T3 > T2)
      const ord2 = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'New Order User',
        customer_phone: phone,
        shipping_address: { name: 'New Order User', phone, address: '11 Road St', address_line1: '11 Road St', city: 'Hyderabad', state: 'Telangana', pincode: '500001' },
        whatsapp_consent: { order_updates: true, feedback: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);
      const ord2Row = db.state.cfOrders.get(ord2.id);
      ord2Row.production_status = 'shipped';
      ord2Row.awb_code = 'SRCF403501';

      // Delayed duplicate/late STOP from T2 must NOT block Order 2 shipping update
      const lateStop = await whatsappConsentService.recordOptOut({
        phone,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.delayed_stop_t2_diff_id',
        eventTimestamp: t2
      });
      assert.strictEqual(lateStop.outcome, 'ignored_stale_replay');

      // Order 2 shipping update still works, while Order 1 remains permanently blocked!
      const ord2Ship = await whatsappService.notifyShippingUpdate({ order: ord2Row, orderId: ord2.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(ord2Ship.status, 'queued');

      // Schedule feedback on Order 2 & verify another delayed STOP from T2 does NOT cancel it
      ord2Row.production_status = 'delivered';
      ord2Row.delivered_at = new Date();
      await whatsappService.notifyOrderDelivered({ order: ord2Row, orderId: ord2.id, storeId: 2, isCustomForge: true, deliveryDate: ord2Row.delivered_at });
      const schedOrd2 = db.state.notifLogs.find((r) => r.order_id === ord2.id && r.event_type === 'customer_feedback');
      assert.ok(schedOrd2 && schedOrd2.status === 'scheduled');
      const lateStop2 = await whatsappConsentService.recordOptOut({
        phone,
        source: 'whatsapp_inbound_stop',
        inboundMessageId: 'wamid.delayed_stop_t2_diff_id_2',
        eventTimestamp: t2
      });
      assert.strictEqual(lateStop2.outcome, 'ignored_stale_replay');
      assert.strictEqual(schedOrd2.status, 'scheduled');

      const ord1Row = db.state.cfOrders.get(ord1.id);
      ord1Row.production_status = 'shipped';
      ord1Row.awb_code = 'SRCF403599';
      const ord1Ship = await whatsappService.notifyShippingUpdate({ order: ord1Row, orderId: ord1.id, storeId: 2, isCustomForge: true });
      assert.strictEqual(ord1Ship.status, 'skipped');
      assert.strictEqual(ord1Ship.reason, 'CUSTOMER_OPTED_OUT');
    });

    // -------------------------------------------------------------------------
    // SUITE 6: CONTROLLED ALLOWLISTED INTERNAL QA TEST MECHANISM
    // -------------------------------------------------------------------------
    await asyncCheck('6.1 Internal QA test-send defaults disabled, rejects non-allowlisted, sends synthetic data to QA table only', async () => {
      // Production customer messaging OFF throughout
      process.env.MARSHANS_WHATSAPP_ENABLED = 'false';
      delete process.env.MARSHANS_WHATSAPP_TEST_MODE;
      delete process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST;

      // Default TEST_MODE=false rejects
      const disabledRes = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876543210' });
      assert.strictEqual(disabledRes.ok, false);
      assert.strictEqual(disabledRes.statusCode, 403);
      assert.strictEqual(disabledRes.code, 'QA_TEST_MODE_DISABLED');

      // Empty allowlist rejects all
      process.env.MARSHANS_WHATSAPP_TEST_MODE = 'true';
      const emptyListRes = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876543210' });
      assert.strictEqual(emptyListRes.ok, false);
      assert.strictEqual(emptyListRes.statusCode, 403);
      assert.strictEqual(emptyListRes.code, 'QA_ALLOWLIST_EMPTY');

      // Non-allowlisted rejected; allowlisted accepted strictly with synthetic QA data & QA log table
      process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST = '9876509999';
      const nonAllowRes = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876543210' });
      assert.strictEqual(nonAllowRes.ok, false);
      assert.strictEqual(nonAllowRes.code, 'QA_RECIPIENT_NOT_ALLOWLISTED');

      const qaSentPayloads = [];
      whatsappService.setMetaApiTransportForTest(async (payload) => {
        qaSentPayloads.push(payload);
        return { statusCode: 200, body: { messages: [{ id: 'wamid.qa_internal_1' }] } };
      });

      const notifBefore = db.state.notifLogs.length;
      const qaOk = await whatsappService.dispatchInternalQaTestMessage({
        recipientPhone: '+91 98765 09999',
        eventType: 'order_confirmation',
        actorUid: 'admin_uid_1',
        actorEmail: 'ops@themarshans.shop'
      });
      assert.strictEqual(qaOk.ok, true);
      assert.strictEqual(qaOk.data.status, 'queued');
      assert.strictEqual(qaOk.data.meta_message_id, 'wamid.qa_internal_1');
      // Uses synthetic QA customer/order only and never touches whatsapp_notification_logs
      assert.strictEqual(db.state.notifLogs.length, notifBefore);
      assert.strictEqual(db.state.qaTestLogs.length, 1);
      assert.strictEqual(qaSentPayloads[0].template.components[0].parameters[0].text, 'MARSHANS QA TEST');

      // Webhook delivery update routes cleanly to whatsapp_qa_test_logs
      whatsappService.clearWebhookEventCache();
      const qaWebhookRes = await whatsappService.handleWebhookEvent({
        payload: {
          object: 'whatsapp_business_account',
          entry: [{
            id: '2546993972470762',
            changes: [{
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1406196542585589' },
                statuses: [{ id: 'wamid.qa_internal_1', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }]
              }
            }]
          }]
        }
      });
      assert.strictEqual(qaWebhookRes.statuses_updated, 1);
      assert.strictEqual(db.state.qaTestLogs[0].status, 'delivered');

      // Unsupported configured Graph API version fails cleanly without silent upgrade
      process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION = 'v28.0';
      const badVerRes = await whatsappService.dispatchInternalQaTestMessage({ recipientPhone: '9876509999' });
      assert.strictEqual(badVerRes.ok, false);
      assert.strictEqual(badVerRes.code, 'UNSUPPORTED_GRAPH_API_VERSION');
      delete process.env.MARSHANS_WHATSAPP_GRAPH_API_VERSION;
    });

    await asyncCheck('6.2 Retention purge helper deletes expired consent events safely without touching valid records', async () => {
      db.state.consentEvents.push({
        id: 9999,
        store_id: 2,
        phone_normalized: '919876500099',
        scope: 'order_updates',
        consent_status: 'denied',
        consent_source: 'store2_direct_prepaid',
        retention_expires_at: new Date(Date.now() - 10000),
        created_at: new Date(Date.now() - 999999999)
      });
      const purgeRes = await whatsappConsentService.purgeExpiredConsentRecords({ batchLimit: 100 });
      assert.strictEqual(purgeRes.deleted, 1);

      // Retention worker starts/stops cleanly with unref() timer
      const timer = whatsappConsentService.startConsentRetentionWorker(24 * 60 * 60 * 1000);
      assert.ok(timer);
      whatsappConsentService.stopConsentRetentionWorker();
    });

    await asyncCheck('7.1 Concurrent opt-out right before Meta API call aborts send cleanly (pre-send re-check)', async () => {
      process.env.MARSHANS_WHATSAPP_ENABLED = 'true';
      process.env.MARSHANS_WHATSAPP_TEMPLATE_APPROVAL_STATUS = 'APPROVED';
      const ord = await customForgeService.createCustomForgeOrder({
        items: [{ variant_id: 2, quantity: 1, custom_mode: 0 }],
        customer_name: 'Race Guard',
        customer_phone: '9876500088',
        shipping_address: { name: 'Race Guard', phone: '9876500088', address: '12 Main Road Pune', address_line1: '12 Main Road Pune', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
        whatsapp_consent: { order_updates: true, wording_version: 'mrsh_wa_tx_v1_2026_12' }
      }, { uid: 'uid_cust_1', email: 'cust1@example.com' }, 2);

      // Simulate opt-out landing AFTER initial check (2nd check on whatsapp_phone_preferences) before Meta call
      let prefProbeCount = 0;
      const beforeExec = pool.execute;
      let raceSent = 0;
      whatsappService.setMetaApiTransportForTest(async () => {
        raceSent++;
        return { statusCode: 200, body: { messages: [{ id: 'wamid.should_not_fire' }] } };
      });
      pool.execute = async (sql, params = []) => {
        if (String(sql).includes('FROM whatsapp_phone_preferences')) {
          prefProbeCount++;
          if (prefProbeCount >= 2) {
            return [[{ opted_out: 1, opted_out_at: new Date(Date.now() + 1000) }]];
          }
          return [[]];
        }
        return beforeExec(sql, params);
      };
      try {
        const cf71Row = db.state.cfOrders.get(ord.id);
        cf71Row.production_status = 'shipped';
        cf71Row.awb_code = 'SRCF403801';
        const res = await whatsappService.notifyShippingUpdate({
          order: cf71Row,
          orderId: ord.id,
          storeId: 2,
          isCustomForge: true
        });
        assert.strictEqual(res.status, 'skipped');
        assert.strictEqual(res.reason, 'CUSTOMER_OPTED_OUT');
        assert.strictEqual(raceSent, 0);
      } finally {
        pool.execute = beforeExec;
      }
    });

    await asyncCheck('7.2 HTTP routes: customer prefs GET/PUT, guest opt-out, admin opt-out, and QA test-send enforce auth & Store 2 isolation', async () => {
      global.fetch = origFetch;
      const express = require('express');
      const { marshansRouter } = require('../server/routes/magicCheckout');
      const { adminWhatsAppOptOutHandler, adminWhatsAppQaTestSendHandler } = require('../server/controllers/whatsappController');
      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => {
        if (req.headers['x-test-user']) req.user = JSON.parse(req.headers['x-test-user']);
        if (req.headers['x-test-admin']) req.admin = JSON.parse(req.headers['x-test-admin']);
        req.storeId = req.headers['x-store-id'] ? parseInt(req.headers['x-store-id'], 10) : 2;
        next();
      });
      testApp.use('/api/marshans', marshansRouter);
      testApp.post('/api/admin/whatsapp/opt-out', adminWhatsAppOptOutHandler);
      testApp.post('/api/admin/whatsapp/test-send', adminWhatsAppQaTestSendHandler);

      const srv = await new Promise((resolve) => {
        const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const base = `http://127.0.0.1:${srv.address().port}`;
        // Store 1 rejected on Store 2 customer preferences
        const rStore1 = await fetch(`${base}/api/marshans/whatsapp/preferences`, {
          headers: { 'x-store-id': '1', 'x-test-user': JSON.stringify({ uid: 'uid_cust_1' }) }
        });
        assert.strictEqual(rStore1.status, 403);

        // Authenticated Store 2 customer can opt out via PUT /preferences
        const rPut = await fetch(`${base}/api/marshans/whatsapp/preferences`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'x-store-id': '2', 'x-test-user': JSON.stringify({ uid: 'uid_cust_1' }) },
          body: JSON.stringify({ opted_out: true })
        });
        assert.strictEqual(rPut.status, 200);
        const putJson = await rPut.json();
        assert.strictEqual(putJson.data.opted_out, true);

        // Store 1 rejected on Admin QA endpoint & Admin opt-out
        process.env.MARSHANS_WHATSAPP_TEST_MODE = 'true';
        process.env.MARSHANS_WHATSAPP_TEST_RECIPIENT_ALLOWLIST = '9876509999';
        const rAdmStore1 = await fetch(`${base}/api/admin/whatsapp/test-send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-store-id': '1', 'x-test-admin': JSON.stringify({ firebase_uid: 'adm1', email: 'ops@themarshans.shop' }) },
          body: JSON.stringify({ recipient_phone: '9876509999' })
        });
        assert.strictEqual(rAdmStore1.status, 403);

        // Unverified guest opt-out without token returns 403
        const rGuestNoTok = await fetch(`${base}/api/marshans/whatsapp/opt-out`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-store-id': '2' },
          body: JSON.stringify({ order_number: 'CF-MRSH-2026-0001', contact: '9876500007' })
        });
        assert.strictEqual(rGuestNoTok.status, 403);

        // Admin QA endpoint returns 403 when TEST_MODE=false
        process.env.MARSHANS_WHATSAPP_TEST_MODE = 'false';
        const rQa403 = await fetch(`${base}/api/admin/whatsapp/test-send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-store-id': '2', 'x-test-admin': JSON.stringify({ firebase_uid: 'adm1', email: 'ops@themarshans.shop' }) },
          body: JSON.stringify({ recipient_phone: '9876509999' })
        });
        assert.strictEqual(rQa403.status, 403);

        // Admin support opt-out records opt-out cleanly
        const rAdmOpt = await fetch(`${base}/api/admin/whatsapp/opt-out`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-store-id': '2', 'x-test-admin': JSON.stringify({ firebase_uid: 'adm1', email: 'ops@themarshans.shop' }) },
          body: JSON.stringify({ phone: '9876500077' })
        });
        assert.strictEqual(rAdmOpt.status, 200);
        const admPref = await whatsappConsentService.getPhonePreference({ phone: '9876500077' });
        assert.strictEqual(admPref.opted_out, true);
      } finally {
        await new Promise((r) => srv.close(r));
      }
    });
  } finally {
    whatsappService.setMetaApiTransportForTest(null);
    pool.execute = origExecute;
    pool.getConnection = origGetConn;
    global.fetch = origFetch;
    razorpayService.createRazorpayOrder = origCreateRzp;
    razorpayService.fetchRazorpayOrder = origFetchRzp;
    razorpayService.verifyPaymentSignature = origVerifySig;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  }

  console.log('\n===============================================================');
  console.log(`TOTAL CONSENT & QA CHECKS: ${passed + failed}`);
  console.log(`PASSED:                    ${passed}`);
  console.log(`FAILED:                    ${failed}`);
  console.log('===============================================================');
  if (failed > 0) process.exit(1);
  console.log('✅ ALL PHASE 2 WHATSAPP CONSENT, OPT-OUT & QA CHECKS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite aborted:', err);
  process.exit(1);
});
