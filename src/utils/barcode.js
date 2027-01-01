/**
 * Barcode format detection, GS1 check-digit validation, and QR product identifier extraction.
 */

function computeGS1CheckDigit(digitsWithoutCheck) {
  let sum = 0;
  const len = digitsWithoutCheck.length;
  for (let i = 0; i < len; i++) {
    const digit = parseInt(digitsWithoutCheck[len - 1 - i], 10);
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

function isValidEAN13(code) {
  if (!/^\d{13}$/.test(code)) return false;
  const expected = computeGS1CheckDigit(code.slice(0, 12));
  return expected === parseInt(code[12], 10);
}

function isValidEAN8(code) {
  if (!/^\d{8}$/.test(code)) return false;
  const expected = computeGS1CheckDigit(code.slice(0, 7));
  return expected === parseInt(code[7], 10);
}

function isValidUPCA(code) {
  if (!/^\d{12}$/.test(code)) return false;
  const expected = computeGS1CheckDigit(code.slice(0, 11));
  return expected === parseInt(code[11], 10);
}

function expandUPCEtoUPCA(upce) {
  if (!/^\d{8}$/.test(upce)) return null;
  const numSys = upce[0];
  if (numSys !== '0' && numSys !== '1') return null;
  const d1 = upce[1], d2 = upce[2], d3 = upce[3], d4 = upce[4], d5 = upce[5], d6 = upce[6];
  const check = upce[7];
  let mfg = '';
  let item = '';
  if (d6 === '0' || d6 === '1' || d6 === '2') {
    mfg = d1 + d2 + d6 + '00';
    item = '00' + d3 + d4 + d5;
  } else if (d6 === '3') {
    mfg = d1 + d2 + d3 + '00';
    item = '000' + d4 + d5;
  } else if (d6 === '4') {
    mfg = d1 + d2 + d3 + d4 + '0';
    item = '0000' + d5;
  } else {
    mfg = d1 + d2 + d3 + d4 + d5;
    item = '0000' + d6;
  }
  return numSys + mfg + item + check;
}

function isValidUPCE(code) {
  if (!/^\d{8}$/.test(code)) return false;
  const expanded = expandUPCEtoUPCA(code);
  if (!expanded) return false;
  return isValidUPCA(expanded);
}

function isValidCode128(code) {
  // Code 128 supports printable ASCII characters, typically 3 to 48 chars for retail SKUs
  return /^[\x20-\x7E]{3,48}$/.test(code);
}

function isValidCode39(code) {
  return /^[0-9A-Z\-. $/+%]{3,40}$/.test(code);
}

function extractProductIdentifierFromQR(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  // 1. Direct GTIN digits inside QR
  if (/^\d{8}$|^\d{12,14}$/.test(trimmed)) {
    return trimmed;
  }

  // 2. JSON payload with barcode/gtin/sku
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const id = parsed.barcode || parsed.gtin || parsed.ean || parsed.upc || parsed.sku;
      if (id) return String(id).trim();
    } catch (_) {
      return null;
    }
  }

  // 3. GS1 Digital Link or URL with product query params
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const paramId = url.searchParams.get('barcode') || url.searchParams.get('gtin') || url.searchParams.get('ean') || url.searchParams.get('sku');
      if (paramId) return paramId.trim();
      const gs1Match = url.pathname.match(/\/01\/(\d{8,14})/);
      if (gs1Match) return gs1Match[1];
    } catch (_) {
      return null;
    }
  }

  // 4. GS1 AI (01) prefix
  const aiMatch = trimmed.match(/^\(?01\)?(\d{12,14})/);
  if (aiMatch) return aiMatch[1];

  return null;
}

function validateAndNormalizeBarcode(rawInput, hintedFormat = null) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { valid: false, error: 'Barcode cannot be empty.' };
  }

  // Handle QR code extraction if hinted or if payload looks like URL/JSON/GS1
  if (hintedFormat === 'QR_CODE' || /^https?:\/\//i.test(raw) || raw.startsWith('{')) {
    const extracted = extractProductIdentifierFromQR(raw);
    if (!extracted) {
      return {
        valid: false,
        format: 'QR_CODE',
        error: 'QR code does not contain a supported product identifier or lookup reference.',
      };
    }
    return validateAndNormalizeBarcode(extracted, null);
  }

  // Numeric retail barcodes
  if (/^\d+$/.test(raw)) {
    if (raw.length === 13) {
      if (!isValidEAN13(raw)) {
        return { valid: false, barcode: raw, format: 'EAN_13', error: 'Invalid EAN-13 checksum.' };
      }
      return { valid: true, barcode: raw, format: 'EAN_13' };
    }
    if (raw.length === 12) {
      if (!isValidUPCA(raw)) {
        return { valid: false, barcode: raw, format: 'UPC_A', error: 'Invalid UPC-A checksum.' };
      }
      return { valid: true, barcode: raw, format: 'UPC_A' };
    }
    if (raw.length === 8) {
      if (isValidEAN8(raw)) {
        return { valid: true, barcode: raw, format: 'EAN_8' };
      }
      if (isValidUPCE(raw)) {
        return { valid: true, barcode: raw, format: 'UPC_E' };
      }
      return { valid: false, barcode: raw, format: 'EAN_8', error: 'Invalid 8-digit EAN-8 / UPC-E checksum.' };
    }
    if (raw.length >= 3 && raw.length <= 48) {
      return { valid: true, barcode: raw, format: 'CODE_128' };
    }
    return { valid: false, barcode: raw, error: 'Unsupported numeric barcode length.' };
  }

  // Alphanumeric retail/internal SKUs
  if (isValidCode39(raw) && hintedFormat === 'CODE_39') {
    return { valid: true, barcode: raw, format: 'CODE_39' };
  }
  if (isValidCode128(raw)) {
    return { valid: true, barcode: raw, format: hintedFormat || 'CODE_128' };
  }

  return { valid: false, barcode: raw, error: 'Invalid barcode format. Supported: EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39, or Product QR.' };
}

module.exports = {
  validateAndNormalizeBarcode,
  isValidEAN13,
  isValidEAN8,
  isValidUPCA,
  isValidUPCE,
};
