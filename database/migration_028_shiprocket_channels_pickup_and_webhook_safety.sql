-- =============================================================================
-- Migration 028 (Phase 2 Shiprocket Only): Store Channel Binding, Pickup Identity & Webhook Claim Fencing
-- Stores: Store ID 1 (CHIPAKK) & Store ID 2 (THE MARSHANS)
-- Target Engine: MariaDB 12.3.4 / MySQL 8.0+
-- Safety: Strictly additive & idempotent. Zero ALTER TABLE on orders, custom_forge_orders,
--         payments, invoices, invoice_sequences, or legal_suppliers.
-- =============================================================================

SET SESSION lock_wait_timeout = 2;
SET SESSION innodb_lock_wait_timeout = 2;

-- -----------------------------------------------------------------------------
-- 1. STORE_LOGISTICS_SETTINGS: Explicit pickup ID, address, seller company ID, channel ID & branding
-- -----------------------------------------------------------------------------
SET @tbl_sls_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_logistics_settings'
);
SET @exist_sls_pickup_id := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'store_logistics_settings' AND COLUMN_NAME = 'pickup_location_id'
);
SET @sql_sls_cols := IF(@tbl_sls_exists > 0 AND @exist_sls_pickup_id = 0,
  'ALTER TABLE `store_logistics_settings`
     ADD COLUMN `pickup_location_id` BIGINT DEFAULT NULL COMMENT ''Bound Shiprocket pickup_location.id on approved seller account'' AFTER `pickup_location_name`,
     ADD COLUMN `pickup_address` VARCHAR(500) DEFAULT NULL COMMENT ''Approved physical street address bound to pickup_location'' AFTER `pickup_location_id`,
     ADD COLUMN `api_only_pickup_allowed` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''Explicit per-store opt-in (1) to allow API-eligible pickup when phone_verified=0'' AFTER `pickup_pincode`,
     ADD COLUMN `shiprocket_company_id` BIGINT DEFAULT NULL COMMENT ''Authenticated Shiprocket seller company_id bound to this store'' AFTER `api_only_pickup_allowed`,
     ADD COLUMN `shiprocket_channel_id` BIGINT DEFAULT NULL COMMENT ''Dedicated Shiprocket Custom Channel ID per store'' AFTER `shiprocket_company_id`,
     ADD COLUMN `brand_name` VARCHAR(120) DEFAULT NULL COMMENT ''Brand identity passed for labels & courier notifications'' AFTER `shiprocket_channel_id`,
     ALGORITHM=INSTANT',
  'SELECT "store_logistics_settings channel/pickup skipped or already present" AS msg;'
);
PREPARE stmt FROM @sql_sls_cols; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql_sls_upd1 := IF(@tbl_sls_exists > 0,
  'UPDATE `store_logistics_settings`
   SET `brand_name` = COALESCE(`brand_name`, ''CHIPAKK'')
   WHERE `store_id` = 1',
  'SELECT "store_logistics_settings brand update store 1 skipped" AS msg;'
);
PREPARE stmt FROM @sql_sls_upd1; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql_sls_upd2 := IF(@tbl_sls_exists > 0,
  'UPDATE `store_logistics_settings`
   SET `brand_name` = COALESCE(`brand_name`, ''THE MARSHANS'')
   WHERE `store_id` = 2',
  'SELECT "store_logistics_settings brand update store 2 skipped" AS msg;'
);
PREPARE stmt FROM @sql_sls_upd2; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 2. FULFILLMENT_SHIPMENTS: Persist shipment-level seller/channel/brand ownership
-- -----------------------------------------------------------------------------
SET @tbl_fs_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fulfillment_shipments'
);
SET @exist_fs_chan := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fulfillment_shipments' AND COLUMN_NAME = 'shiprocket_channel_id'
);
SET @sql_fs_cols := IF(@tbl_fs_exists > 0 AND @exist_fs_chan = 0,
  'ALTER TABLE `fulfillment_shipments`
     ADD COLUMN `shiprocket_company_id` BIGINT DEFAULT NULL AFTER `store_id`,
     ADD COLUMN `shiprocket_channel_id` BIGINT DEFAULT NULL AFTER `shiprocket_company_id`,
     ADD COLUMN `brand_name` VARCHAR(120) DEFAULT NULL AFTER `shiprocket_channel_id`,
     ALGORITHM=INSTANT',
  'SELECT "fulfillment_shipments ownership columns skipped or already present" AS msg;'
);
PREPARE stmt FROM @sql_fs_cols; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 3. SHIPROCKET_WEBHOOK_EVENTS: Channel ID, seller company ID & fenced lease claim
-- -----------------------------------------------------------------------------
SET @tbl_sr_wh_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shiprocket_webhook_events'
);
SET @exist_sr_wh_chan := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shiprocket_webhook_events' AND COLUMN_NAME = 'channel_id'
);
SET @sql_sr_wh_chan := IF(@tbl_sr_wh_exists > 0 AND @exist_sr_wh_chan = 0,
  'ALTER TABLE `shiprocket_webhook_events`
     ADD COLUMN `channel_id` BIGINT DEFAULT NULL AFTER `store_id`,
     ADD COLUMN `shiprocket_company_id` BIGINT DEFAULT NULL AFTER `channel_id`,
     ADD COLUMN `claim_token` VARCHAR(64) DEFAULT NULL AFTER `processing_outcome`,
     ADD COLUMN `lease_expires_at` DATETIME DEFAULT NULL AFTER `claim_token`,
     ALGORITHM=INSTANT',
  'SELECT "shiprocket_webhook_events columns skipped or already exist" AS msg;'
);
PREPARE stmt FROM @sql_sr_wh_chan; EXECUTE stmt; DEALLOCATE PREPARE stmt;
