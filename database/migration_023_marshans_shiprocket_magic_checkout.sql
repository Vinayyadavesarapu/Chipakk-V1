-- =============================================================================
-- CHIPAKK & THE MARSHANS Unified Multi-Store Platform
-- Migration 023: Shiprocket Integration, Razorpay Magic Checkout, COD & Address Sync (Store ID 2)
-- Database: u781826529_chipakk
-- Engine: MySQL 8.0+ / MariaDB 10.5+
--
-- Safety Guarantees:
--   1. Purely Additive & Idempotent DDL (INFORMATION_SCHEMA guards + PREPARE/EXECUTE).
--   2. Store 1 (CHIPAKK) data, pricing, shipping, and Velocity config are untouched.
--   3. Preserves all existing historical orders, Custom Forge orders, and addresses.
--   4. All Store 2 money columns (cod_fee, magic_checkout_sessions amounts) are BIGINT integer paise.
-- =============================================================================

USE `u781826529_chipakk`;

SET @OLD_FOREIGN_KEY_CHECKS = @@FOREIGN_KEY_CHECKS;
SET FOREIGN_KEY_CHECKS = 0;

-- -----------------------------------------------------------------------------
-- 1. CUSTOMER_ADDRESSES: label, address_line2 & normalized fingerprint deduplication
-- -----------------------------------------------------------------------------
SET @exist_ca_label := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_addresses' AND COLUMN_NAME = 'label'
);
SET @sql_ca_label := IF(@exist_ca_label = 0,
  'ALTER TABLE `customer_addresses`
     ADD COLUMN `label` VARCHAR(50) NOT NULL DEFAULT ''Home'' AFTER `firebase_uid`,
     ADD COLUMN `address_line2` VARCHAR(255) NOT NULL DEFAULT '''' AFTER `address_line`,
     ADD COLUMN `address_fingerprint` CHAR(64) DEFAULT NULL AFTER `country`;',
  'SELECT "customer_addresses extended columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_ca_label; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_ca_fp_idx := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_addresses' AND INDEX_NAME = 'idx_customer_addresses_uid_fp'
);
SET @sql_ca_fp_idx := IF(@exist_ca_fp_idx = 0,
  'ALTER TABLE `customer_addresses`
     ADD KEY `idx_customer_addresses_uid_fp` (`firebase_uid`, `address_fingerprint`);',
  'SELECT "idx_customer_addresses_uid_fp already exists" AS msg;'
);
PREPARE stmt FROM @sql_ca_fp_idx; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 2. CUSTOM_FORGE_PRODUCT_VARIANTS: physical weight & box dimensions for Shiprocket
-- -----------------------------------------------------------------------------
SET @exist_cfpv_weight := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_product_variants' AND COLUMN_NAME = 'weight_grams'
);
SET @sql_cfpv_weight := IF(@exist_cfpv_weight = 0,
  'ALTER TABLE `custom_forge_product_variants`
     ADD COLUMN `weight_grams` INT NOT NULL DEFAULT 1000 COMMENT ''Parcel gross weight in grams for Shiprocket calculation'' AFTER `height_mm`,
     ADD COLUMN `dimensions_mm` JSON DEFAULT NULL COMMENT ''{"length": mm, "breadth": mm, "height": mm}'' AFTER `weight_grams`;',
  'SELECT "custom_forge_product_variants weight_grams/dimensions_mm already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfpv_weight; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Seed default packed weights for known Lady Justice editions without overwriting custom admin edits if already modified
UPDATE `custom_forge_product_variants` SET `weight_grams` = 400  WHERE `variant_sku` = 'MRSH-CF-LJ-6IN'   AND `weight_grams` = 1000;
UPDATE `custom_forge_product_variants` SET `weight_grams` = 1000 WHERE `variant_sku` = 'MRSH-CF-LJ-1FT'   AND `weight_grams` = 1000;
UPDATE `custom_forge_product_variants` SET `weight_grams` = 1500 WHERE `variant_sku` = 'MRSH-CF-LJ-1.5FT' AND `weight_grams` = 1000;
UPDATE `custom_forge_product_variants` SET `weight_grams` = 2000 WHERE `variant_sku` = 'MRSH-CF-LJ-2FT'   AND `weight_grams` = 1000;

-- -----------------------------------------------------------------------------
-- 3. ORDERS: COD fee, Magic Checkout session ref, and Shiprocket fulfillment columns
-- -----------------------------------------------------------------------------
SET @exist_orders_cod_fee := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cod_fee'
);
SET @sql_orders_cod_fee := IF(@exist_orders_cod_fee = 0,
  'ALTER TABLE `orders`
     ADD COLUMN `cod_fee` BIGINT NOT NULL DEFAULT 0 COMMENT ''Cash on Delivery handling fee charged to customer in paise (₹40 = 4000)'' AFTER `shipping_charge`,
     ADD COLUMN `actual_shipping_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier freight cost in paise'' AFTER `cod_fee`,
     ADD COLUMN `actual_cod_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier COD collection fee in paise'' AFTER `actual_shipping_cost`,
     ADD COLUMN `shipping_subsidy` BIGINT NOT NULL DEFAULT 0 COMMENT ''Marshans shipping/COD subsidy borne internally in paise'' AFTER `actual_cod_cost`,
     ADD COLUMN `checkout_session_id` VARCHAR(64) DEFAULT NULL COMMENT ''Magic Checkout session token reference'' AFTER `gateway_order_id`,
     ADD COLUMN `shiprocket_order_id` BIGINT DEFAULT NULL AFTER `checkout_session_id`,
     ADD COLUMN `shiprocket_shipment_id` BIGINT DEFAULT NULL AFTER `shiprocket_order_id`,
     ADD COLUMN `awb_code` VARCHAR(100) DEFAULT NULL AFTER `shiprocket_shipment_id`,
     ADD COLUMN `courier_name` VARCHAR(120) DEFAULT NULL AFTER `awb_code`;',
  'SELECT "orders Shiprocket / Magic Checkout columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_orders_cod_fee; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_orders_subsidy := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'shipping_subsidy'
);
SET @sql_orders_subsidy := IF(@exist_orders_subsidy = 0,
  'ALTER TABLE `orders`
     ADD COLUMN `actual_shipping_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier freight cost in paise'' AFTER `cod_fee`,
     ADD COLUMN `actual_cod_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier COD collection fee in paise'' AFTER `actual_shipping_cost`,
     ADD COLUMN `shipping_subsidy` BIGINT NOT NULL DEFAULT 0 COMMENT ''Marshans shipping/COD subsidy borne internally in paise'' AFTER `actual_cod_cost`;',
  'SELECT "orders subsidy columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_orders_subsidy; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_orders_chk_idx := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND INDEX_NAME = 'idx_orders_checkout_session'
);
SET @sql_orders_chk_idx := IF(@exist_orders_chk_idx = 0,
  'ALTER TABLE `orders`
     ADD KEY `idx_orders_checkout_session` (`checkout_session_id`),
     ADD KEY `idx_orders_shiprocket_order` (`shiprocket_order_id`),
     ADD KEY `idx_orders_awb_code` (`awb_code`);',
  'SELECT "orders checkout_session/shiprocket indexes already exist" AS msg;'
);
PREPARE stmt FROM @sql_orders_chk_idx; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_orders_sr_ops := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'shiprocket_status'
);
SET @sql_orders_sr_ops := IF(@exist_orders_sr_ops = 0,
  'ALTER TABLE `orders`
     ADD COLUMN `shiprocket_status` VARCHAR(80) DEFAULT NULL AFTER `courier_name`,
     ADD COLUMN `pickup_status` VARCHAR(60) DEFAULT NULL AFTER `shiprocket_status`,
     ADD COLUMN `pickup_scheduled_date` DATE DEFAULT NULL AFTER `pickup_status`,
     ADD COLUMN `pickup_token_number` VARCHAR(80) DEFAULT NULL AFTER `pickup_scheduled_date`,
     ADD COLUMN `label_url` TEXT DEFAULT NULL AFTER `pickup_token_number`,
     ADD COLUMN `manifest_url` TEXT DEFAULT NULL AFTER `label_url`,
     ADD COLUMN `refund_id` VARCHAR(100) DEFAULT NULL AFTER `manifest_url`,
     ADD COLUMN `refund_amount` BIGINT NOT NULL DEFAULT 0 AFTER `refund_id`,
     ADD COLUMN `refund_status` VARCHAR(40) DEFAULT NULL AFTER `refund_amount`,
     ADD COLUMN `refunded_at` DATETIME DEFAULT NULL AFTER `refund_status`;',
  'SELECT "orders Shiprocket ops and refund columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_orders_sr_ops; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 4. CUSTOM_FORGE_ORDERS: COD fee, Magic Checkout session ref, and courier/Shiprocket tracking
-- -----------------------------------------------------------------------------
SET @exist_cfo_cod_fee := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'cod_fee'
);
SET @sql_cfo_cod_fee := IF(@exist_cfo_cod_fee = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `cod_fee` BIGINT NOT NULL DEFAULT 0 COMMENT ''Cash on Delivery handling fee charged to customer in paise'' AFTER `shipping_charge`,
     ADD COLUMN `actual_shipping_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier freight cost in paise'' AFTER `cod_fee`,
     ADD COLUMN `actual_cod_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier COD fee in paise'' AFTER `actual_shipping_cost`,
     ADD COLUMN `shipping_subsidy` BIGINT NOT NULL DEFAULT 0 COMMENT ''Marshans shipping/COD subsidy borne internally in paise'' AFTER `actual_cod_cost`,
     ADD COLUMN `checkout_session_id` VARCHAR(64) DEFAULT NULL AFTER `gateway_order_id`,
     ADD COLUMN `shiprocket_order_id` BIGINT DEFAULT NULL AFTER `checkout_session_id`,
     ADD COLUMN `shiprocket_shipment_id` BIGINT DEFAULT NULL AFTER `shiprocket_order_id`,
     ADD COLUMN `awb_code` VARCHAR(100) DEFAULT NULL AFTER `shiprocket_shipment_id`,
     ADD COLUMN `courier_name` VARCHAR(120) DEFAULT NULL AFTER `awb_code`;',
  'SELECT "custom_forge_orders Shiprocket / Magic Checkout columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfo_cod_fee; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_cfo_subsidy := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'shipping_subsidy'
);
SET @sql_cfo_subsidy := IF(@exist_cfo_subsidy = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `actual_shipping_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier freight cost in paise'' AFTER `cod_fee`,
     ADD COLUMN `actual_cod_cost` BIGINT NOT NULL DEFAULT 0 COMMENT ''Actual Shiprocket courier COD fee in paise'' AFTER `actual_shipping_cost`,
     ADD COLUMN `shipping_subsidy` BIGINT NOT NULL DEFAULT 0 COMMENT ''Marshans shipping/COD subsidy borne internally in paise'' AFTER `actual_cod_cost`;',
  'SELECT "custom_forge_orders subsidy columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfo_subsidy; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_cfo_courier := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'courier'
);
SET @sql_cfo_courier := IF(@exist_cfo_courier = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `courier` VARCHAR(120) DEFAULT NULL AFTER `admin_notes`,
     ADD COLUMN `tracking_no` VARCHAR(100) DEFAULT NULL AFTER `courier`,
     ADD COLUMN `ship_date` DATE DEFAULT NULL AFTER `tracking_no`,
     ADD COLUMN `ship_notes` TEXT DEFAULT NULL AFTER `ship_date`;',
  'SELECT "custom_forge_orders legacy courier/tracking_no columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfo_courier; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exist_cfo_sr_ops := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'custom_forge_orders' AND COLUMN_NAME = 'shiprocket_status'
);
SET @sql_cfo_sr_ops := IF(@exist_cfo_sr_ops = 0,
  'ALTER TABLE `custom_forge_orders`
     ADD COLUMN `shiprocket_status` VARCHAR(80) DEFAULT NULL AFTER `courier_name`,
     ADD COLUMN `pickup_status` VARCHAR(60) DEFAULT NULL AFTER `shiprocket_status`,
     ADD COLUMN `pickup_scheduled_date` DATE DEFAULT NULL AFTER `pickup_status`,
     ADD COLUMN `pickup_token_number` VARCHAR(80) DEFAULT NULL AFTER `pickup_scheduled_date`,
     ADD COLUMN `label_url` TEXT DEFAULT NULL AFTER `pickup_token_number`,
     ADD COLUMN `manifest_url` TEXT DEFAULT NULL AFTER `label_url`,
     ADD COLUMN `refund_id` VARCHAR(100) DEFAULT NULL AFTER `manifest_url`,
     ADD COLUMN `refund_amount` BIGINT NOT NULL DEFAULT 0 AFTER `refund_id`,
     ADD COLUMN `refund_status` VARCHAR(40) DEFAULT NULL AFTER `refund_amount`,
     ADD COLUMN `refunded_at` DATETIME DEFAULT NULL AFTER `refund_status`;',
  'SELECT "custom_forge_orders Shiprocket ops and refund columns already exist" AS msg;'
);
PREPARE stmt FROM @sql_cfo_sr_ops; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- -----------------------------------------------------------------------------
-- 5. MAGIC_CHECKOUT_SESSIONS (Store 2 Authoritative Session State)
-- Stores exact server-verified item totals, weights, and Magic Checkout callbacks
-- so S2S Razorpay requests never trust client totals and avoid double-charging.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `magic_checkout_sessions` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `session_token` VARCHAR(64) NOT NULL,
  `store_id` BIGINT NOT NULL DEFAULT 2,
  `firebase_uid` VARCHAR(128) DEFAULT NULL,
  `customer_id` BIGINT DEFAULT NULL,
  `guest_session_id` VARCHAR(128) DEFAULT NULL,
  `order_kind` ENUM('retail', 'custom_forge') NOT NULL DEFAULT 'retail',
  `razorpay_order_id` VARCHAR(100) DEFAULT NULL,
  `currency` VARCHAR(10) NOT NULL DEFAULT 'INR',
  `items_subtotal_paise` BIGINT NOT NULL DEFAULT 0,
  `discount_paise` BIGINT NOT NULL DEFAULT 0,
  `shipping_fee_paise` BIGINT NOT NULL DEFAULT 0,
  `cod_fee_paise` BIGINT NOT NULL DEFAULT 0,
  `actual_shipping_cost_paise` BIGINT NOT NULL DEFAULT 0,
  `actual_cod_cost_paise` BIGINT NOT NULL DEFAULT 0,
  `shipping_subsidy_paise` BIGINT NOT NULL DEFAULT 0,
  `total_weight_grams` INT NOT NULL DEFAULT 500,
  `package_dimensions_cm` JSON DEFAULT NULL,
  `applied_coupon_code` VARCHAR(50) DEFAULT NULL,
  `cod_eligible` TINYINT(1) NOT NULL DEFAULT 0,
  `payment_mode` ENUM('ONLINE', 'COD') DEFAULT NULL,
  `status` ENUM('initiated', 'completed', 'cancelled', 'expired') NOT NULL DEFAULT 'initiated',
  `items_snapshot` JSON NOT NULL,
  `custom_forge_payload` JSON DEFAULT NULL,
  `buyer_snapshot` JSON DEFAULT NULL,
  `shipping_snapshot` JSON DEFAULT NULL,
  `finalized_order_id` BIGINT DEFAULT NULL,
  `finalized_order_number` VARCHAR(64) DEFAULT NULL,
  `finalized_is_custom_forge` TINYINT(1) NOT NULL DEFAULT 0,
  `expires_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_mcs_session_token` (`session_token`),
  UNIQUE KEY `uk_mcs_razorpay_order_id` (`razorpay_order_id`),
  KEY `idx_mcs_store_status` (`store_id`, `status`),
  KEY `idx_mcs_firebase_uid` (`firebase_uid`),
  KEY `idx_mcs_guest_session` (`guest_session_id`),
  KEY `idx_mcs_expires_at` (`expires_at`),
  CONSTRAINT `chk_mcs_store` CHECK (`store_id` = 2)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- -----------------------------------------------------------------------------
-- 6. ALIGN STORE 2 CUSTOMER SHIPPING TARIFF (₹80 SHIPPING, NO ₹50 LEGACY FEE)
-- Preserves Store ID 1 (CHIPAKK) rules and store_settings completely untouched.
-- -----------------------------------------------------------------------------
UPDATE `shipping_rules`
SET `standard_fee` = 8000,
    `free_shipping_threshold` = 0
WHERE `store_id` = 2 AND `is_enabled` = 1;

INSERT INTO `shipping_rules` (`name`, `store_id`, `free_shipping_threshold`, `standard_fee`, `is_enabled`, `regional_overrides`)
SELECT 'THE MARSHANS Standard Customer Shipping (₹80)', 2, 0, 8000, 1, NULL
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM `shipping_rules` WHERE `store_id` = 2 AND `is_enabled` = 1
);

UPDATE `store_settings`
SET `setting_value` = '8000'
WHERE `store_id` = 2 AND `setting_key` = 'shipping_fee';

SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS;
