const test = require('node:test');
const assert = require('node:assert/strict');
const { validateAndNormalizeBarcode } = require('../src/utils/barcode');

test('accepts a valid EAN-13 barcode', () => {
  assert.deepEqual(validateAndNormalizeBarcode('4006381333931'), {
    valid: true,
    barcode: '4006381333931',
    format: 'EAN_13',
  });
});

test('accepts valid EAN-8 and UPC-A barcodes', () => {
  assert.equal(validateAndNormalizeBarcode('96385074').format, 'EAN_8');
  assert.equal(validateAndNormalizeBarcode('036000291452').format, 'UPC_A');
});

test('rejects an EAN-13 barcode with an invalid check digit', () => {
  const result = validateAndNormalizeBarcode('4006381333932');
  assert.equal(result.valid, false);
  assert.equal(result.format, 'EAN_13');
  assert.match(result.error, /checksum/i);
});

test('extracts a product identifier from a QR JSON payload', () => {
  assert.deepEqual(validateAndNormalizeBarcode('{"gtin":"4006381333931"}', 'QR_CODE'), {
    valid: true,
    barcode: '4006381333931',
    format: 'EAN_13',
  });
});

test('accepts supported Code 128 internal identifiers', () => {
  assert.deepEqual(validateAndNormalizeBarcode('AKS-123'), {
    valid: true,
    barcode: 'AKS-123',
    format: 'CODE_128',
  });
});

test('rejects empty and unsupported barcode values', () => {
  assert.equal(validateAndNormalizeBarcode('').valid, false);
  assert.equal(validateAndNormalizeBarcode('12').valid, false);
});
