/**
 * Pure helpers for Shiprocket / local address intelligence (no Shiprocket client import).
 */

const CATEGORY_LABELS = Object.freeze({
  valid: 'Valid Address',
  ambiguous: 'Ambiguous Address',
  junk: 'Junk Address',
  needs_review: 'Needs Review'
});

/**
 * Normalize Shiprocket address_score (0–1 or 0–100) → 0–100 integer percent.
 * @param {unknown} raw
 * @returns {number|null}
 */
function normalizeScorePercent(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const cleaned = typeof raw === 'string' ? raw.replace(/%/g, '').trim() : raw;
  if (cleaned === '') return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n <= 1) return Math.round(n * 100);
  if (n <= 100) return Math.round(n);
  return 100;
}

/**
 * @param {string|null|undefined} raw
 * @param {number|null} scorePercent
 */
function normalizeCategory(raw, scorePercent) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s.includes('junk') || s.includes('invalid')) return 'junk';
  if (s.includes('ambiguous') || s.includes('partial')) return 'ambiguous';
  if (s.includes('valid') || s.includes('good')) return 'valid';
  if (s.includes('review')) return 'needs_review';
  if (scorePercent == null) return 'needs_review';
  if (scorePercent >= 80) return 'valid';
  if (scorePercent >= 50) return 'ambiguous';
  return 'junk';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function parseObjectish(value) {
  const obj = asObject(value);
  if (obj) return obj;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s.startsWith('{')) return null;
  try {
    return asObject(JSON.parse(s));
  } catch (_) {
    return null;
  }
}

function pushCandidate(list, value) {
  const obj = asObject(value);
  if (obj) list.push(obj);
}

function pushObjectOrArray(list, value) {
  if (Array.isArray(value)) {
    for (const row of value) pushCandidate(list, row);
    return;
  }
  pushCandidate(list, value);
}

function pushShipments(list, shipments) {
  pushObjectOrArray(list, shipments);
}

function pushExtraInfo(list, value) {
  const obj = asObject(value);
  if (!obj) return;
  const extra = parseObjectish(obj.extra_info ?? obj.extraInfo);
  if (extra) list.push(extra);
}

function firstPresent(candidates, keys) {
  for (const candidate of candidates) {
    for (const key of keys) {
      const value = candidate[key];
      if (value !== undefined && value !== null && value !== '') return value;
    }
  }
  return null;
}

/**
 * Extract address intelligence fields from Shiprocket orders/show root.
 * Looks at the order root, nested `data`, shipment objects, and `extra_info`
 * because live payloads are not always shaped the same way.
 * @param {object} root
 */
function extractAddressIntelligenceFromShowRoot(root) {
  if (!root || typeof root !== 'object') return null;

  const bases = [];
  pushCandidate(bases, root);
  pushObjectOrArray(bases, root.data);
  pushCandidate(bases, root.order);
  if (asObject(root.data)) {
    pushCandidate(bases, root.data.order);
    pushShipments(bases, root.data.shipments);
  }
  if (Array.isArray(root.data)) {
    for (const row of root.data) {
      const obj = asObject(row);
      if (!obj) continue;
      pushCandidate(bases, obj.order);
      pushShipments(bases, obj.shipments);
    }
  }
  pushShipments(bases, root.shipments);

  const candidates = [];
  for (const base of bases) {
    candidates.push(base);
    pushExtraInfo(candidates, base);
  }

  return {
    address_score: firstPresent(candidates, ['address_score', 'addressScore']),
    address_category: firstPresent(candidates, ['address_category', 'addressCategory']),
    address_risk: firstPresent(candidates, ['address_risk', 'addressRisk']),
    rto_risk: firstPresent(candidates, ['rto_risk', 'rtoRisk'])
  };
}

module.exports = {
  CATEGORY_LABELS,
  normalizeScorePercent,
  normalizeCategory,
  extractAddressIntelligenceFromShowRoot
};
