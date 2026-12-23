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
  const n = Number(raw);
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

function pushCandidate(list, value) {
  const obj = asObject(value);
  if (obj) list.push(obj);
}

function pushShipments(list, shipments) {
  if (Array.isArray(shipments)) {
    for (const row of shipments) pushCandidate(list, row);
    return;
  }
  pushCandidate(list, shipments);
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
 * Looks at the order root, nested `data`, and shipment objects because
 * live payloads are not always shaped the same way.
 * @param {object} root
 */
function extractAddressIntelligenceFromShowRoot(root) {
  if (!root || typeof root !== 'object') return null;

  const candidates = [];
  pushCandidate(candidates, root);
  pushCandidate(candidates, root.data);
  pushCandidate(candidates, root.order);
  if (asObject(root.data)) {
    pushCandidate(candidates, root.data.order);
    pushShipments(candidates, root.data.shipments);
  }
  pushShipments(candidates, root.shipments);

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
