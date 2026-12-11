/**
 * Physical delivery-address validation (user + courier APIs).
 * Used by address controller on create / update when payload touches non-meta fields.
 *
 * Customer form (system-wide):
 *   addressLine1* = House No. / Flat No. / Building Name
 *   addressLine2* = Street / Road / Colony / Area / Village
 *   landmark optional; city / state / pincode required
 *
 * Legacy structured fields (houseNumber, building, floor, area) stay optional so
 * existing DB rows and admin structured edits keep working. No migration.
 *
 * Soft prefill on save: if addressLine2 is empty but area is present, area is copied
 * into addressLine2 before the required check (admin / legacy edit safety).
 *
 * Shiprocket / Shipmozo compose street as:
 *   line1 = houseNumber, building, floor, addressLine1
 *   line2 = addressLine2, area, landmark
 * Shiprocket rejects when len(line1) + len(line2) > 190.
 *
 * Consignee / billing name has a separate courier-safe cap (fullName).
 */

/** Minimum meaningful length for a single address line (house/flat can be short). */
const MIN_ADDRESS_LINE_FIELD_LEN = 3;
/** Combined addressLine1 + addressLine2 (no spaces) must reach this for courier quality. */
const MIN_COMBINED_ADDRESS_LINES_LEN = 10;
/** @deprecated use MIN_ADDRESS_LINE_FIELD_LEN / MIN_COMBINED_ADDRESS_LINES_LEN — kept for exports. */
const MIN_ADDRESS_LINE1_LEN = MIN_COMBINED_ADDRESS_LINES_LEN;
/** Per stored addressLine field (form fields); courier combined cap is stricter. */
const MAX_ADDRESS_LINE_LEN = 200;
/** Courier-documented floor — kept for exports / older callers. */
const MIN_COMBINED_STREET_CHARS = 3;
/** Shiprocket billing_address + billing_address_2 combined character limit. */
const MAX_COURIER_COMBINED_STREET_CHARS = 190;
/** Legacy optional structured fields — empty values must not wipe existing DB data on update. */
const LEGACY_OPTIONAL_ADDRESS_FIELDS = Object.freeze([
  'houseNumber',
  'building',
  'floor',
  'area'
]);
/**
 * Recipient name for courier APIs (Shipmozo consignee_name / Shiprocket billing_customer_name).
 * Shipmozo rejects names longer than 50 characters ("may not be greater than 50").
 * Keep form validation and courier sanitize on the same cap.
 */
const MAX_FULL_NAME_LEN = 50;
const MAX_COURIER_CONSIGNEE_NAME_LEN = 50;
/** First / optional middle / optional last — English letters only. */
const MAX_FULL_NAME_WORDS = 3;
const PERSON_NAME_WORD_RE = /^[A-Za-z]+$/;

function trimStr(value) {
  if (value == null) return '';
  return String(value).trim();
}

/**
 * Person full name for address forms:
 * 1–3 words, English letters only (no digits / special chars).
 * @param {unknown} raw
 * @returns {{ ok: true, normalized: string } | { ok: false, code: string, message: string }}
 */
function validatePersonFullName(raw) {
  const collapsed = trimStr(raw).replace(/\s+/g, ' ');
  if (!collapsed) {
    return { ok: false, code: 'REQUIRED', message: 'Full name is required.' };
  }
  if (collapsed.length < 2) {
    return {
      ok: false,
      code: 'FULL_NAME_TOO_SHORT',
      message: 'Full name must be at least 2 characters.'
    };
  }
  if (collapsed.length > MAX_FULL_NAME_LEN) {
    return {
      ok: false,
      code: 'FULL_NAME_TOO_LONG',
      message: `Full name is too long (max ${MAX_FULL_NAME_LEN} characters). Enter only the recipient's name — put house, street, landmark, and phone in their own fields.`
    };
  }
  const words = collapsed.split(' ').filter(Boolean);
  if (words.length > MAX_FULL_NAME_WORDS) {
    return {
      ok: false,
      code: 'FULL_NAME_TOO_MANY_WORDS',
      message: `Enter at most ${MAX_FULL_NAME_WORDS} words (first, middle, last name).`
    };
  }
  for (const w of words) {
    if (!PERSON_NAME_WORD_RE.test(w)) {
      return {
        ok: false,
        code: 'FULL_NAME_INVALID_CHARS',
        message:
          'Name can only use English letters (A–Z). No numbers or special characters.'
      };
    }
  }
  return { ok: true, normalized: collapsed };
}

/**
 * Courier-safe recipient name: collapse whitespace, hard truncate.
 * Does not invent a name when empty — returns fallback.
 *
 * @param {unknown} name
 * @param {string} [fallback='Customer']
 * @returns {string}
 */
function sanitizeCourierConsigneeName(name, fallback = 'Customer') {
  let s = trimStr(name).replace(/\s+/g, ' ');
  if (!s) return fallback;
  if (s.length > MAX_COURIER_CONSIGNEE_NAME_LEN) {
    s = s.slice(0, MAX_COURIER_CONSIGNEE_NAME_LEN).trim();
  }
  return s || fallback;
}

/**
 * Same composition as Shiprocket create-order / Shipmozo push-order street lines.
 * City / state / pincode / country are separate API fields and are NOT included.
 *
 * @param {object} addr
 * @returns {{ line1: string, line2: string, combinedLength: number }}
 */
function buildCourierStreetLines(addr = {}) {
  const line1 = [addr.houseNumber, addr.building, addr.floor, addr.addressLine1]
    .map(trimStr)
    .filter(Boolean)
    .join(', ');
  const line2 = [addr.addressLine2, addr.area, addr.landmark]
    .map(trimStr)
    .filter(Boolean)
    .join(', ');
  return {
    line1,
    line2,
    combinedLength: line1.length + line2.length
  };
}

/**
 * @param {object} addr
 * @returns {{ ok: true, line1: string, line2: string, combinedLength: number } | { ok: false, code: string, message: string, combinedLength: number, max: number }}
 */
function validateCourierComposedStreet(addr = {}) {
  const built = buildCourierStreetLines(addr);
  if (built.combinedLength > MAX_COURIER_COMBINED_STREET_CHARS) {
    return {
      ok: false,
      code: 'COURIER_ADDRESS_TOO_LONG',
      message: `Delivery address is too long for courier shipping (max ${MAX_COURIER_COMBINED_STREET_CHARS} characters for street lines). Please shorten house, building, floor, landmark, or street details. Current: ${built.combinedLength}/${MAX_COURIER_COMBINED_STREET_CHARS}.`,
      combinedLength: built.combinedLength,
      max: MAX_COURIER_COMBINED_STREET_CHARS,
      line1: built.line1,
      line2: built.line2
    };
  }
  return {
    ok: true,
    line1: built.line1,
    line2: built.line2,
    combinedLength: built.combinedLength
  };
}

/**
 * @param {string} line1Raw
 * @param {string} line2Raw
 * @returns {{ ok: true, line1: string, line2: string } | { ok: false, code: string, message: string }}
 */
function validateStreetLines(line1Raw, line2Raw) {
  const line1 = trimStr(line1Raw);
  const line2 = trimStr(line2Raw);
  const combinedNoSpace = (line1 + line2).replace(/\s/g, '');

  if (!line1) {
    return {
      ok: false,
      code: 'ADDRESS_LINE1_REQUIRED',
      message: 'Address Line 1 is required (House No. / Flat No. / Building Name).'
    };
  }
  if (line1.length < MIN_ADDRESS_LINE_FIELD_LEN) {
    return {
      ok: false,
      code: 'ADDRESS_LINE1_TOO_SHORT',
      message: `Address Line 1 must be at least ${MIN_ADDRESS_LINE_FIELD_LEN} characters.`
    };
  }
  if (line1.length > MAX_ADDRESS_LINE_LEN) {
    return {
      ok: false,
      code: 'ADDRESS_LINE1_TOO_LONG',
      message: `Address Line 1 must be at most ${MAX_ADDRESS_LINE_LEN} characters.`
    };
  }
  if (!line2) {
    return {
      ok: false,
      code: 'ADDRESS_LINE2_REQUIRED',
      message: 'Address Line 2 is required (Street / Road / Colony / Area / Village).'
    };
  }
  if (line2.length < MIN_ADDRESS_LINE_FIELD_LEN) {
    return {
      ok: false,
      code: 'ADDRESS_LINE2_TOO_SHORT',
      message: `Address Line 2 must be at least ${MIN_ADDRESS_LINE_FIELD_LEN} characters.`
    };
  }
  if (line2.length > MAX_ADDRESS_LINE_LEN) {
    return {
      ok: false,
      code: 'ADDRESS_LINE2_TOO_LONG',
      message: `Address Line 2 must be at most ${MAX_ADDRESS_LINE_LEN} characters.`
    };
  }
  if (combinedNoSpace.length < MIN_COMBINED_ADDRESS_LINES_LEN) {
    return {
      ok: false,
      code: 'ADDRESS_STREET_TOO_SHORT',
      message: `Please enter complete address details (at least ${MIN_COMBINED_ADDRESS_LINES_LEN} characters across Address Line 1 and 2).`
    };
  }
  return { ok: true, line1, line2 };
}

/**
 * If Line 2 is empty but legacy `area` exists, copy area → addressLine2.
 * Used so admin/legacy edits satisfy system-wide Line 2 mandatory without wiping old rows.
 *
 * @param {object} body
 * @returns {{ addressLine1: string, addressLine2: string, area: string, prefilledLine2FromArea: boolean }}
 */
function applyAddressLine2PrefillFromArea(body = {}) {
  const area = trimStr(body.area);
  let addressLine2 = trimStr(body.addressLine2);
  let prefilledLine2FromArea = false;
  if (!addressLine2 && area) {
    addressLine2 = area;
    prefilledLine2FromArea = true;
  }
  return {
    addressLine1: trimStr(body.addressLine1),
    addressLine2,
    area,
    prefilledLine2FromArea
  };
}

/**
 * Strip empty legacy optional fields from an update payload so existing DB values are preserved.
 * @param {object} updates
 * @returns {object} same object (mutated) for convenience
 */
function stripEmptyLegacyAddressFields(updates) {
  if (!updates || typeof updates !== 'object') return updates;
  for (const key of LEGACY_OPTIONAL_ADDRESS_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
    const v = updates[key];
    if (v === null || v === undefined || (typeof v === 'string' && !String(v).trim())) {
      delete updates[key];
    }
  }
  return updates;
}

/**
 * Full payload validation for create or merged document on update.
 *
 * @param {object} body — raw fields
 * @returns {{ ok: true, data: object } | { ok: false, code: string, message: string, errors: Array<{field: string, code: string, message: string}> }}
 */
function validatePhysicalAddressForSave(body) {
  const errors = [];

  const fullNameRaw = trimStr(body.fullName);
  const phoneRaw = trimStr(body.phone);
  const phoneDigits = phoneRaw.replace(/\D/g, '');
  const houseNumber = trimStr(body.houseNumber);
  const building = trimStr(body.building);
  const floor = trimStr(body.floor);
  const landmark = trimStr(body.landmark);
  const city = trimStr(body.city);
  const state = trimStr(body.state);
  const postalCode = trimStr(body.postalCode);
  const country = trimStr(body.country) || 'India';

  // System-wide Line 2 mandatory + legacy area→Line2 soft prefill (no DB migration).
  const prefilled = applyAddressLine2PrefillFromArea(body);
  const area = prefilled.area;

  let fullName = fullNameRaw;
  if (!fullNameRaw) {
    errors.push({ field: 'fullName', code: 'REQUIRED', message: 'Full name is required.' });
  } else {
    const nameCheck = validatePersonFullName(fullNameRaw);
    if (!nameCheck.ok) {
      errors.push({
        field: 'fullName',
        code: nameCheck.code,
        message: nameCheck.message
      });
    } else {
      fullName = nameCheck.normalized;
    }
  }
  if (!phoneRaw) {
    errors.push({ field: 'phone', code: 'REQUIRED', message: 'Phone number is required.' });
  } else if (phoneDigits.length !== 10) {
    errors.push({ field: 'phone', code: 'INVALID_PHONE', message: 'Phone must be a 10-digit Indian mobile number.' });
  }
  // houseNumber / building / floor / area are optional (new customer form folds them into Line 1 / 2).
  if (houseNumber && houseNumber.length > 80) {
    errors.push({ field: 'houseNumber', code: 'TOO_LONG', message: 'House / flat number is too long.' });
  }
  if (building && building.length > 150) {
    errors.push({ field: 'building', code: 'TOO_LONG', message: 'Building name is too long.' });
  }
  if (floor && floor.length > 80) {
    errors.push({ field: 'floor', code: 'TOO_LONG', message: 'Floor details are too long.' });
  }
  if (area && area.length > 120) {
    errors.push({ field: 'area', code: 'TOO_LONG', message: 'Area / locality is too long.' });
  }
  if (landmark && landmark.length > 150) {
    errors.push({ field: 'landmark', code: 'TOO_LONG', message: 'Landmark must be at most 150 characters.' });
  }
  if (!city) {
    errors.push({ field: 'city', code: 'REQUIRED', message: 'City is required.' });
  }
  if (!state) {
    errors.push({ field: 'state', code: 'REQUIRED', message: 'State is required.' });
  }
  if (!postalCode) {
    errors.push({ field: 'postalCode', code: 'REQUIRED', message: 'Postal code is required.' });
  } else if (!/^\d{6}$/.test(postalCode)) {
    errors.push({ field: 'postalCode', code: 'INVALID_PINCODE', message: 'Postal code must be exactly 6 digits.' });
  }

  const street = validateStreetLines(prefilled.addressLine1, prefilled.addressLine2);
  if (!street.ok) {
    const streetField =
      street.code === 'ADDRESS_LINE2_REQUIRED' ||
      street.code === 'ADDRESS_LINE2_TOO_SHORT' ||
      street.code === 'ADDRESS_LINE2_TOO_LONG'
        ? 'addressLine2'
        : 'addressLine1';
    errors.push({ field: streetField, code: street.code, message: street.message });
  }

  // Courier combined street (Shiprocket / Shipmozo) — only if base street fields parsed OK
  if (
    street.ok &&
    !errors.some(
      (e) =>
        e.field === 'addressLine1' ||
        e.field === 'addressLine2' ||
        e.field === 'landmark' ||
        e.field === 'houseNumber' ||
        e.field === 'area'
    )
  ) {
    const courier = validateCourierComposedStreet({
      houseNumber,
      building,
      floor,
      addressLine1: street.line1,
      addressLine2: street.line2,
      area,
      landmark
    });
    if (!courier.ok) {
      errors.push({
        field: 'addressLine1',
        code: courier.code,
        message: courier.message
      });
    }
  }

  if (errors.length) {
    return {
      ok: false,
      code: 'ADDRESS_VALIDATION_FAILED',
      message: errors[0].message,
      errors
    };
  }

  return {
    ok: true,
    data: {
      fullName,
      phone: phoneDigits,
      houseNumber,
      building,
      floor,
      area,
      landmark,
      addressLine1: street.line1,
      addressLine2: street.line2,
      city,
      state,
      postalCode,
      country
    }
  };
}

/** Updates that only toggle meta — full street validation not required (legacy rows may still set default). */
const ADDRESS_META_ONLY_KEYS = new Set([
  'isDefault',
  'isGift',
  'addressType',
  'deliveryInstructions'
]);

/**
 * @param {string[]} keys — Object.keys(req.body)
 * @returns {boolean} whether to run validatePhysicalAddressForSave on merged address
 */
function shouldRunFullAddressValidation(keys) {
  const filtered = keys.filter((k) => k !== 'id');
  if (filtered.length === 0) return false;
  return filtered.some((k) => !ADDRESS_META_ONLY_KEYS.has(k));
}

module.exports = {
  MIN_ADDRESS_LINE1_LEN,
  MIN_ADDRESS_LINE_FIELD_LEN,
  MIN_COMBINED_ADDRESS_LINES_LEN,
  MAX_ADDRESS_LINE_LEN,
  MIN_COMBINED_STREET_CHARS,
  MAX_COURIER_COMBINED_STREET_CHARS,
  MAX_FULL_NAME_LEN,
  MAX_FULL_NAME_WORDS,
  MAX_COURIER_CONSIGNEE_NAME_LEN,
  LEGACY_OPTIONAL_ADDRESS_FIELDS,
  buildCourierStreetLines,
  validateCourierComposedStreet,
  validateStreetLines,
  applyAddressLine2PrefillFromArea,
  stripEmptyLegacyAddressFields,
  validatePersonFullName,
  validatePhysicalAddressForSave,
  shouldRunFullAddressValidation,
  sanitizeCourierConsigneeName,
  ADDRESS_META_ONLY_KEYS
};
