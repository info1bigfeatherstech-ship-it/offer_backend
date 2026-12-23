/**
 * Pure helpers for resolving the current live Shiprocket forward order.
 * Channel-id orders/show is unreliable on this account; list + numeric show is the source of truth.
 */

const CANCEL_STATUS_CODES = new Set([5, 8, 16, 45, 46, 47]);

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function isNumericShiprocketOrderId(value) {
  return /^\d+$/.test(trimStr(value));
}

function readForwardOrderIdentity(raw) {
  const root = raw && typeof raw === 'object' ? raw : {};
  const nested = root.data && typeof root.data === 'object' && !Array.isArray(root.data) ? root.data : {};
  return {
    channelOrderId: trimStr(
      root.channel_order_id || root.channelOrderId || nested.channel_order_id || nested.channelOrderId
    ),
    shiprocketOrderId: trimStr(root.id || root.order_id || nested.id || nested.order_id),
    status: trimStr(root.status || nested.status),
    statusCode: Number(root.status_code ?? nested.status_code)
  };
}

function channelOrderIdsMatch(expected, actual) {
  const want = trimStr(expected);
  const got = trimStr(actual);
  if (!want || !got) return false;
  return want === got;
}

function showPayloadMatchesChannel(raw, channelOrderId) {
  const channel = trimStr(channelOrderId);
  if (!channel) return true;
  const identity = readForwardOrderIdentity(raw);
  if (!identity.channelOrderId) return true;
  return channelOrderIdsMatch(channel, identity.channelOrderId);
}

function isCancelledForwardOrder(row) {
  if (!row || typeof row !== 'object') return false;
  const code = Number(row.status_code ?? row.statusCode);
  if (Number.isFinite(code) && CANCEL_STATUS_CODES.has(code)) return true;
  const status = trimStr(row.status || row.providerStatus).toLowerCase();
  return /\bcancel+ed\b/.test(status);
}

function listRowsFromOrdersPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.data)) return payload.data.filter((row) => row && typeof row === 'object');
  if (Array.isArray(payload)) return payload.filter((row) => row && typeof row === 'object');
  return [];
}

function exactChannelRows(rows, channelOrderId) {
  const channel = trimStr(channelOrderId);
  if (!channel) return [];
  return (Array.isArray(rows) ? rows : []).filter((row) =>
    channelOrderIdsMatch(channel, row.channel_order_id || row.channelOrderId)
  );
}

/**
 * Choose the current Shiprocket order for a channel id.
 * Prefer a live (non-cancelled) row. Keep a cancelled row only when no live recreate exists.
 * If the stored numeric id is still in the preferred set, keep it for stability.
 */
function pickCurrentForwardOrderRow(rows, { channelOrderId, storedShiprocketOrderId } = {}) {
  const matches = exactChannelRows(rows, channelOrderId);
  if (!matches.length) return null;

  const live = matches.filter((row) => !isCancelledForwardOrder(row));
  const pool = live.length ? live : matches;
  const stored = trimStr(storedShiprocketOrderId);
  if (stored) {
    const storedRow = pool.find((row) => trimStr(row.id || row.order_id) === stored);
    if (storedRow) return storedRow;
  }

  return pool.slice().sort((a, b) => {
    const aId = Number(a.id || a.order_id) || 0;
    const bId = Number(b.id || b.order_id) || 0;
    return bId - aId;
  })[0];
}

function readListRowOrderId(row) {
  if (!row || typeof row !== 'object') return '';
  const id = trimStr(row.id || row.order_id);
  return isNumericShiprocketOrderId(id) ? id : '';
}

module.exports = {
  CANCEL_STATUS_CODES,
  isNumericShiprocketOrderId,
  readForwardOrderIdentity,
  channelOrderIdsMatch,
  showPayloadMatchesChannel,
  isCancelledForwardOrder,
  listRowsFromOrdersPayload,
  exactChannelRows,
  pickCurrentForwardOrderRow,
  readListRowOrderId
};
