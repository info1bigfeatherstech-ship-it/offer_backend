/**
 * Address courier street length — unit checks.
 * Run: node scripts/test-address-validation.js
 */
const assert = require('assert');
const {
  buildCourierStreetLines,
  validateCourierComposedStreet,
  validatePhysicalAddressForSave,
  sanitizeCourierConsigneeName,
  MAX_COURIER_COMBINED_STREET_CHARS,
  MAX_FULL_NAME_LEN,
  MAX_COURIER_CONSIGNEE_NAME_LEN
} = require('../utils/addressValidation');

function testComposeMatchesShiprocketShape() {
  const built = buildCourierStreetLines({
    houseNumber: 'Plot No 33, Shree Housing Society,Green Feld, Opposite Shivas Residency',
    building: 'Shivneri',
    floor: 'Behind Pratiksha Appartment,Zingabai Takali Nagpur',
    addressLine1: 'Godhani Road',
    addressLine2: '',
    area: 'Mankapur (Nagpur)',
    landmark: 'Opposite Shivas Residence and Behind Pratiksha Appartment'
  });
  assert.ok(built.line1.includes('Plot No 33'));
  assert.ok(built.line1.includes('Godhani Road'));
  assert.ok(built.line2.includes('Mankapur'));
  assert.strictEqual(built.combinedLength, built.line1.length + built.line2.length);
  assert.ok(
    built.combinedLength > MAX_COURIER_COMBINED_STREET_CHARS,
    `sample long address should exceed 190 (got ${built.combinedLength})`
  );
  const check = validateCourierComposedStreet({
    houseNumber: 'Plot No 33, Shree Housing Society,Green Feld, Opposite Shivas Residency',
    building: 'Shivneri',
    floor: 'Behind Pratiksha Appartment,Zingabai Takali Nagpur',
    addressLine1: 'Godhani Road',
    addressLine2: '',
    area: 'Mankapur (Nagpur)',
    landmark: 'Opposite Shivas Residence and Behind Pratiksha Appartment'
  });
  assert.strictEqual(check.ok, false);
  assert.strictEqual(check.code, 'COURIER_ADDRESS_TOO_LONG');
}

function testRejectLongAddressOnSave() {
  const res = validatePhysicalAddressForSave({
    fullName: 'Test User',
    phone: '9876543210',
    houseNumber: 'Plot No 33, Shree Housing Society, Green Feld',
    building: 'Shivneri',
    floor: 'Behind Pratiksha Appartment, Zingabai Takali Nagpur',
    addressLine1: 'Opposite Shivas Residency Godhani Road details here',
    addressLine2: 'extra line two content for length',
    area: 'Mankapur (Nagpur)',
    landmark: 'Opposite Shivas Residence and Behind Pratiksha Appartment',
    city: 'Nagpur',
    state: 'Maharashtra',
    postalCode: '440030',
    country: 'India'
  });
  assert.strictEqual(res.ok, false);
  assert.ok(
    res.errors.some((e) => e.code === 'COURIER_ADDRESS_TOO_LONG'),
    'expected COURIER_ADDRESS_TOO_LONG'
  );
}

function testAcceptReasonableAddress() {
  const res = validatePhysicalAddressForSave({
    fullName: 'Test User',
    phone: '9876543210',
    houseNumber: '42B',
    building: 'Sunrise',
    floor: '4',
    addressLine1: 'MG Road near metro station',
    addressLine2: 'Wing A',
    area: 'Andheri East',
    landmark: 'Near City Mall',
    city: 'Mumbai',
    state: 'Maharashtra',
    postalCode: '400069',
    country: 'India'
  });
  assert.strictEqual(res.ok, true, res.message);
  const courier = validateCourierComposedStreet(res.data);
  assert.strictEqual(courier.ok, true);
  assert.ok(courier.combinedLength <= MAX_COURIER_COMBINED_STREET_CHARS);
}

function testFullNameShipmozoCap() {
  assert.strictEqual(MAX_FULL_NAME_LEN, 50);
  assert.strictEqual(MAX_COURIER_CONSIGNEE_NAME_LEN, 50);

  const tooLong = validatePhysicalAddressForSave({
    fullName: 'A'.repeat(51),
    phone: '9876543210',
    houseNumber: '42B',
    building: 'Sunrise',
    floor: '4',
    addressLine1: 'MG Road near metro station',
    addressLine2: 'Wing A',
    area: 'Andheri East',
    landmark: 'Near City Mall',
    city: 'Mumbai',
    state: 'Maharashtra',
    postalCode: '400069',
    country: 'India'
  });
  assert.strictEqual(tooLong.ok, false);
  assert.ok(
    tooLong.errors.some((e) => e.code === 'FULL_NAME_TOO_LONG'),
    'expected FULL_NAME_TOO_LONG'
  );

  const atLimit = validatePhysicalAddressForSave({
    fullName: 'A'.repeat(50),
    phone: '9876543210',
    houseNumber: '42B',
    building: 'Sunrise',
    floor: '4',
    addressLine1: 'MG Road near metro station',
    addressLine2: 'Wing A',
    area: 'Andheri East',
    landmark: 'Near City Mall',
    city: 'Mumbai',
    state: 'Maharashtra',
    postalCode: '400069',
    country: 'India'
  });
  assert.strictEqual(atLimit.ok, true, atLimit.message);

  const sanitized = sanitizeCourierConsigneeName(
    'Davichand Sharma C/O Rajesh Thakkar Mathur Building 8 B Ground Floor New Owners'
  );
  assert.strictEqual(sanitized.length, 50);
  assert.strictEqual(sanitizeCourierConsigneeName('Davichand Sharma'), 'Davichand Sharma');
}

function baseAddr(overrides = {}) {
  return {
    fullName: 'Test User',
    phone: '9876543210',
    houseNumber: '42B',
    building: 'Sunrise',
    floor: '4',
    addressLine1: 'MG Road near metro station',
    addressLine2: 'Wing A',
    area: 'Andheri East',
    landmark: 'Near City Mall',
    city: 'Mumbai',
    state: 'Maharashtra',
    postalCode: '400069',
    country: 'India',
    ...overrides
  };
}

function testFullNamePersonRules() {
  const { validatePersonFullName, MAX_FULL_NAME_WORDS } = require('../utils/addressValidation');
  assert.strictEqual(MAX_FULL_NAME_WORDS, 3);

  assert.strictEqual(validatePersonFullName('Ravi').ok, true);
  assert.strictEqual(validatePersonFullName('Ravi Kumar').ok, true);
  assert.strictEqual(validatePersonFullName('Ravi Kumar Sharma').ok, true);

  const four = validatePersonFullName('Ravi Kumar Sharma Ji');
  assert.strictEqual(four.ok, false);
  assert.strictEqual(four.code, 'FULL_NAME_TOO_MANY_WORDS');

  const digits = validatePersonFullName('Ravi123');
  assert.strictEqual(digits.ok, false);
  assert.strictEqual(digits.code, 'FULL_NAME_INVALID_CHARS');

  const special = validatePersonFullName('Ravi@Kumar');
  assert.strictEqual(special.ok, false);
  assert.strictEqual(special.code, 'FULL_NAME_INVALID_CHARS');

  const saveBad = validatePhysicalAddressForSave(baseAddr({ fullName: 'Ravi Kumar Sharma Extra' }));
  assert.strictEqual(saveBad.ok, false);
  assert.ok(saveBad.errors.some((e) => e.code === 'FULL_NAME_TOO_MANY_WORDS'));

  const saveOk = validatePhysicalAddressForSave(baseAddr({ fullName: '  Ravi   Kumar  ' }));
  assert.strictEqual(saveOk.ok, true, saveOk.message);
  assert.strictEqual(saveOk.data.fullName, 'Ravi Kumar');
}

function testNewCustomerFormWithoutLegacyFields() {
  const res = validatePhysicalAddressForSave({
    fullName: 'Ravi Kumar',
    phone: '9876543210',
    houseNumber: '',
    building: '',
    floor: '',
    area: '',
    addressLine1: '12A Tower 5',
    addressLine2: 'Vinod Puri Vijay Enclave',
    landmark: 'Near Metro',
    city: 'South West Delhi',
    state: 'Delhi',
    postalCode: '110045',
    country: 'India'
  });
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(res.data.houseNumber, '');
  assert.strictEqual(res.data.area, '');
  assert.strictEqual(res.data.addressLine1, '12A Tower 5');
  assert.strictEqual(res.data.addressLine2, 'Vinod Puri Vijay Enclave');
}

function testAddressLine2RequiredSystemWide() {
  const missing = validatePhysicalAddressForSave(
    baseAddr({ addressLine2: '', area: '' })
  );
  assert.strictEqual(missing.ok, false);
  assert.ok(
    missing.errors.some((e) => e.code === 'ADDRESS_LINE2_REQUIRED'),
    'expected ADDRESS_LINE2_REQUIRED when line2 and area both empty'
  );
}

function testAreaPrefillsAddressLine2() {
  const res = validatePhysicalAddressForSave(
    baseAddr({ addressLine2: '', area: 'Andheri East' })
  );
  assert.strictEqual(res.ok, true, res.message);
  assert.strictEqual(res.data.addressLine2, 'Andheri East');
}

function testStripEmptyLegacyAddressFields() {
  const { stripEmptyLegacyAddressFields } = require('../utils/addressValidation');
  const updates = {
    city: 'Mumbai',
    houseNumber: '',
    area: null,
    building: '  ',
    floor: '4',
    addressLine2: 'MG Road'
  };
  stripEmptyLegacyAddressFields(updates);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(updates, 'houseNumber'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(updates, 'area'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(updates, 'building'), false);
  assert.strictEqual(updates.floor, '4');
  assert.strictEqual(updates.city, 'Mumbai');
}

function run() {
  testComposeMatchesShiprocketShape();
  testRejectLongAddressOnSave();
  testAcceptReasonableAddress();
  testFullNameShipmozoCap();
  testFullNamePersonRules();
  testNewCustomerFormWithoutLegacyFields();
  testAddressLine2RequiredSystemWide();
  testAreaPrefillsAddressLine2();
  testStripEmptyLegacyAddressFields();
  console.log('All address validation tests passed.');
}

run();
