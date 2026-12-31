-- =============================================================================
-- Rollback for Migration 028 (Phase 2 Shiprocket Only)
-- Non-destructive downgrade: drops only the additive columns added by migration_028_shiprocket_channels_pickup_and_webhook_safety.sql
-- Preserves all orders, custom_forge_orders, payments, invoices, invoice_sequences, and shiprocket_webhook_events rows.
-- =============================================================================

SET SESSION lock_wait_timeout = 2;
SET SESSION innodb_lock_wait_timeout = 2;

SET @exist_sr_wh_chan := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shiprocket_webhook_events' AND COLUMN_NAME = 'channel_id'
);
SET @sql_drop_sr_wh := IF(@exist_sr_wh_chan > 0,
  'ALTER TABLE `shiprocket_webhook_events`
     DROP COLUMN `lease_expires_at`,
     DROP COLUMN `claim_token`,
     DROP COLUMN `shiprocket_company_id`,
     DROP COLUMN `channel_id`,
     ALGORITHM=INSTANT',
  'SELECT "shiprocket_webhook_events columns already absent" AS msg;'
);
PREPARE stmt FROM @sql_drop_sr_wh; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_fs_chan := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fulfillment_shipments' AND COLUMN_NAME = 'shiprocket_channel_id'
);
SET @sql_drop_fs := IF(@exist_fs_chan > 0,
  'ALTER TABLE `fulfillment_shipments`
     DROP COLUMN `brand_name`,
     DROP COLUMN `shiprocket_channel_id`,
     DROP COLUMN `shiprocket_company_id`,
     ALGORITHM=INSTANT',
  'SELECT "fulfillment_shipments ownership columns already absent" AS msg;'
);
PREPARE stmt FROM @sql_drop_fs; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_sls_pickup_id := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_logistics_settings' AND COLUMN_NAME = 'pickup_location_id'
);
SET @sql_drop_sls := IF(@exist_sls_pickup_id > 0,
  'ALTER TABLE `store_logistics_settings`
     DROP COLUMN `brand_name`,
     DROP COLUMN `shiprocket_channel_id`,
     DROP COLUMN `shiprocket_company_id`,
     DROP COLUMN `api_only_pickup_allowed`,
     DROP COLUMN `pickup_address`,
     DROP COLUMN `pickup_location_id`,
     ALGORITHM=INSTANT',
  'SELECT "store_logistics_settings channel/pickup columns already absent" AS msg;'
);
PREPARE stmt FROM @sql_drop_sls; EXECUTE stmt; DEALLOCATE PREPARE stmt;
