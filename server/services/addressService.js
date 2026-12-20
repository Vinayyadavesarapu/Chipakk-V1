const crypto = require('crypto');
const { pool } = require('../config/database');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');

let addressExtColumnsCache = null;
const getAddressExtendedColumns = async (connection = pool) => {
  if (addressExtColumnsCache) return addressExtColumnsCache;
  try {
    const [cols] = await connection.execute(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_addresses' AND COLUMN_NAME IN ('label', 'address_line2', 'address_fingerprint')"
    );
    const names = new Set((cols || []).map(c => c.COLUMN_NAME));
    addressExtColumnsCache = {
      hasLabel: names.has('label'),
      hasLine2: names.has('address_line2'),
      hasFingerprint: names.has('address_fingerprint')
    };
  } catch (_) {
    addressExtColumnsCache = { hasLabel: false, hasLine2: false, hasFingerprint: false };
  }
  return addressExtColumnsCache;
};

const normalizeTextPart = (val) => String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');

const computeAddressFingerprint = (data = {}) => {
  const phoneResult = normalizeIndianPhoneNumber(data.phone || '');
  const cleanPhone = phoneResult.valid ? phoneResult.phone : normalizeTextPart(data.phone);
  const canonical = [
    normalizeTextPart(data.full_name),
    cleanPhone,
    normalizeTextPart(data.address_line || data.address_line1 || data.address),
    normalizeTextPart(data.address_line2),
    normalizeTextPart(data.city),
    normalizeTextPart(data.state),
    String(data.pincode || '').replace(/\D/g, '').slice(0, 6)
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex');
};

/**
 * Validate customer address fields
 */
const validateAddressPayload = (data) => {
  const { full_name, phone, address_line, city, state, pincode } = data;

  if (!full_name || typeof full_name !== 'string' || full_name.trim().length < 2) {
    const err = new Error('Full name is required and must be at least 2 characters.');
    err.statusCode = 400;
    throw err;
  }

  const phoneValidation = normalizeIndianPhoneNumber(phone);
  if (!phoneValidation.valid) {
    const err = new Error('Valid 10-digit mobile phone number is required.');
    err.statusCode = 400;
    throw err;
  }
  const cleanPhone = phoneValidation.phone;

  if (!address_line || typeof address_line !== 'string' || address_line.trim().length < 5) {
    const err = new Error('Complete street address is required.');
    err.statusCode = 400;
    throw err;
  }

  if (!city || typeof city !== 'string' || city.trim().length < 2) {
    const err = new Error('City is required.');
    err.statusCode = 400;
    throw err;
  }

  if (!state || typeof state !== 'string' || state.trim().length < 2) {
    const err = new Error('State is required.');
    err.statusCode = 400;
    throw err;
  }

  const cleanPin = String(pincode || '').trim();
  if (!cleanPin || !/^\d{6}$/.test(cleanPin)) {
    const err = new Error('Valid 6-digit postal PIN code is required.');
    err.statusCode = 400;
    throw err;
  }
};

/**
 * Fetch all addresses for a specific authenticated customer
 */
const getCustomerAddresses = async (firebaseUid) => {
  if (!firebaseUid) return [];
  const ext = await getAddressExtendedColumns();

  const query = `
    SELECT
      id,
      user_id,
      firebase_uid,
      ${ext.hasLabel ? 'label,' : "'Home' AS label,"}
      full_name,
      phone,
      address_line,
      ${ext.hasLine2 ? 'address_line2,' : "'' AS address_line2,"}
      city,
      state,
      pincode,
      country,
      is_default,
      created_at,
      updated_at
    FROM customer_addresses
    WHERE firebase_uid = ?
    ORDER BY is_default DESC, id DESC
  `;

  const [rows] = await pool.execute(query, [firebaseUid]);
  return rows.map(r => ({
    ...r,
    is_default: Boolean(r.is_default)
  }));
};

/**
 * Fetch a single address by ID verifying ownership
 */
const getCustomerAddressById = async (id, firebaseUid) => {
  const numId = parseInt(id, 10);
  if (isNaN(numId) || !firebaseUid) return null;
  const ext = await getAddressExtendedColumns();

  const query = `
    SELECT
      id,
      user_id,
      firebase_uid,
      ${ext.hasLabel ? 'label,' : "'Home' AS label,"}
      full_name,
      phone,
      address_line,
      ${ext.hasLine2 ? 'address_line2,' : "'' AS address_line2,"}
      city,
      state,
      pincode,
      country,
      is_default,
      created_at,
      updated_at
    FROM customer_addresses
    WHERE id = ? AND firebase_uid = ?
    LIMIT 1
  `;

  const [rows] = await pool.execute(query, [numId, firebaseUid]);
  if (!rows || rows.length === 0) return null;

  return {
    ...rows[0],
    is_default: Boolean(rows[0].is_default)
  };
};

/**
 * Find an existing saved address matching the normalized delivery details (prevents duplicates).
 */
const findMatchingCustomerAddress = async (firebaseUid, addressData, connection = pool) => {
  if (!firebaseUid) return null;
  const ext = await getAddressExtendedColumns(connection);
  const fingerprint = computeAddressFingerprint(addressData);

  if (ext.hasFingerprint) {
    const [fpRows] = await connection.execute(
      'SELECT id FROM customer_addresses WHERE firebase_uid = ? AND address_fingerprint = ? LIMIT 1',
      [firebaseUid, fingerprint]
    );
    if (fpRows && fpRows.length > 0) {
      return getCustomerAddressById(fpRows[0].id, firebaseUid);
    }
  }

  // Fallback fingerprint check for legacy rows inserted before address_fingerprint column existed
  const existingRows = await getCustomerAddresses(firebaseUid);
  const match = existingRows.find((row) => computeAddressFingerprint(row) === fingerprint);
  return match || null;
};

/**
 * Create a new saved address (or return existing matching address without duplicating).
 */
const createCustomerAddress = async (firebaseUid, addressData) => {
  validateAddressPayload(addressData);

  const {
    label = 'Home',
    full_name,
    phone,
    address_line,
    address_line2 = '',
    city,
    state,
    pincode,
    country = 'India',
    is_default = false
  } = addressData;

  const existingMatch = await findMatchingCustomerAddress(firebaseUid, addressData);
  if (existingMatch) {
    if (Boolean(is_default) && !existingMatch.is_default) {
      return updateCustomerAddress(existingMatch.id, firebaseUid, { is_default: true });
    }
    return existingMatch;
  }

  const ext = await getAddressExtendedColumns();
  const fingerprint = computeAddressFingerprint(addressData);
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // Check if this is the user's first address
    const [countRows] = await connection.execute(
      'SELECT COUNT(*) AS total FROM customer_addresses WHERE firebase_uid = ?',
      [firebaseUid]
    );
    const isFirst = (countRows[0]?.total || 0) === 0;
    const shouldBeDefault = isFirst || Boolean(is_default);

    // If marked default, unset any existing default address
    if (shouldBeDefault) {
      await connection.execute(
        'UPDATE customer_addresses SET is_default = 0 WHERE firebase_uid = ?',
        [firebaseUid]
      );
    }

    // Look up user_id if users record exists
    let userId = null;
    const [userRows] = await connection.execute(
      'SELECT id FROM users WHERE firebase_uid = ? LIMIT 1',
      [firebaseUid]
    );
    if (userRows && userRows.length > 0) {
      userId = userRows[0].id;
    }

    const cols = ['user_id', 'firebase_uid'];
    const placeholders = ['?', '?'];
    const params = [userId, firebaseUid];

    if (ext.hasLabel) {
      cols.push('label');
      placeholders.push('?');
      params.push(String(label || 'Home').trim().slice(0, 50) || 'Home');
    }

    cols.push('full_name', 'phone', 'address_line');
    placeholders.push('?', '?', '?');

    const phoneResult = normalizeIndianPhoneNumber(phone);
    const cleanPhone = phoneResult.valid ? phoneResult.phone : String(phone).trim();
    params.push(full_name.trim(), cleanPhone, address_line.trim());

    if (ext.hasLine2) {
      cols.push('address_line2');
      placeholders.push('?');
      params.push(String(address_line2 || '').trim());
    }

    cols.push('city', 'state', 'pincode', 'country');
    placeholders.push('?', '?', '?', '?');
    params.push(
      city.trim(),
      state.trim(),
      String(pincode).trim(),
      country ? country.trim() : 'India'
    );

    if (ext.hasFingerprint) {
      cols.push('address_fingerprint');
      placeholders.push('?');
      params.push(fingerprint);
    }

    cols.push('is_default');
    placeholders.push('?');
    params.push(shouldBeDefault ? 1 : 0);

    const insertQuery = `INSERT INTO customer_addresses (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
    const [result] = await connection.execute(insertQuery, params);

    await connection.commit();
    connection.release();

    return getCustomerAddressById(result.insertId, firebaseUid);
  } catch (error) {
    await connection.rollback();
    connection.release();
    throw error;
  }
};

/**
 * Update an existing saved address verifying ownership
 */
const updateCustomerAddress = async (id, firebaseUid, addressData) => {
  const numId = parseInt(id, 10);
  if (isNaN(numId)) {
    const err = new Error('Invalid address ID format.');
    err.statusCode = 400;
    throw err;
  }

  const existing = await getCustomerAddressById(numId, firebaseUid);
  if (!existing) {
    return null;
  }

  validateAddressPayload({
    full_name: addressData.full_name !== undefined ? addressData.full_name : existing.full_name,
    phone: addressData.phone !== undefined ? addressData.phone : existing.phone,
    address_line: addressData.address_line !== undefined ? addressData.address_line : existing.address_line,
    city: addressData.city !== undefined ? addressData.city : existing.city,
    state: addressData.state !== undefined ? addressData.state : existing.state,
    pincode: addressData.pincode !== undefined ? addressData.pincode : existing.pincode
  });

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const isDefaultSetting = addressData.is_default !== undefined ? Boolean(addressData.is_default) : existing.is_default;

    if (isDefaultSetting && !existing.is_default) {
      await connection.execute(
        'UPDATE customer_addresses SET is_default = 0 WHERE firebase_uid = ? AND id != ?',
        [firebaseUid, numId]
      );
    }

    const updates = [];
    const params = [];

    if (addressData.full_name !== undefined) {
      updates.push('full_name = ?');
      params.push(addressData.full_name.trim());
    }

    if (addressData.phone !== undefined) {
      const phoneResult = normalizeIndianPhoneNumber(addressData.phone);
      const cleanPhone = phoneResult.valid ? phoneResult.phone : String(addressData.phone).trim();
      updates.push('phone = ?');
      params.push(cleanPhone);
    }

    if (addressData.address_line !== undefined) {
      updates.push('address_line = ?');
      params.push(addressData.address_line.trim());
    }

    if (addressData.city !== undefined) {
      updates.push('city = ?');
      params.push(addressData.city.trim());
    }

    if (addressData.state !== undefined) {
      updates.push('state = ?');
      params.push(addressData.state.trim());
    }

    if (addressData.pincode !== undefined) {
      updates.push('pincode = ?');
      params.push(String(addressData.pincode).trim());
    }

    if (addressData.country !== undefined) {
      updates.push('country = ?');
      params.push(addressData.country ? addressData.country.trim() : 'India');
    }

    if (addressData.is_default !== undefined) {
      updates.push('is_default = ?');
      params.push(isDefaultSetting ? 1 : 0);
    }

    const ext = await getAddressExtendedColumns(connection);
    if (ext.hasLabel && addressData.label !== undefined) {
      updates.push('label = ?');
      params.push(String(addressData.label || 'Home').trim().slice(0, 50) || 'Home');
    }
    if (ext.hasLine2 && addressData.address_line2 !== undefined) {
      updates.push('address_line2 = ?');
      params.push(String(addressData.address_line2 || '').trim());
    }
    if (ext.hasFingerprint) {
      const nextFp = computeAddressFingerprint({
        full_name: addressData.full_name !== undefined ? addressData.full_name : existing.full_name,
        phone: addressData.phone !== undefined ? addressData.phone : existing.phone,
        address_line: addressData.address_line !== undefined ? addressData.address_line : existing.address_line,
        address_line2: addressData.address_line2 !== undefined ? addressData.address_line2 : existing.address_line2,
        city: addressData.city !== undefined ? addressData.city : existing.city,
        state: addressData.state !== undefined ? addressData.state : existing.state,
        pincode: addressData.pincode !== undefined ? addressData.pincode : existing.pincode
      });
      updates.push('address_fingerprint = ?');
      params.push(nextFp);
    }

    if (updates.length > 0) {
      const updateQuery = `UPDATE customer_addresses SET ${updates.join(', ')} WHERE id = ? AND firebase_uid = ?`;
      params.push(numId, firebaseUid);
      await connection.execute(updateQuery, params);
    }

    await connection.commit();
    connection.release();

    return getCustomerAddressById(numId, firebaseUid);
  } catch (error) {
    await connection.rollback();
    connection.release();
    throw error;
  }
};

/**
 * Delete a saved address verifying ownership.
 * If default address was deleted, promotes the next available address.
 */
const deleteCustomerAddress = async (id, firebaseUid) => {
  const numId = parseInt(id, 10);
  if (isNaN(numId)) {
    const err = new Error('Invalid address ID format.');
    err.statusCode = 400;
    throw err;
  }

  const existing = await getCustomerAddressById(numId, firebaseUid);
  if (!existing) {
    return false;
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    await connection.execute(
      'DELETE FROM customer_addresses WHERE id = ? AND firebase_uid = ?',
      [numId, firebaseUid]
    );

    // If deleted address was default, promote next available address
    if (existing.is_default) {
      const [nextRows] = await connection.execute(
        'SELECT id FROM customer_addresses WHERE firebase_uid = ? ORDER BY id DESC LIMIT 1',
        [firebaseUid]
      );
      if (nextRows && nextRows.length > 0) {
        await connection.execute(
          'UPDATE customer_addresses SET is_default = 1 WHERE id = ?',
          [nextRows[0].id]
        );
      }
    }

    await connection.commit();
    connection.release();
    return true;
  } catch (error) {
    await connection.rollback();
    connection.release();
    throw error;
  }
};

/**
 * Persist or reuse an authenticated customer's delivery address from checkout/order completion.
 * Never throws if address payload is partial; skips anonymous guest UIDs.
 */
const upsertAddressFromOrder = async (firebaseUid, addressData = {}) => {
  if (!firebaseUid || String(firebaseUid).startsWith('guest_')) return null;
  try {
    const normalized = {
      label: addressData.label || 'Home',
      full_name: addressData.full_name || addressData.name || '',
      phone: addressData.phone || addressData.contact || '',
      address_line: addressData.address_line || addressData.address_line1 || addressData.address || addressData.line1 || '',
      address_line2: addressData.address_line2 || addressData.line2 || '',
      city: addressData.city || '',
      state: addressData.state || '',
      pincode: addressData.pincode || addressData.zipcode || '',
      country: addressData.country || 'India',
      is_default: Boolean(addressData.is_default)
    };
    return await createCustomerAddress(firebaseUid, normalized);
  } catch (_) {
    return null;
  }
};

module.exports = {
  validateAddressPayload,
  computeAddressFingerprint,
  getCustomerAddresses,
  getCustomerAddressById,
  findMatchingCustomerAddress,
  createCustomerAddress,
  updateCustomerAddress,
  deleteCustomerAddress,
  upsertAddressFromOrder
};
