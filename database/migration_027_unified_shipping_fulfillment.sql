-- =============================================================================
-- Migration 027: Unified Shipping, Ready-to-Ship Gate & Durable Fulfillment
-- Stores: Store ID 1 (CHIPAKK) & Store ID 2 (THE MARSHANS - Retail & Custom Forge)
-- Safe, idempotent, non-destructive additive schema for MariaDB 10.6+ / 12.3+ / MySQL 8+
--
-- Key Architectural Guarantees:
--   1. No historical order is ever auto-approved for Ready to Ship.
--   2. Estimated packaging profiles are strictly separated from verified physical
--      weight and dimensions (measurement_source = 'verified_physical').
--   3. Multi-parcel shipments use unique (store_id, order_type, order_id, parcel_index)
--      keys & unique channel_order_id to prevent duplicate Shiprocket orders.
--   4. Restart-safe durable job queue with lease ownership & uncertain external state
--      holds prevents blind retries on timeout/5xx responses.
--   5. Persistent webhook deduplication survives multi-worker & server restarts.
--   6. Shiprocket is the unified provider for both Store 1 (CHIPAKK) and Store 2
--      (THE MARSHANS); external writes remain disabled until seller credentials match.
-- =============================================================================

SET SESSION lock_wait_timeout = 2;
SET SESSION innodb_lock_wait_timeout = 2;

-- -----------------------------------------------------------------------------
-- 1. STORE_LOGISTICS_SETTINGS (Store-scoped carrier & cutoff configuration)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `store_logistics_settings` (
  `store_id` BIGINT NOT NULL,
  `primary_provider` VARCHAR(40) NOT NULL DEFAULT 'shiprocket' COMMENT 'Shiprocket is the unified provider for Store 1 and Store 2',
  `pickup_location_name` VARCHAR(120) NOT NULL DEFAULT 'Primary',
  `pickup_pincode` VARCHAR(10) NOT NULL DEFAULT '500090',
  `pickup_cutoff_ist` TIME NOT NULL DEFAULT '14:00:00' COMMENT 'Daily pickup cutoff in IST; never assume same-day after cutoff',
  `same_day_pickup_assumed` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Strictly 0: require live carrier availability & cutoff rules',
  `courier_selection_mode` VARCHAR(40) NOT NULL DEFAULT 'cheapest_eligible' COMMENT 'cheapest_eligible | fastest | preferred_first',
  `preferred_courier_ids` JSON DEFAULT NULL,
  `blocked_courier_ids` JSON DEFAULT NULL,
  `sculpture_insurance_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Strictly 0 until written fragile-item coverage is confirmed',
  `smart_orders_whatsapp_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Strictly 0: keep direct Meta Cloud API only',
  `updated_by` VARCHAR(255) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`store_id`),
  CONSTRAINT `fk_store_logistics_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `store_logistics_settings` (
  `store_id`, `primary_provider`, `pickup_location_name`, `pickup_pincode`,
  `pickup_cutoff_ist`, `same_day_pickup_assumed`, `courier_selection_mode`,
  `sculpture_insurance_enabled`, `smart_orders_whatsapp_enabled`
) VALUES
  (1, 'shiprocket', 'Primary', '500090', '14:00:00', 0, 'cheapest_eligible', 0, 0),
  (2, 'shiprocket', 'Primary', '500090', '14:00:00', 0, 'cheapest_eligible', 0, 0);

-- -----------------------------------------------------------------------------
-- 2. PACKAGING_PROFILES (Estimated presets ONLY — never verified physical data)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `packaging_profiles` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `code` VARCHAR(64) NOT NULL,
  `name` VARCHAR(120) NOT NULL,
  `length_cm` DECIMAL(8,2) NOT NULL,
  `breadth_cm` DECIMAL(8,2) NOT NULL,
  `height_cm` DECIMAL(8,2) NOT NULL,
  `empty_box_weight_grams` INT NOT NULL DEFAULT 50,
  `default_total_weight_grams` INT NOT NULL DEFAULT 500,
  `max_weight_grams` INT NOT NULL DEFAULT 5000,
  `is_estimated` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Always 1: template defaults are estimates until physically weighed/measured',
  `is_default` TINYINT(1) NOT NULL DEFAULT 0,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_pack_profile_store_code` (`store_id`, `code`),
  KEY `idx_pack_profile_store_active` (`store_id`, `is_active`),
  CONSTRAINT `fk_pack_profile_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `packaging_profiles` (
  `store_id`, `code`, `name`, `length_cm`, `breadth_cm`, `height_cm`,
  `empty_box_weight_grams`, `default_total_weight_grams`, `max_weight_grams`,
  `is_estimated`, `is_default`, `is_active`
) VALUES
  (1, 'CHP_ENV_STD', 'CHIPAKK Rigid Mailer Envelope', 22.00, 16.00, 3.00, 45, 150, 1000, 1, 1, 1),
  (1, 'CHP_BOX_MED', 'CHIPAKK Sticker & Accessory Box', 20.00, 15.00, 10.00, 120, 500, 3000, 1, 0, 1),
  (2, 'MRSH_BOX_STD', 'MARSHANS Retail Studio Box', 18.00, 15.00, 15.00, 180, 650, 3000, 1, 1, 1),
  (2, 'MRSH_CF_1FT', 'MARSHANS Custom Forge 1FT Crate', 24.00, 22.00, 34.00, 450, 1450, 4000, 1, 0, 1),
  (2, 'MRSH_CF_1_5FT', 'MARSHANS Custom Forge 1.5FT Crate', 30.00, 26.00, 48.00, 650, 2150, 6000, 1, 0, 1),
  (2, 'MRSH_CF_2FT', 'MARSHANS Custom Forge 2FT Crate', 36.00, 32.00, 64.00, 900, 2900, 8000, 1, 0, 1);

-- -----------------------------------------------------------------------------
-- 3. ADDITIVE COLUMNS ON ORDERS & CUSTOM_FORGE_ORDERS
--    Safe instant/no-op additions; historical orders remain unapproved (0 / NULL)
-- -----------------------------------------------------------------------------
SET @exist_ord_rts := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'ready_to_ship_approved'
);
SET @sql_ord_rts := IF(@exist_ord_rts = 0,
  'ALTER TABLE `orders`
     ADD COLUMN `ready_to_ship_approved` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `ready_to_ship_approved_by` VARCHAR(255) DEFAULT NULL,
     ADD COLUMN `ready_to_ship_approved_at` DATETIME DEFAULT NULL,
     ADD COLUMN `qc_passed` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `physically_packed` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `verified_weight_grams` INT DEFAULT NULL,
     ADD COLUMN `verified_dimensions_cm` JSON DEFAULT NULL,
     ADD COLUMN `measurement_source` VARCHAR(40) DEFAULT NULL,
     ADD COLUMN `packaging_profile_id` BIGINT DEFAULT NULL,
     ADD COLUMN `carrier_provider` VARCHAR(40) DEFAULT NULL,
     ADD COLUMN `cod_fee_estimated` BIGINT DEFAULT NULL,
     ADD COLUMN `actual_cod_fee` BIGINT DEFAULT NULL,
     ADD COLUMN `shipping_subsidy_paise` BIGINT DEFAULT NULL,
     ADD COLUMN `cod_subsidy_paise` BIGINT DEFAULT NULL,
     ALGORITHM=INSTANT',
  'SELECT "orders ready_to_ship columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_ord_rts; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Existing orders.fulfillment_status & custom_forge_orders.production_status ENUMs are intentionally
-- preserved untouched (zero lock/rewrite risk). Granular logistics & carrier states live independently in
-- orders.shiprocket_status, custom_forge_orders.shiprocket_status & fulfillment_shipments.shipment_status.

SET @exist_cfo_rts := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'ready_to_ship_approved'
);
SET @sql_cfo_rts := IF(@exist_cfo_rts = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `ready_to_ship_approved` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `ready_to_ship_approved_by` VARCHAR(255) DEFAULT NULL,
     ADD COLUMN `ready_to_ship_approved_at` DATETIME DEFAULT NULL,
     ADD COLUMN `qc_passed` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `physically_packed` TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN `verified_weight_grams` INT DEFAULT NULL,
     ADD COLUMN `verified_dimensions_cm` JSON DEFAULT NULL,
     ADD COLUMN `measurement_source` VARCHAR(40) DEFAULT NULL,
     ADD COLUMN `packaging_profile_id` BIGINT DEFAULT NULL,
     ADD COLUMN `carrier_provider` VARCHAR(40) DEFAULT NULL,
     ADD COLUMN `cod_fee_estimated` BIGINT DEFAULT NULL,
     ADD COLUMN `actual_cod_fee` BIGINT DEFAULT NULL,
     ADD COLUMN `shipping_subsidy_paise` BIGINT DEFAULT NULL,
     ADD COLUMN `cod_subsidy_paise` BIGINT DEFAULT NULL,
     ALGORITHM=INSTANT',
  'SELECT "custom_forge_orders ready_to_ship columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfo_rts; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 4. FULFILLMENT_APPROVALS (Immutable Ready-to-Ship sign-off audit log)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `fulfillment_approvals` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `order_id` BIGINT NOT NULL,
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `order_number` VARCHAR(64) NOT NULL,
  `qc_passed` TINYINT(1) NOT NULL DEFAULT 1,
  `physically_packed` TINYINT(1) NOT NULL DEFAULT 1,
  `payment_verified` TINYINT(1) NOT NULL DEFAULT 1,
  `verified_weight_grams` INT NOT NULL,
  `verified_length_cm` DECIMAL(8,2) NOT NULL,
  `verified_breadth_cm` DECIMAL(8,2) NOT NULL,
  `verified_height_cm` DECIMAL(8,2) NOT NULL,
  `measurement_source` VARCHAR(40) NOT NULL DEFAULT 'verified_physical',
  `packaging_profile_id` BIGINT DEFAULT NULL,
  `parcel_count` INT NOT NULL DEFAULT 1,
  `approved_by_uid` VARCHAR(128) NOT NULL,
  `approved_by_email` VARCHAR(255) DEFAULT NULL,
  `approval_note` TEXT DEFAULT NULL,
  `approved_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_fa_store_order` (`store_id`, `is_custom_forge`, `order_id`),
  KEY `idx_fa_approved_at` (`approved_at`),
  CONSTRAINT `chk_fa_verified_source` CHECK (`measurement_source` = 'verified_physical'),
  CONSTRAINT `fk_fa_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 5. FULFILLMENT_PICKUP_BATCHES (Manifest & pickup batch tracking per store)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `fulfillment_pickup_batches` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `carrier_provider` VARCHAR(40) NOT NULL DEFAULT 'shiprocket',
  `pickup_location_name` VARCHAR(120) NOT NULL DEFAULT 'Primary',
  `pickup_scheduled_date` DATE DEFAULT NULL,
  `pickup_cutoff_respected` TINYINT(1) NOT NULL DEFAULT 1,
  `manifest_id` VARCHAR(100) DEFAULT NULL,
  `manifest_url` VARCHAR(1000) DEFAULT NULL,
  `shipment_count` INT NOT NULL DEFAULT 0,
  `batch_status` VARCHAR(40) NOT NULL DEFAULT 'open',
  `created_by` VARCHAR(255) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_fpb_store_status` (`store_id`, `batch_status`),
  CONSTRAINT `fk_fpb_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 6. FULFILLMENT_SHIPMENTS (Multi-parcel aware, duplicate-proof shipment records)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `fulfillment_shipments` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `order_id` BIGINT NOT NULL,
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `order_number` VARCHAR(64) NOT NULL,
  `parcel_index` INT NOT NULL DEFAULT 1,
  `shipment_key` VARCHAR(128) NOT NULL COMMENT 'Canonical key <store>:<retail|cf>:<order_id>:<parcel_index>',
  `channel_order_id` VARCHAR(100) NOT NULL COMMENT 'Order number (parcel 1) or <order_number>-P<index>',
  `carrier_provider` VARCHAR(40) NOT NULL DEFAULT 'shiprocket',
  `shiprocket_order_id` VARCHAR(100) DEFAULT NULL,
  `shiprocket_shipment_id` VARCHAR(100) DEFAULT NULL,
  `velocity_shipment_id` VARCHAR(100) DEFAULT NULL,
  `awb_code` VARCHAR(100) DEFAULT NULL,
  `courier_id` BIGINT DEFAULT NULL,
  `courier_name` VARCHAR(120) DEFAULT NULL,
  `freight_charge_paise` BIGINT NOT NULL DEFAULT 0,
  `cod_fee_paise` BIGINT NOT NULL DEFAULT 0,
  `weight_grams` INT NOT NULL DEFAULT 500,
  `length_cm` DECIMAL(8,2) NOT NULL DEFAULT 18.00,
  `breadth_cm` DECIMAL(8,2) NOT NULL DEFAULT 15.00,
  `height_cm` DECIMAL(8,2) NOT NULL DEFAULT 15.00,
  `measurement_source` VARCHAR(40) NOT NULL DEFAULT 'verified_physical',
  `shipment_status` VARCHAR(60) NOT NULL DEFAULT 'APPROVED_PENDING_CREATE',
  `pickup_status` VARCHAR(60) DEFAULT NULL,
  `pickup_scheduled_date` DATE DEFAULT NULL,
  `pickup_token_number` VARCHAR(120) DEFAULT NULL,
  `label_url` VARCHAR(1000) DEFAULT NULL,
  `manifest_id` VARCHAR(100) DEFAULT NULL,
  `manifest_url` VARCHAR(1000) DEFAULT NULL,
  `invoice_url` VARCHAR(1000) DEFAULT NULL,
  `pickup_batch_id` BIGINT DEFAULT NULL,
  `insurance_active` TINYINT(1) NOT NULL DEFAULT 0,
  `last_error` TEXT DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_fs_shipment_key` (`shipment_key`),
  UNIQUE KEY `uk_fs_channel_order_id` (`store_id`, `channel_order_id`),
  KEY `idx_fs_store_order` (`store_id`, `is_custom_forge`, `order_id`),
  KEY `idx_fs_awb` (`awb_code`),
  KEY `idx_fs_sr_order` (`shiprocket_order_id`),
  KEY `idx_fs_status` (`store_id`, `shipment_status`),
  CONSTRAINT `fk_fs_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 7. FULFILLMENT_JOBS (Restart-safe state machine + lease recovery)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `fulfillment_jobs` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `shipment_id` BIGINT NOT NULL,
  `order_id` BIGINT NOT NULL,
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `parcel_index` INT NOT NULL DEFAULT 1,
  `job_key` VARCHAR(128) NOT NULL,
  `current_step` VARCHAR(40) NOT NULL DEFAULT 'create_order' COMMENT 'create_order|assign_awb|generate_label|request_pickup|generate_manifest|completed',
  `status` VARCHAR(40) NOT NULL DEFAULT 'queued' COMMENT 'queued|running|uncertain|reconciling|retry_wait|completed|failed|cancelled',
  `lease_token` VARCHAR(80) DEFAULT NULL,
  `lease_owner` VARCHAR(120) DEFAULT NULL,
  `lease_expires_at` DATETIME DEFAULT NULL,
  `attempts` INT NOT NULL DEFAULT 0,
  `max_attempts` INT NOT NULL DEFAULT 5,
  `next_retry_at` DATETIME DEFAULT NULL,
  `uncertain_step` VARCHAR(40) DEFAULT NULL,
  `last_error` TEXT DEFAULT NULL,
  `last_external_payload` JSON DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_fj_job_key` (`job_key`),
  KEY `idx_fj_status_retry` (`store_id`, `status`, `next_retry_at`),
  KEY `idx_fj_lease_expiry` (`status`, `lease_expires_at`),
  CONSTRAINT `fk_fj_shipment` FOREIGN KEY (`shipment_id`) REFERENCES `fulfillment_shipments` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_fj_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 8. SHIPROCKET_WEBHOOK_EVENTS (Persistent multi-worker / restart-safe dedup)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `shiprocket_webhook_events` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `event_fingerprint` CHAR(64) NOT NULL,
  `shiprocket_order_id` VARCHAR(100) DEFAULT NULL,
  `channel_order_id` VARCHAR(100) DEFAULT NULL,
  `awb_code` VARCHAR(100) DEFAULT NULL,
  `current_status` VARCHAR(80) DEFAULT NULL,
  `event_timestamp` VARCHAR(80) DEFAULT NULL,
  `payload_json` JSON DEFAULT NULL,
  `processing_outcome` VARCHAR(60) NOT NULL DEFAULT 'received',
  `received_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `processed_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_sr_wh_fingerprint` (`event_fingerprint`),
  KEY `idx_sr_wh_store_order` (`store_id`, `channel_order_id`),
  KEY `idx_sr_wh_awb` (`awb_code`),
  CONSTRAINT `fk_sr_wh_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 9. FULFILLMENT_EXCEPTIONS (NDR, RTO, Return & Reconcile Queue)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `fulfillment_exceptions` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `shipment_id` BIGINT DEFAULT NULL,
  `order_id` BIGINT NOT NULL,
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `order_number` VARCHAR(64) NOT NULL,
  `awb_code` VARCHAR(100) DEFAULT NULL,
  `exception_type` VARCHAR(40) NOT NULL COMMENT 'NDR|RTO|RETURN|SYNC_UNCERTAIN|PICKUP_FAILED|CANCELLED',
  `severity` VARCHAR(20) NOT NULL DEFAULT 'warning',
  `status` VARCHAR(40) NOT NULL DEFAULT 'open' COMMENT 'open|in_progress|resolved|dismissed',
  `summary` VARCHAR(500) NOT NULL,
  `resolution_action` VARCHAR(120) DEFAULT NULL,
  `resolution_notes` TEXT DEFAULT NULL,
  `metadata_json` JSON DEFAULT NULL,
  `resolved_by` VARCHAR(255) DEFAULT NULL,
  `resolved_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_fe_store_status` (`store_id`, `status`, `exception_type`),
  KEY `idx_fe_order` (`store_id`, `is_custom_forge`, `order_id`),
  CONSTRAINT `fk_fe_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 10. SHIPPING_FINANCIAL_LEDGER (Quote vs Actual COD/Freight & Store Reconciliation)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `shipping_financial_ledger` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `store_id` BIGINT NOT NULL,
  `shipment_id` BIGINT DEFAULT NULL,
  `order_id` BIGINT NOT NULL,
  `is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `order_number` VARCHAR(64) NOT NULL,
  `carrier_provider` VARCHAR(40) NOT NULL DEFAULT 'shiprocket',
  `payment_method` VARCHAR(40) NOT NULL DEFAULT 'PREPAID',
  `customer_shipping_paise` BIGINT NOT NULL DEFAULT 0,
  `customer_cod_fee_paise` BIGINT NOT NULL DEFAULT 0,
  `estimated_freight_paise` BIGINT NOT NULL DEFAULT 0,
  `estimated_cod_paise` BIGINT NOT NULL DEFAULT 0,
  `actual_freight_paise` BIGINT NOT NULL DEFAULT 0,
  `actual_cod_paise` BIGINT NOT NULL DEFAULT 0,
  `shipping_subsidy_paise` BIGINT NOT NULL DEFAULT 0,
  `cod_subsidy_paise` BIGINT NOT NULL DEFAULT 0,
  `cod_remittance_status` VARCHAR(40) NOT NULL DEFAULT 'not_applicable' COMMENT 'not_applicable|pending_remittance|remitted|disputed',
  `cod_remitted_paise` BIGINT NOT NULL DEFAULT 0,
  `notes` TEXT DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_sfl_order_shipment` (`store_id`, `is_custom_forge`, `order_id`, `shipment_id`),
  KEY `idx_sfl_store_created` (`store_id`, `created_at`),
  CONSTRAINT `fk_sfl_store` FOREIGN KEY (`store_id`) REFERENCES `stores` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
