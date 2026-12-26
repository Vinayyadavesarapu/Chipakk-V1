const express = require('express');
const {
  verifyWhatsAppWebhookHandler,
  handleWhatsAppWebhookHandler,
  verifyChipakkWhatsAppWebhookHandler,
  handleChipakkWhatsAppWebhookHandler
} = require('../controllers/whatsappController');

const router = express.Router();

/**
 * Public Meta WhatsApp Cloud API Webhook Routes (strict store-isolated verification & routing)
 * Base route: /api/whatsapp
 *
 * GET/POST /api/whatsapp/webhook         — THE MARSHANS (Store ID 2)
 * GET/POST /api/whatsapp/chipakk/webhook — CHIPAKK (Store ID 1)
 */
router.get('/webhook', verifyWhatsAppWebhookHandler);
router.post('/webhook', handleWhatsAppWebhookHandler);
router.get('/chipakk/webhook', verifyChipakkWhatsAppWebhookHandler);
router.post('/chipakk/webhook', handleChipakkWhatsAppWebhookHandler);

module.exports = router;
