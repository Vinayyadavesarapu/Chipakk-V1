-- =============================================================================
-- Migration 027 Non-Destructive Rollback Reference
-- Stores: Store ID 1 (CHIPAKK) & Store ID 2 (THE MARSHANS)
--
-- IMPORTANT PRODUCTION SAFETY RULE:
--   During routine code rollbacks, retain all Migration 027 tables and columns!
--   Additive tables (store_logistics_settings, packaging_profiles,
--   fulfillment_approvals, fulfillment_shipments, fulfillment_jobs,
--   fulfillment_pickup_batches, shiprocket_webhook_events,
--   fulfillment_exceptions, shipping_financial_ledger) are 100% backwards-
--   compatible with previous application commits.
--
--   ONLY run cleanup below against a fresh/unused pre-launch environment where
--   zero Ready-to-Ship approvals or fulfillment shipments have been recorded.
-- =============================================================================

-- Safety stop guard: inspect counts first in phpMyAdmin / MySQL client before
-- considering any table removal:
SELECT
  (SELECT COUNT(*) FROM `fulfillment_approvals`) AS approval_rows,
  (SELECT COUNT(*) FROM `fulfillment_shipments`) AS shipment_rows,
  (SELECT COUNT(*) FROM `fulfillment_jobs`) AS job_rows,
  (SELECT COUNT(*) FROM `shiprocket_webhook_events`) AS webhook_rows;

-- Non-destructive application rollback removes runtime automation only via env:
--   MARSHANS_SHIPROCKET_AUTO_FULFILL_ON_RTS=false
--   CHIPAKK_SHIPROCKET_ENABLED=false
--   CHIPAKK_SHIPROCKET_AUTO_FULFILL_ON_RTS=false
--   CHIPAKK_WHATSAPP_ENABLED=false
-- Legacy columns on `orders` and `custom_forge_orders` MUST NEVER be dropped in
-- production because historical orders and audit trails remain intact cleanly.

-- Optional clean-slate teardown for DISPOSABLE / EMPTY test databases ONLY:
-- DROP TABLE IF EXISTS `shipping_financial_ledger`;
-- DROP TABLE IF EXISTS `fulfillment_exceptions`;
-- DROP TABLE IF EXISTS `shiprocket_webhook_events`;
-- DROP TABLE IF EXISTS `fulfillment_jobs`;
-- DROP TABLE IF EXISTS `fulfillment_shipments`;
-- DROP TABLE IF EXISTS `fulfillment_pickup_batches`;
-- DROP TABLE IF EXISTS `fulfillment_approvals`;
-- DROP TABLE IF EXISTS `packaging_profiles`;
-- DROP TABLE IF EXISTS `store_logistics_settings`;
