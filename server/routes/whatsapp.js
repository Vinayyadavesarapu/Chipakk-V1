const express = require('express');
const {
  verifyWhatsAppWebhookHandler,
  handleWhatsAppWebhookHandler
} = require('../controllers/whatsappController');

const router = express.Router();

/**
 * Public Meta WhatsApp Cloud API Webhook Routes — THE MARSHANS (Store ID 2) only.
 * Base route: /api/whatsapp
 *
 * GET  /api/whatsapp/webhook  — Meta hub.mode / hub.verify_token / hub.challenge verification
 * POST /api/whatsapp/webhook  — Signed (X-Hub-Signature-256) status & message event receiver
 */
router.get('/webhook', verifyWhatsAppWebhookHandler);
router.post('/webhook', handleWhatsAppWebhookHandler);

module.exports = router;
