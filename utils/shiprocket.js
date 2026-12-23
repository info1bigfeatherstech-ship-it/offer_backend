/**
 * Shiprocket v2 API integration + safe mock fallback.
 * Serviceability drives server-side delivery fee (never trust client).
 */

const axios = require('axios');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const logger = require('./logger');
const pickupCalendarUtil = require('./shiprocketPickupCalendar');
const { sanitizeCourierConsigneeName } = require('./addressValidation');
const {
  isNumericShiprocketOrderId,
  readForwardOrderIdentity,
  showPayloadMatchesChannel,
  isCancelledForwardOrder,
  listRowsFromOrdersPayload,
  pickCurrentForwardOrderRow,
  readListRowOrderId
} = require('./shiprocketForwardOrderResolve');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(err) {
  const raw = err?.response?.headers?.['retry-after'] ?? err?.response?.headers?.['Retry-After'];
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(5000, Math.round(seconds * 1000));
  }
  return 800;
}

const DEFAULT_BASE = 'https://apiv2.shiprocket.in/v1';
const PICKUP_PREFS_CACHE_MS = 60 * 60 * 1000;

const roundMoney2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

class ShiprocketService {
  constructor() {
    this.baseURL = String(process.env.SHIPROCKET_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
    this.token = null;
    this.tokenExpiry = 0;
    this.authPromise = null;
    this.enabled = String(process.env.SHIPROCKET_ENABLED || '').toLowerCase() === 'true';
    this.pickupPreferencesCache = { at: 0, preferences: null };
  }

  getConfiguredPickupLocationNickname() {
    return String(process.env.SHIPROCKET_PICKUP_LOCATION || process.env.PICKUP_LOCATION_NICKNAME || '').trim();
  }

  static decodeJwtExpMs(token) {
    try {
      const payloadPart = token.split('.')[1];
      if (!payloadPart) return 0;
      const payloadJson = Buffer.from(payloadPart, 'base64').toString('utf8');
      const payload = JSON.parse(payloadJson);
      if (!payload.exp) return 0;
      return Number(payload.exp) * 1000;
    } catch (_) {
      return 0;
    }
  }

  mockQuote(pincode, weightKg = 0.5) {
    const pc = String(pincode || '').replace(/\D/g, '').slice(0, 6);
    if (pc.length !== 6) {
      return {
        isDeliverable: false,
        deliveryCharges: 0,
        estimatedDays: null,
        courierName: null,
        message: 'Invalid pincode',
        mock: true
      };
    }
    const w = Math.max(0.05, Number(weightKg) || 0.5);
    const base = 40 + Math.min(120, Math.round(w * 18));
    return {
      isDeliverable: true,
      deliveryCharges: base,
      freightInr: base,
      codFeeInr: 0,
      estimatedDays: '3–5',
      courierName: 'Standard (mock)',
      message: 'Shiprocket disabled — using internal mock tariff',
      mock: true
    };
  }

  async getAuthToken({ forceRefresh = false } = {}) {
    if (!this.enabled) return null;
    const expiryBufferMs = 30 * 1000;
    if (!forceRefresh && this.token && this.tokenExpiry > Date.now() + expiryBufferMs) {
      return this.token;
    }

    if (this.authPromise) {
      return this.authPromise;
    }

    const email = String(process.env.SHIPROCKET_EMAIL || '').trim();
    const password = String(process.env.SHIPROCKET_PASSWORD || '').trim();
    if (!email || !password) {
      logger.warn('[Shiprocket] Missing SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD');
      return null;
    }

    this.authPromise = (async () => {
      try {
        const { data } = await axios.post(
          `${this.baseURL}/external/auth/login`,
          { email, password },
          { timeout: 15000 }
        );

        const token = data?.token || null;
        if (!token) {
          this.token = null;
          this.tokenExpiry = 0;
          logger.error('[Shiprocket] auth failed: token missing in login response');
          return null;
        }

        this.token = token;
        const ttlSec = Number(data?.expires_in) || 0;
        const jwtExpiryMs = ShiprocketService.decodeJwtExpMs(token);
        const expiryFromTtl = ttlSec > 0 ? Date.now() + ttlSec * 1000 : 0;
        this.tokenExpiry = Math.max(expiryFromTtl, jwtExpiryMs, Date.now() + 24 * 60 * 60 * 1000);
        return this.token;
      } catch (err) {
        this.token = null;
        this.tokenExpiry = 0;
        logger.error('[Shiprocket] auth failed:', err.response?.data || err.message);
        return null;
      } finally {
        this.authPromise = null;
      }
    })();

    return this.authPromise;
  }

  async requestWithAuth(config, { retryOn401 = true, retryOn429 = true } = {}) {
    const token = await this.getAuthToken();
    if (!token) return null;

    try {
      const { data } = await axios({
        ...config,
        timeout: config.timeout || 20000,
        headers: {
          ...(config.headers || {}),
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      return data;
    } catch (err) {
      const status = err?.response?.status;
      if (retryOn401 && status === 401) {
        const refreshedToken = await this.getAuthToken({ forceRefresh: true });
        if (!refreshedToken) {
          return null;
        }
        const { data } = await axios({
          ...config,
          timeout: config.timeout || 20000,
          headers: {
            ...(config.headers || {}),
            Authorization: `Bearer ${refreshedToken}`,
            'Content-Type': 'application/json'
          }
        });
        return data;
      }
      if (retryOn429 && status === 429) {
        await sleep(retryAfterMs(err));
        return this.requestWithAuth(config, { retryOn401, retryOn429: false });
      }
      throw err;
    }
  }

  /**
   * Split Shiprocket courier quote into forward freight vs COD collection fee.
   * `rate` is often freight+COD when COD is enabled; customer totals keep using deliveryCharges (= rate).
   * @param {object|null|undefined} courier
   * @param {number} [fallbackTotal]
   * @returns {{ deliveryCharges: number, freightInr: number, codFeeInr: number }}
   */
  static extractShippingChargeSplit(courier, fallbackTotal = 0) {
    try {
      const rate = roundMoney2(
        Number(courier?.rate ?? courier?.total_rate ?? fallbackTotal) || 0
      );
      const freightRaw = Number(
        courier?.freight_charge ?? courier?.freight_charges ?? courier?.freight ?? NaN
      );
      const codRaw = Number(
        courier?.cod_charges ?? courier?.cod_charge ?? courier?.cod_fee ?? NaN
      );

      if (Number.isFinite(freightRaw) && freightRaw >= 0 && Number.isFinite(codRaw) && codRaw >= 0) {
        const freightInr = roundMoney2(freightRaw);
        const codFeeInr = roundMoney2(codRaw);
        const deliveryCharges =
          rate > 0.005 ? rate : roundMoney2(freightInr + codFeeInr);
        return { deliveryCharges, freightInr, codFeeInr };
      }

      if (Number.isFinite(freightRaw) && freightRaw >= 0 && rate > freightRaw + 0.005) {
        return {
          deliveryCharges: rate,
          freightInr: roundMoney2(freightRaw),
          codFeeInr: roundMoney2(rate - freightRaw)
        };
      }

      if (Number.isFinite(codRaw) && codRaw >= 0.01 && rate > codRaw + 0.005) {
        return {
          deliveryCharges: rate,
          freightInr: roundMoney2(rate - codRaw),
          codFeeInr: roundMoney2(codRaw)
        };
      }

      return {
        deliveryCharges: Math.max(0, rate),
        freightInr: Math.max(0, rate),
        codFeeInr: 0
      };
    } catch {
      const rate = roundMoney2(Number(fallbackTotal) || 0);
      return { deliveryCharges: rate, freightInr: rate, codFeeInr: 0 };
    }
  }

  /**
   * Best-effort extract of forward freight + COD fee from Shiprocket JSON (admin RTO backfill only).
   * @param {object|null|undefined} payload
   * @returns {{ freightInr: number|null, codFeeInr: number|null }}
   */
  static extractDeliveryChargeSplitFromPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') {
        return { freightInr: null, codFeeInr: null };
      }

      const pickMoney = (v) => {
        if (v == null || v === '') return null;
        if (typeof v === 'object' && !Array.isArray(v)) {
          return pickMoney(v.amount ?? v.value ?? v.charge ?? v.charges);
        }
        const n = Number(String(v).replace(/,/g, '').replace(/[^\d.-]/g, ''));
        if (!Number.isFinite(n) || n < 0) return null;
        return roundMoney2(n);
      };

      let freightInr = null;
      let codFeeInr = null;
      const queue = [payload];
      const seen = new Set();
      let steps = 0;
      while (queue.length && steps < 50) {
        steps += 1;
        const node = queue.shift();
        if (!node || typeof node !== 'object' || seen.has(node)) continue;
        seen.add(node);
        if (Array.isArray(node)) {
          for (const item of node.slice(0, 25)) {
            if (item && typeof item === 'object') queue.push(item);
          }
          continue;
        }
        for (const [key, val] of Object.entries(node)) {
          const lk = String(key || '')
            .toLowerCase()
            .replace(/[\s-]+/g, '_');
          if (
            freightInr == null &&
            /^(fwd_amount|forward_amount|freight_charge|freight_charges)$/.test(lk)
          ) {
            const m = pickMoney(val);
            if (m != null) freightInr = m;
          }
          if (codFeeInr == null && /^(cod_charges|cod_charge|cod_fee)$/.test(lk)) {
            const m = pickMoney(val);
            if (m != null) codFeeInr = m;
          }
          if (val && typeof val === 'object' && seen.size < 90) queue.push(val);
        }
        if (freightInr != null && codFeeInr != null) break;
      }
      return { freightInr, codFeeInr };
    } catch {
      return { freightInr: null, codFeeInr: null };
    }
  }

  /**
   * @param {string} deliveryPincode
   * @param {object} opts
   * @param {number} opts.weightKg
   * @param {number} opts.lengthCm
   * @param {number} opts.widthCm
   * @param {number} opts.heightCm
   * @param {number} [opts.codAmount] — declared COD value for serviceability
   */
  async checkDeliveryAvailability(deliveryPincode, opts = {}) {
    const pincode = String(deliveryPincode || '').replace(/\D/g, '').slice(0, 6);
    const weight = Math.max(0.05, Number(opts.weightKg) || 0.5);
    const length = Math.max(1, Number(opts.lengthCm) || 1);
    const breadth = Math.max(1, Number(opts.widthCm) || 1);
    const height = Math.max(1, Number(opts.heightCm) || 1);
    const codAmount = Math.max(0, Number(opts.codAmount) || 0);

    if (pincode.length !== 6) {
      return {
        isDeliverable: false,
        deliveryCharges: 0,
        estimatedDays: null,
        courierName: null,
        message: 'Valid 6-digit pincode required'
      };
    }

    if (!this.enabled) {
      return this.mockQuote(pincode, weight);
    }

    const pickupFromOpts = String(opts.pickupPincode || '')
      .replace(/\D/g, '')
      .slice(0, 6);
    const pickup =
      pickupFromOpts.length === 6
        ? pickupFromOpts
        : String(process.env.STORE_PINCODE || process.env.PICKUP_PINCODE || '560001')
            .replace(/\D/g, '')
            .slice(0, 6);

    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/courier/serviceability`,
        params: {
          pickup_postcode: pickup,
          delivery_postcode: pincode,
          weight,
          cod: codAmount > 0 ? 1 : 0,
          cod_amount: codAmount > 0 ? codAmount : undefined,
          length,
          breadth,
          height
        },
        timeout: 20000
      });
      if (!data) {
        // Auth flow failed or credentials missing; keep API stable via mock fallback.
        return this.mockQuote(pincode, weight);
      }

      const list = data?.data?.available_courier_companies || data?.data?.available_courier_list || [];
      if (!Array.isArray(list) || list.length === 0) {
        return {
          isDeliverable: false,
          deliveryCharges: 0,
          estimatedDays: null,
          courierName: null,
          message: 'No courier available for this route',
          mock: false
        };
      }

      const { filterActiveCouriers, pickCheapestActiveCourier } = require('../services/courierPolicy.service');
      const activeList = filterActiveCouriers(list);
      if (!activeList.length) {
        return {
          isDeliverable: false,
          deliveryCharges: 0,
          estimatedDays: null,
          courierName: null,
          message: 'No active courier available for this route (inactive couriers excluded)',
          mock: false
        };
      }

      const picked = pickCheapestActiveCourier(activeList, { codRequired: codAmount > 0 });
      if (!picked) {
        return {
          isDeliverable: false,
          deliveryCharges: 0,
          estimatedDays: null,
          courierName: null,
          message: 'No courier available for this route',
          mock: false
        };
      }
      const best = picked.courier;

      const split = ShiprocketService.extractShippingChargeSplit(best, Number(best.rate ?? best.freight_charge) || 0);
      const days =
        best.estimated_delivery_days != null
          ? String(best.estimated_delivery_days)
          : best.etd || '3–5';

      const companyId = picked.courierCompanyId;

      return {
        isDeliverable: true,
        deliveryCharges: Math.max(0, split.deliveryCharges),
        freightInr: Math.max(0, split.freightInr),
        codFeeInr: Math.max(0, split.codFeeInr),
        estimatedDays: days,
        courierName: picked.courierName,
        courierCompanyId: companyId,
        codAvailable:
          best.cod === 1 ||
          best.cod === true ||
          best.is_cod_available === 1 ||
          best.is_cod_available === true,
        message: 'Delivery available',
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] serviceability failed:', err.response?.data || err.message);
      return this.mockQuote(pincode, weight);
    }
  }

  async getDeliveryCharges(pincode, weightKg = 1, dimensionOpts = {}) {
    const r = await this.checkDeliveryAvailability(pincode, {
      weightKg,
      lengthCm: dimensionOpts.lengthCm,
      widthCm: dimensionOpts.widthCm,
      heightCm: dimensionOpts.heightCm,
      codAmount: dimensionOpts.codAmount
    });
    return {
      deliveryCharges: r.deliveryCharges,
      freightInr: r.freightInr != null ? r.freightInr : r.deliveryCharges,
      codFeeInr: Number(r.codFeeInr) || 0,
      isDeliverable: r.isDeliverable,
      estimatedDays: r.estimatedDays,
      courierName: r.courierName,
      courierCompanyId: r.courierCompanyId,
      codAvailable: r.codAvailable,
      message: r.message,
      mock: r.mock
    };
  }

  /**
   * Line items + package metrics for adhoc create and courier serviceability (shared).
   */
  async buildAdhocPayloadParts(order) {
    const { resolveShiprocketPackageMetrics } = require('./shippingWeightSnapshot');
    const snapMetrics = await resolveShiprocketPackageMetrics(order);

    const orderItems = [];
    for (const item of order.items || []) {
      let length = 1;
      let breadth = 1;
      let height = 1;
      let weight = 0.5;
      let name = 'Product';
      let sku = 'SKU';

      if (item.productId) {
        const pid = mongoose.Types.ObjectId.isValid(item.productId) ? item.productId : item.productId?._id;
        if (pid) {
          const product = await Product.findById(pid).lean();
          if (product) {
            name = product.name || name;
            const v = (product.variants || []).find((x) => String(x._id) === String(item.variantId));
            if (v?.sku) sku = v.sku;

            const { resolveVariantShipping } = require('./variantCatalogFields');
            const resolved = resolveVariantShipping(v, product);
            const dims = resolved?.dimensions || {};
            length = Number(dims.length) || length;
            breadth = Number(dims.width) || breadth;
            height = Number(dims.height) || height;
            weight = Number(resolved?.weight) || weight;
          }
        }
      }

      const variantKey = String(item.variantId);
      if (snapMetrics?.lineWeightByVariantId?.has(variantKey)) {
        weight = snapMetrics.lineWeightByVariantId.get(variantKey);
      }
      if (snapMetrics?.lineDimsByVariantId?.has(variantKey)) {
        const d = snapMetrics.lineDimsByVariantId.get(variantKey);
        length = Number(d?.length) || length;
        breadth = Number(d?.width) || breadth;
        height = Number(d?.height) || height;
      }

      const unit = Number(item.priceSnapshot?.sale ?? item.priceSnapshot?.base ?? 0);
      orderItems.push({
        name,
        sku,
        units: item.quantity,
        selling_price: unit,
        discount: 0,
        tax: item.gstRate != null ? item.gstRate : '',
        hsn: item.hsnCode || '',
        length,
        breadth,
        height,
        weight
      });
    }

    const addr = order.addressSnapshot || {};
    const totalWeight = snapMetrics
      ? snapMetrics.totalWeight
      : orderItems.reduce((s, it) => s + (Number(it.weight) || 0.5) * (Number(it.units) || 1), 0);
    const maxL = snapMetrics
      ? snapMetrics.maxL
      : Math.max(1, ...orderItems.map((i) => Number(i.length) || 0), 0);
    const maxB = snapMetrics
      ? snapMetrics.maxB
      : Math.max(1, ...orderItems.map((i) => Number(i.breadth) || 0), 0);
    const maxH = snapMetrics
      ? snapMetrics.maxH
      : Math.max(1, ...orderItems.map((i) => Number(i.height) || 0), 0);

    const payMethod = String(order.paymentInfo?.method || '').toLowerCase();
    const balanceViaCod = String(order.paymentInfo?.balanceCollectionMethod || 'online').toLowerCase() === 'cod';
    const splitAdv = String(order.paymentInfo?.splitMode || 'full').toLowerCase() === 'advance';
    const totalInr = roundMoney2(Number(order.totalAmount) || 0);
    const paidInr = roundMoney2(Number(order.amountPaidInr) || 0);
    let balanceDue = roundMoney2(Number(order.balanceDueInr) || 0);
    // Recompute unpaid when balanceDue missing/stale after OOS edits.
    if (!(balanceDue > 0.005) && paidInr > 0.005 && totalInr > 0.005) {
      balanceDue = roundMoney2(Math.max(0, totalInr - paidInr));
    }
    const unpaidInr = roundMoney2(Math.max(0, totalInr - paidInr));
    if (balanceDue > unpaidInr + 0.005) {
      balanceDue = unpaidInr;
    }

    let useCodAtDoor = false;
    let codCollect = 0;
    if (payMethod === 'cod') {
      // Pure COD — collect full order value at door.
      useCodAtDoor = true;
      codCollect = totalInr;
    } else if (payMethod === 'online' && balanceViaCod && splitAdv) {
      // Partial prepaid + COD balance: only COD when something remains after prepaid.
      // When prepaid covers (or exceeds) amended total → Prepaid (never full bill as COD).
      codCollect = roundMoney2(Math.max(0, balanceDue));
      useCodAtDoor = codCollect > 0.005;
    }

    const codAmountForQuote = useCodAtDoor
      ? payMethod === 'cod'
        ? totalInr
        : codCollect
      : 0;

    return {
      orderItems,
      addr,
      totalWeight: Math.max(0.05, totalWeight),
      maxL,
      maxB,
      maxH,
      useCodAtDoor,
      payMethod,
      balanceViaCod,
      splitAdv,
      codCollect,
      codAmountForQuote,
      unpaidInr,
      paidInr,
      totalInr
    };
  }

  /**
   * Resolve COD collect amount for partial prepaid + balance-on-delivery orders.
   * @returns {{ totalInr: number, paidInr: number, balanceDue: number, codCollect: number }}
   */
  static resolvePartialCodCollect(parts, order) {
    const totalInr = roundMoney2(Number(order?.totalAmount) || Number(parts?.totalInr) || 0);
    const paidInr = roundMoney2(Number(order?.amountPaidInr) || Number(parts?.paidInr) || 0);
    let balanceDue = roundMoney2(Number(order?.balanceDueInr) || 0);
    if (!(balanceDue > 0.005) && paidInr > 0.005 && totalInr > 0.005) {
      balanceDue = roundMoney2(Math.max(0, totalInr - paidInr));
    }
    const unpaidInr = roundMoney2(Math.max(0, totalInr - paidInr));
    if (balanceDue > unpaidInr + 0.005) {
      balanceDue = unpaidInr;
    }
    let codCollect = roundMoney2(Number(parts?.codCollect) || 0);
    if (!(codCollect > 0.005) && balanceDue > 0.005) {
      codCollect = balanceDue;
    }
    if (codCollect > unpaidInr + 0.005) {
      codCollect = unpaidInr;
    }
    return { totalInr, paidInr, balanceDue, codCollect, unpaidInr };
  }

  /**
   * Online advance already covers (amended) total — must ship as Prepaid, never COD of full bill.
   */
  static isAdvanceFullyCoveredNoCod(parts, order) {
    try {
      const payMethod = String(parts?.payMethod || order?.paymentInfo?.method || '').toLowerCase();
      if (payMethod !== 'online') return false;

      const balanceViaCod =
        parts?.balanceViaCod === true ||
        String(order?.paymentInfo?.balanceCollectionMethod || '').toLowerCase() === 'cod';
      if (!balanceViaCod) return false;

      const { totalInr, paidInr, codCollect } = ShiprocketService.resolvePartialCodCollect(parts, order);
      if (!(paidInr > 0.005)) return false;
      if (paidInr + 0.005 >= totalInr) return true;
      return !(codCollect > 0.005);
    } catch (_) {
      return false;
    }
  }

  /**
   * True when online advance was paid and remaining balance is collected as COD at delivery.
   */
  static isPartialCodBalanceShipment(parts, order) {
    const payMethod = String(parts?.payMethod || order?.paymentInfo?.method || '').toLowerCase();
    if (payMethod !== 'online') return false;

    if (ShiprocketService.isAdvanceFullyCoveredNoCod(parts, order)) return false;

    const { totalInr, paidInr, codCollect } = ShiprocketService.resolvePartialCodCollect(parts, order);
    if (!(codCollect > 0.005) || codCollect >= totalInr - 0.005) return false;

    if (!(paidInr > 0.005)) return false;

    const balanceViaCod =
      parts?.balanceViaCod === true ||
      String(order?.paymentInfo?.balanceCollectionMethod || '').toLowerCase() === 'cod';

    return balanceViaCod;
  }

  /**
   * Scale line selling_price so Σ(qty × price) ≈ codCollect (remaining balance only).
   */
  static scaleOrderItemsForCodCollect(orderItems, codCollect, orderTotalInr) {
    const items = (orderItems || []).map((it) => ({ ...it }));
    const totalInr = roundMoney2(Number(orderTotalInr) || 0);
    const target = roundMoney2(Number(codCollect) || 0);
    if (!(target > 0) || !(totalInr > 0) || target >= totalInr - 0.005 || items.length === 0) {
      return items;
    }
    const ratio = target / totalInr;
    const scaled = items.map((it) => ({
      ...it,
      selling_price: roundMoney2((Number(it.selling_price) || 0) * ratio)
    }));
    const lineSum = roundMoney2(
      scaled.reduce((s, it) => s + (Number(it.selling_price) || 0) * Math.max(1, Number(it.units) || 1), 0)
    );
    const drift = roundMoney2(target - lineSum);
    if (Math.abs(drift) >= 0.01) {
      const last = scaled[scaled.length - 1];
      const qty = Math.max(1, Number(last.units) || 1);
      last.selling_price = roundMoney2(Math.max(0.01, (Number(last.selling_price) || 0) + drift / qty));
    }
    return scaled;
  }

  /**
   * Finalize adhoc create payload — full COD/prepaid unchanged; partial prepaid+COD uses balance only.
   * When prepaid covers amended total → Prepaid (never send full bill as COD).
   */
  static finalizeAdhocCreatePayload(basePayload, order, parts, orderItems) {
    const payload = { ...basePayload };
    const mappedItems = (orderItems || []).map((it) => ({
      name: it.name,
      sku: it.sku,
      units: it.units,
      selling_price: it.selling_price,
      discount: it.discount,
      tax: it.tax,
      hsn: it.hsn
    }));

    try {
      if (ShiprocketService.isAdvanceFullyCoveredNoCod(parts, order)) {
        const { paidInr, totalInr } = ShiprocketService.resolvePartialCodCollect(parts, order);
        payload.payment_method = 'Prepaid';
        payload.order_items = mappedItems;
        if (Object.prototype.hasOwnProperty.call(payload, 'cod_amount')) {
          delete payload.cod_amount;
        }
        payload.comment = `Prepaid ₹${paidInr} covers order ₹${totalInr}; no COD`;
        return payload;
      }

      if (ShiprocketService.isPartialCodBalanceShipment(parts, order)) {
        const { codCollect, paidInr } = ShiprocketService.resolvePartialCodCollect(parts, order);
        const scaledItems = ShiprocketService.scaleOrderItemsForCodCollect(
          mappedItems,
          codCollect,
          order.totalAmount
        );
        payload.payment_method = 'COD';
        payload.order_items = scaledItems;
        payload.sub_total = codCollect;
        payload.shipping_charges = 0;
        payload.total = codCollect;
        payload.cod_amount = codCollect;
        payload.total_discount = 0;
        payload.comment = `Partial prepaid ₹${paidInr}; collect COD ₹${codCollect}`;
        return payload;
      }
    } catch (err) {
      // Fall through to default mapping — never block shipment create on finalize helpers.
      try {
        logger.warn('[Shiprocket] finalizeAdhocCreatePayload payment branch failed', {
          orderId: order?.orderId,
          message: err?.message || String(err)
        });
      } catch (_) {
        /* ignore logger issues */
      }
    }

    payload.order_items = mappedItems;
    return payload;
  }

  /**
   * Create Shiprocket forward shipment after payment (best-effort).
   */
  async createShipment(order) {
    if (!this.enabled) {
      const liveCod = roundMoney2(Math.max(0, Number(order?.balanceDueInr) || 0));
      const method = String(order?.paymentInfo?.method || '').toLowerCase();
      const collect =
        method === 'cod'
          ? roundMoney2(Number(order?.totalAmount) || 0)
          : liveCod;
      return {
        success: true,
        mock: true,
        trackingNumber: `MOCK-${order.orderId}`,
        courier: 'Mock Courier',
        codCollectInr: collect
      };
    }

    const pickupLocationRaw = String(process.env.SHIPROCKET_PICKUP_LOCATION || process.env.PICKUP_LOCATION_NICKNAME || '').trim();
    if (!pickupLocationRaw) {
      return {
        success: false,
        error:
          'Shiprocket pickup location is not configured. Set SHIPROCKET_PICKUP_LOCATION (pickup nickname from Shiprocket panel) and restart the server.'
      };
    }
    const pickupLocation = pickupLocationRaw;

    const parts = await this.buildAdhocPayloadParts(order);
    const { orderItems, addr, totalWeight, maxL, maxB, maxH, useCodAtDoor, payMethod, balanceViaCod, codCollect } =
      parts;
    const billingPhone = String(addr.phone || '').replace(/\D/g, '').slice(-10) || '9999999999';

    const basePayload = {
      order_id: order.orderId,
      order_date: (order.createdAt || new Date()).toISOString().slice(0, 19).replace('T', ' '),
      pickup_location: pickupLocation,
      billing_customer_name: sanitizeCourierConsigneeName(addr.fullName),
      billing_last_name: '.',
      billing_address: [addr.houseNumber, addr.building, addr.floor, addr.addressLine1].filter(Boolean).join(', ') || 'Address',
      billing_address_2: [addr.addressLine2, addr.area, addr.landmark].filter(Boolean).join(', ') || '',
      billing_city: addr.city || '',
      billing_pincode: String(addr.postalCode || '').replace(/\D/g, '').slice(0, 6),
      billing_state: addr.state || '',
      billing_country: addr.country || 'India',
      billing_email: process.env.STORE_EMAIL || 'orders@example.com',
      billing_phone: billingPhone,
      shipping_is_billing: true,
      payment_method: useCodAtDoor ? 'COD' : 'Prepaid',
      sub_total: Number(order.subtotal) || 0,
      shipping_charges: roundMoney2(Number(order.deliveryCharges) || 0),
      length: maxL,
      breadth: maxB,
      height: maxH,
      weight: totalWeight
    };

    const payload = ShiprocketService.finalizeAdhocCreatePayload(basePayload, order, parts, orderItems);
    const isPartial = ShiprocketService.isPartialCodBalanceShipment(parts, order);
    const isAdvanceCovered = ShiprocketService.isAdvanceFullyCoveredNoCod(parts, order);
    const lineSum = roundMoney2(
      (payload.order_items || []).reduce(
        (s, it) => s + (Number(it.selling_price) || 0) * Math.max(1, Number(it.units) || 1),
        0
      )
    );
    const adhocPayloadDebug = {
      isPartial,
      isAdvanceCovered,
      useCodAtDoor,
      payMethod,
      balanceViaCod,
      codCollect,
      lineSum,
      payment_method: payload.payment_method,
      cod_amount: payload.cod_amount ?? null,
      order_items_count: (payload.order_items || []).length
    };

    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/orders/create/adhoc`,
        data: payload,
        timeout: 30000
      });
      if (!data) {
        return { success: false, error: 'Shiprocket auth failed' };
      }
      return {
        success: true,
        shipmentId: data.shipment_id,
        shiprocketOrderId: data.order_id != null ? String(data.order_id) : null,
        awbCode: data.awb_code || data.tracking_number || null,
        trackingNumber: data.awb_code || data.tracking_number || null,
        courier: data.courier_name,
        labelUrl: data.label_url,
        providerStatus: data.status || null,
        raw: data,
        adhocPayloadDebug,
        codCollectInr: roundMoney2(
          Math.max(
            0,
            Number(
              payload.cod_amount != null && payload.cod_amount !== ''
                ? payload.cod_amount
                : 0
            ) || 0
          )
        ),
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] createShipment failed:', err.response?.data || err.message);
      return {
        success: false,
        error: err.response?.data || err.message,
        adhocPayloadDebug
      };
    }
  }

  /**
   * Guess city from STORE_ADDRESS like "..., Ulhasnagar, Thane, India - 421004".
   */
  static guessCityFromStoreAddress(address) {
    const addr = String(address || '').trim();
    if (!addr) return '';
    const m = addr.match(/,\s*([^,]+),\s*([^,]+),\s*India\b/i);
    if (m) return String(m[1] || '').trim();
    return '';
  }

  static isValidIndianMobile(phone) {
    const p = String(phone || '').replace(/\D/g, '').slice(-10);
    return /^[6-9]\d{9}$/.test(p);
  }

  /**
   * Warehouse / seller destination for Shiprocket return create (shipping_*).
   * Prefer STORE_* env; enrich phone/address from Shiprocket pickup location when needed.
   */
  async resolveReturnWarehouseDestination() {
    const envAddress = String(process.env.STORE_ADDRESS || '').trim();
    const envName = String(process.env.STORE_LEGAL_NAME || process.env.STORE_NAME || 'Offer Wale Baba').trim();
    const envState = String(process.env.STORE_STATE || '').trim();
    const envCountry = String(process.env.STORE_COUNTRY || 'India').trim() || 'India';
    const envCity =
      String(process.env.STORE_CITY || '').trim() ||
      ShiprocketService.guessCityFromStoreAddress(envAddress);
    const envPin = String(process.env.STORE_PINCODE || process.env.PICKUP_PINCODE || '')
      .replace(/\D/g, '')
      .slice(0, 6);
    let envPhone = String(process.env.STORE_PHONE || '').replace(/\D/g, '').slice(-10);
    const envEmail = String(process.env.STORE_EMAIL || 'orders@example.com').trim() || 'orders@example.com';

    let dest = {
      name: envName || 'Offer Wale Baba',
      address: envAddress,
      address2: '',
      city: envCity,
      state: envState,
      country: envCountry,
      pincode: envPin,
      phone: envPhone,
      email: envEmail,
      source: 'env'
    };

    const needsEnrich =
      !dest.address ||
      !dest.city ||
      !dest.state ||
      dest.pincode.length !== 6 ||
      !ShiprocketService.isValidIndianMobile(dest.phone);

    if (needsEnrich && this.enabled) {
      try {
        const loc = await this.fetchPickupLocationsRaw();
        if (loc?.success && loc.raw) {
          const nick = this.getConfiguredPickupLocationNickname().toLowerCase();
          const queue = [loc.raw];
          const seen = new Set();
          let match = null;
          while (queue.length) {
            const node = queue.shift();
            if (!node || typeof node !== 'object' || seen.has(node)) continue;
            seen.add(node);
            if (Array.isArray(node)) {
              for (const item of node) queue.push(item);
              continue;
            }
            const nickname = String(
              node.pickup_location || node.pickupLocation || node.nickname || ''
            )
              .trim()
              .toLowerCase();
            const hasAddress = Boolean(node.address || node.pin_code || node.pincode || node.city);
            if (hasAddress && (!nick || nickname === nick || !match)) {
              if (!nick || nickname === nick) match = node;
              else if (!match) match = node;
            }
            for (const v of Object.values(node)) {
              if (v && typeof v === 'object') queue.push(v);
            }
          }
          if (match) {
            const pin = String(match.pin_code || match.pincode || match.postal_code || '')
              .replace(/\D/g, '')
              .slice(0, 6);
            const phone = String(match.phone || match.phone_number || match.mobile || '')
              .replace(/\D/g, '')
              .slice(-10);
            const address = String(match.address || match.address_1 || match.address1 || '').trim();
            const address2 = String(match.address_2 || match.address2 || '').trim();
            const city = String(match.city || '').trim();
            const state = String(match.state || '').trim();
            const name = String(match.name || match.contact_person || match.pickup_location || '').trim();
            if (!dest.address && address) dest.address = address;
            if (!dest.address2 && address2) dest.address2 = address2;
            if (!dest.city && city) dest.city = city;
            if (!dest.state && state) dest.state = state;
            if (dest.pincode.length !== 6 && pin.length === 6) dest.pincode = pin;
            if (!ShiprocketService.isValidIndianMobile(dest.phone) && ShiprocketService.isValidIndianMobile(phone)) {
              dest.phone = phone;
            }
            if (name && dest.name === 'Offer Wale Baba') dest.name = name;
            dest.source = 'env+shiprocket_pickup';
          }
        }
      } catch (err) {
        logger.warn('[Shiprocket] resolveReturnWarehouseDestination enrich failed', {
          message: err?.message
        });
      }
    }

    const missing = [];
    if (!dest.name) missing.push('warehouse name (STORE_LEGAL_NAME)');
    if (!dest.address) missing.push('warehouse address (STORE_ADDRESS)');
    if (!dest.city) missing.push('warehouse city (STORE_CITY)');
    if (!dest.state) missing.push('warehouse state (STORE_STATE)');
    if (dest.pincode.length !== 6) missing.push('warehouse pincode (STORE_PINCODE)');
    if (!ShiprocketService.isValidIndianMobile(dest.phone)) {
      missing.push('warehouse phone (STORE_PHONE — valid 10-digit Indian mobile)');
    }

    if (missing.length) {
      return {
        success: false,
        error: `Return warehouse destination incomplete: ${missing.join(', ')}`
      };
    }

    return { success: true, destination: dest };
  }

  /**
   * Create reverse pickup / return shipment via Shiprocket Create Return Order API.
   * pickup_* = customer address; shipping_* = warehouse/seller destination.
   * Endpoint overridable via SHIPROCKET_RETURN_CREATE_ENDPOINT.
   * Does NOT initiate any refund — refund remains admin-only after warehouse receipt.
   */
  async createReturnPickup(order, returnInfo = {}) {
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        reverseTrackingNumber: `MOCK-RET-${order.orderId}`,
        providerStatus: 'reverse_pickup_created'
      };
    }

    const configuredEndpoint = String(process.env.SHIPROCKET_RETURN_CREATE_ENDPOINT || '').trim();
    const endpointPath = configuredEndpoint || '/external/orders/create/return';
    const endpoint = endpointPath.startsWith('http') ? endpointPath : `${this.baseURL}${endpointPath}`;

    let parts;
    try {
      parts = await this.buildAdhocPayloadParts(order);
    } catch (err) {
      logger.error('[Shiprocket] createReturnPickup parts failed:', err?.message || err);
      return {
        success: false,
        error: `Could not build return package metrics: ${err?.message || 'unknown error'}`
      };
    }

    const addr = parts.addr || order.addressSnapshot || {};
    const pickupPhone = String(addr.phone || '').replace(/\D/g, '').slice(-10);
    const pickupPin = String(addr.postalCode || '').replace(/\D/g, '').slice(0, 6);
    const pickupName = sanitizeCourierConsigneeName(addr.fullName) || 'Customer';
    const pickupAddress =
      [addr.houseNumber, addr.building, addr.floor, addr.addressLine1].filter(Boolean).join(', ') ||
      String(addr.addressLine1 || '').trim();
    const pickupAddress2 = [addr.addressLine2, addr.area, addr.landmark].filter(Boolean).join(', ');

    if (!pickupAddress) {
      return { success: false, error: 'Customer pickup address is missing on this order' };
    }
    if (!addr.city || !addr.state || pickupPin.length !== 6) {
      return { success: false, error: 'Customer pickup city/state/pincode is incomplete on this order' };
    }
    if (!ShiprocketService.isValidIndianMobile(pickupPhone)) {
      return { success: false, error: 'Customer pickup phone is invalid on this order' };
    }

    const warehouse = await this.resolveReturnWarehouseDestination();
    if (!warehouse.success) {
      return { success: false, error: warehouse.error };
    }
    const wh = warehouse.destination;

    const orderItems = (parts.orderItems || []).map((it) => ({
      name: it.name || 'Product',
      sku: it.sku || 'SKU',
      units: Math.max(1, Number(it.units) || 1),
      selling_price: Math.max(0, Number(it.selling_price) || 0),
      discount: Number(it.discount) || 0,
      hsn: it.hsn || undefined,
      qc_enable: false
    }));
    if (!orderItems.length) {
      return { success: false, error: 'Order has no line items for reverse pickup' };
    }

    const subTotal = roundMoney2(
      orderItems.reduce(
        (s, it) => s + (Number(it.selling_price) || 0) * Math.max(1, Number(it.units) || 1),
        0
      )
    );
    const orderDate = (order.createdAt || new Date()).toISOString().slice(0, 19).replace('T', ' ');
    // Unique from forward channel order id (Shiprocket rejects duplicate order_id).
    // Keep in sync with order.controller buildReturnChannelOrderId.
    const returnOrderId = `${String(order.orderId || '').trim()}-RET`.slice(0, 50);

    const payload = {
      order_id: returnOrderId,
      order_date: orderDate,
      pickup_customer_name: pickupName,
      pickup_last_name: '.',
      pickup_address: pickupAddress,
      pickup_address_2: pickupAddress2 || '',
      pickup_city: String(addr.city).trim(),
      pickup_state: String(addr.state).trim(),
      pickup_country: String(addr.country || 'India').trim() || 'India',
      pickup_pincode: Number(pickupPin),
      pickup_email: String(addr.email || process.env.STORE_EMAIL || 'orders@example.com').trim(),
      pickup_phone: pickupPhone,
      shipping_customer_name: sanitizeCourierConsigneeName(wh.name) || wh.name,
      shipping_last_name: '.',
      shipping_address: wh.address,
      shipping_address_2: wh.address2 || '',
      shipping_city: wh.city,
      shipping_state: wh.state,
      shipping_country: wh.country || 'India',
      shipping_pincode: Number(wh.pincode),
      shipping_email: wh.email,
      shipping_phone: Number(wh.phone),
      order_items: orderItems,
      payment_method: 'Prepaid',
      sub_total: subTotal > 0 ? subTotal : roundMoney2(Number(order.subtotal) || Number(order.totalAmount) || 1),
      length: Math.max(1, Number(parts.maxL) || 10),
      breadth: Math.max(1, Number(parts.maxB) || 10),
      height: Math.max(1, Number(parts.maxH) || 10),
      weight: Math.max(0.05, Number(parts.totalWeight) || 0.5)
    };

    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: endpoint,
        data: payload,
        timeout: 30000
      });

      if (!data) {
        return { success: false, error: 'Shiprocket auth failed' };
      }

      // Some Shiprocket responses nest under data / payload.
      const root = data?.data && typeof data.data === 'object' ? { ...data, ...data.data } : data;
      const nestedShipment =
        root.shipment ||
        (Array.isArray(root.shipments) ? root.shipments[0] : null) ||
        (root.shipments && typeof root.shipments === 'object' ? root.shipments : null) ||
        {};

      const reverseShiprocketOrderId =
        root.order_id != null
          ? String(root.order_id)
          : root.orderId != null
            ? String(root.orderId)
            : root.id != null
              ? String(root.id)
              : null;
      const reverseShipmentId =
        root.shipment_id != null
          ? String(root.shipment_id)
          : nestedShipment?.id != null
            ? String(nestedShipment.id)
            : nestedShipment?.shipment_id != null
              ? String(nestedShipment.shipment_id)
              : root.return_id != null
                ? String(root.return_id)
                : null;

      return {
        success: true,
        reverseShiprocketOrderId,
        reverseShipmentId,
        reverseAwbCode: root.awb_code || nestedShipment?.awb || root.tracking_number || null,
        reverseTrackingNumber: root.tracking_number || root.awb_code || nestedShipment?.awb || null,
        reverseCourier: root.courier_name || nestedShipment?.courier || null,
        providerStatus: root.status || root.current_status || 'RETURN PENDING',
        raw: data,
        mock: false
      };
    } catch (err) {
      const details = err.response?.data || null;
      const message = ShiprocketService.formatProviderError(details || err.message);
      logger.error('[Shiprocket] createReturnPickup failed:', details || err.message);
      return { success: false, error: message, details };
    }
  }

  /**
   * Resolve Shiprocket return order snapshot via channel id and/or numeric ids.
   * Prefer channel …-RET, then reverseShiprocketOrderId, then legacy reverseShipmentId as order id fallback.
   */
  async fetchReturnOrderSnapshot({
    channelOrderId = null,
    shiprocketOrderId = null,
    shipmentIdFallbackAsOrderId = null
  } = {}) {
    const candidates = [];
    const push = (id, via) => {
      const v = id != null ? String(id).trim() : '';
      if (!v) return;
      if (candidates.some((c) => c.id === v)) return;
      candidates.push({ id: v, via });
    };
    push(channelOrderId, 'channel_order_id');
    push(shiprocketOrderId, 'shiprocket_order_id');
    // Legacy rows may have stored Shiprocket order id in reverseShipmentId.
    push(shipmentIdFallbackAsOrderId, 'legacy_id');

    let lastFail = null;
    for (const c of candidates) {
      try {
        const data = await this.requestWithAuth({
          method: 'get',
          url: `${this.baseURL}/external/orders/show/${encodeURIComponent(c.id)}`,
          timeout: 20000
        });
        if (!data) {
          lastFail = { message: 'Shiprocket auth failed' };
          continue;
        }
        const root = ShiprocketService.normalizeForwardOrderRoot(data);
        if (!root) {
          lastFail = { message: 'Empty Shiprocket order payload' };
          continue;
        }
        let snapshot = ShiprocketService.extractForwardOrderSnapshot(root);
        const rawStatus = String(root.status || root.current_status || root.shipment_status || '').trim();
        if (!snapshot) {
          // Minimal snapshot for return-pending orders if extractor is overly forward-specific.
          const sh0 = ShiprocketService.getPrimaryShipment(root) || {};
          snapshot = {
            shiprocketOrderId:
              root.id != null
                ? String(root.id)
                : root.order_id != null
                  ? String(root.order_id)
                  : null,
            shipmentId:
              sh0.id != null
                ? String(sh0.id)
                : sh0.shipment_id != null
                  ? String(sh0.shipment_id)
                  : root.shipment_id != null
                    ? String(root.shipment_id)
                    : null,
            awbCode: root.awb || root.awb_code || sh0.awb || sh0.awb_code || null,
            trackingNumber: root.awb || root.awb_code || sh0.awb || null,
            courier: root.courier_name || sh0.courier_name || sh0.courier || null,
            providerStatus: rawStatus || null
          };
        } else if (!snapshot.providerStatus && rawStatus) {
          snapshot.providerStatus = rawStatus;
        }

        if (snapshot.shiprocketOrderId || snapshot.shipmentId || snapshot.providerStatus || snapshot.awbCode) {
          return {
            success: true,
            snapshot,
            raw: root,
            resolvedVia: c.via,
            lookupId: c.id
          };
        }
        lastFail = { message: 'Shiprocket return payload missing identifiers' };
      } catch (err) {
        lastFail = err.response?.data || { message: err.message };
        logger.warn('[Shiprocket] fetchReturnOrderSnapshot failed', {
          id: c.id,
          via: c.via,
          status: err.response?.status,
          message: err?.message
        });
      }
    }

    return {
      success: false,
      code: 'RETURN_ORDER_LOOKUP_FAILED',
      message:
        'Could not load Shiprocket return order. Confirm it exists under Returns (channel id …-RET).',
      details: lastFail || null
    };
  }

  /**
   * Panel "Initiate Return" — assign AWB on a return shipment.
   * POST /external/courier/assign/awb with is_return: 1 (courier_id optional).
   */
  async assignReturnAwb({ shipmentId, courierId = null } = {}) {
    const sid = this.parseNumericShipmentId(shipmentId);
    if (!sid) {
      return { success: false, code: 'INVALID_SHIPMENT_ID', message: 'Valid return shipment_id is required' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        awbCode: `MOCK-RET-AWB-${sid}`,
        trackingNumber: `MOCK-RET-AWB-${sid}`,
        courier: 'Mock Return Courier',
        providerStatus: 'RETURN INITIATED',
        raw: { mock: true, is_return: 1 }
      };
    }

    try {
      const body = {
        shipment_id: sid,
        is_return: 1
      };
      if (courierId != null && Number.isFinite(Number(courierId))) {
        body.courier_id = Number(courierId);
      }

      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/courier/assign/awb`,
        data: body,
        timeout: 30000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }

      const nested = data.response?.data && typeof data.response.data === 'object' ? data.response.data : {};
      const awbCode =
        data.awb_code || nested.awb_code || data.awb || nested.awb || null;
      const trackingNumber = data.tracking_number || nested.tracking_number || awbCode || null;
      const courierName = data.courier_name || nested.courier_name || null;
      const awbAssignStatus = data.awb_assign_status != null ? Number(data.awb_assign_status) : null;
      const hasAwb = Boolean(String(awbCode || trackingNumber || '').trim());
      const assignSucceeded = hasAwb || awbAssignStatus === 1;

      if (!assignSucceeded) {
        const errMsg =
          nested.awb_assign_error ||
          data.awb_error ||
          (typeof data.payload === 'string' ? data.payload : null) ||
          data.message ||
          'Shiprocket did not assign a return AWB. Check wallet / courier availability.';
        return {
          success: false,
          code: 'RETURN_AWB_ASSIGN_FAILED',
          message: ShiprocketService.formatProviderError(errMsg),
          details: data
        };
      }

      return {
        success: true,
        reverseShipmentId: String(sid),
        reverseAwbCode: awbCode ? String(awbCode) : null,
        reverseTrackingNumber: trackingNumber ? String(trackingNumber) : null,
        reverseCourier: courierName ? String(courierName) : null,
        providerStatus: data.status || nested.status || 'AWB ASSIGNED',
        raw: data,
        mock: false
      };
    } catch (err) {
      const details = err.response?.data || null;
      return {
        success: false,
        code: 'RETURN_AWB_ASSIGN_FAILED',
        message: ShiprocketService.formatProviderError(details || err.message),
        details
      };
    }
  }

  /**
   * Ensure return has shipment_id, then assign return AWB (Initiate Return).
   * Does not create the return order — caller must have created it already.
   */
  async initiateReturnAwbForOrder(order, returnInfo = {}) {
    const channelOrderId = `${String(order?.orderId || '').trim()}-RET`.slice(0, 50);
    let shipmentId = returnInfo.reverseShipmentId ? String(returnInfo.reverseShipmentId).trim() : '';
    let shiprocketOrderId = returnInfo.reverseShiprocketOrderId
      ? String(returnInfo.reverseShiprocketOrderId).trim()
      : '';

    // If shipment id missing OR we only have a legacy id, resolve via show.
    const needsResolve = !shipmentId || !shiprocketOrderId || !/^\d+$/.test(shipmentId);
    if (needsResolve) {
      const lookup = await this.fetchReturnOrderSnapshot({
        channelOrderId,
        shiprocketOrderId: shiprocketOrderId || null,
        shipmentIdFallbackAsOrderId: shipmentId || null
      });
      if (lookup?.success && lookup.snapshot) {
        if (lookup.snapshot.shipmentId) shipmentId = String(lookup.snapshot.shipmentId).trim();
        if (lookup.snapshot.shiprocketOrderId) {
          shiprocketOrderId = String(lookup.snapshot.shiprocketOrderId).trim();
        }
        // If AWB already present, treat as success (idempotent).
        if (lookup.snapshot.awbCode) {
          return {
            success: true,
            alreadyAssigned: true,
            reverseShiprocketOrderId: shiprocketOrderId || null,
            reverseShipmentId: shipmentId || null,
            reverseAwbCode: String(lookup.snapshot.awbCode),
            reverseTrackingNumber: String(lookup.snapshot.trackingNumber || lookup.snapshot.awbCode),
            reverseCourier: lookup.snapshot.courier || null,
            providerStatus: lookup.snapshot.providerStatus || 'AWB ASSIGNED',
            raw: lookup.raw
          };
        }
      }
    }

    if (!shipmentId || !/^\d+$/.test(shipmentId)) {
      // Last resort: if stored id is numeric, try it as shipment id for assign.
      const legacy = String(returnInfo.reverseShipmentId || '').trim();
      if (/^\d+$/.test(legacy)) shipmentId = legacy;
    }

    if (!shipmentId || !/^\d+$/.test(shipmentId)) {
      return {
        success: false,
        code: 'RETURN_SHIPMENT_ID_MISSING',
        message:
          'Shiprocket return shipment_id not found yet. Open the return in Shiprocket Returns, or Sync after the return is fully created.',
        reverseShiprocketOrderId: shiprocketOrderId || null,
        reverseShipmentId: shipmentId || null
      };
    }

    const assigned = await this.assignReturnAwb({ shipmentId });
    if (!assigned.success) {
      return {
        ...assigned,
        reverseShiprocketOrderId: shiprocketOrderId || null,
        reverseShipmentId: shipmentId
      };
    }

    return {
      ...assigned,
      reverseShiprocketOrderId: shiprocketOrderId || null,
      reverseShipmentId: shipmentId
    };
  }

  normalizeTrackingResponse(rawData) {
    const root = rawData?.tracking_data || rawData?.data || rawData || {};
    const shipmentTrack = root?.shipment_track || [];
    const shipmentTrackItem = Array.isArray(shipmentTrack) ? shipmentTrack[0] : shipmentTrack;
    const activities = root?.shipment_track_activities || root?.activities || [];
    const events = Array.isArray(activities)
      ? activities.map((entry) => {
          const reason =
            entry?.reason ||
            entry?.ndr_reason ||
            entry?.rto_reason ||
            entry?.status_code_description ||
            entry?.remarks ||
            entry?.comment ||
            null;
          return {
            status: entry?.sr_status_label || entry?.status || entry?.activity || entry?.message || null,
            code: entry?.sr_status || entry?.status_code || null,
            location: entry?.location || entry?.city || null,
            description: entry?.activity || entry?.message || entry?.status || null,
            reason: reason != null ? String(reason).trim() || null : null,
            remarks: entry?.remarks || entry?.comment || null,
            ndrStatus: entry?.ndr_status || entry?.ndrStatus || null,
            at: entry?.date || entry?.datetime || entry?.time || null,
            raw: entry
          };
        })
      : [];

    return {
      success: true,
      awbCode:
        root?.awb_code ||
        shipmentTrackItem?.awb_code ||
        shipmentTrackItem?.awb ||
        null,
      shipmentId:
        root?.shipment_id ||
        shipmentTrackItem?.shipment_id ||
        null,
      courier:
        shipmentTrackItem?.courier_name ||
        shipmentTrackItem?.courier ||
        root?.courier_name ||
        null,
      currentStatus:
        root?.current_status ||
        shipmentTrackItem?.current_status ||
        shipmentTrackItem?.status ||
        null,
      estimatedDelivery:
        shipmentTrackItem?.etd ||
        root?.etd ||
        null,
      events,
      raw: rawData
    };
  }

  async getTrackingByAwb(awbCode) {
    const awb = String(awbCode || '').trim();
    if (!awb) {
      return { success: false, code: 'TRACKING_AWB_REQUIRED', message: 'awbCode is required' };
    }
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }

    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/courier/track/awb/${encodeURIComponent(awb)}`,
        timeout: 20000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      return this.normalizeTrackingResponse(data);
    } catch (err) {
      logger.error('[Shiprocket] getTrackingByAwb failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'SHIPROCKET_TRACK_FAILED',
        message: err.response?.data?.message || err.message || 'Failed to fetch tracking by AWB'
      };
    }
  }

  async getTrackingByShipmentId(shipmentId) {
    const normalized = String(shipmentId || '').trim();
    if (!normalized) {
      return { success: false, code: 'TRACKING_SHIPMENT_ID_REQUIRED', message: 'shipmentId is required' };
    }
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }

    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/courier/track/shipment/${encodeURIComponent(normalized)}`,
        timeout: 20000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      return this.normalizeTrackingResponse(data);
    } catch (err) {
      logger.error('[Shiprocket] getTrackingByShipmentId failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'SHIPROCKET_TRACK_FAILED',
        message: err.response?.data?.message || err.message || 'Failed to fetch tracking by shipment id'
      };
    }
  }

  async getTracking({ awbCode, shipmentId } = {}) {
    if (awbCode) {
      return this.getTrackingByAwb(awbCode);
    }
    if (shipmentId) {
      return this.getTrackingByShipmentId(shipmentId);
    }
    return { success: false, code: 'TRACKING_REFERENCE_MISSING', message: 'awbCode or shipmentId is required' };
  }

  static formatAxiosError(err) {
    const d = err?.response?.data;
    if (d && typeof d === 'object') {
      return ShiprocketService.formatProviderError(d);
    }
    return err?.message ? String(err.message) : String(err);
  }

  /**
   * Human-readable Shiprocket / provider error for DB + admin UI (never "[object Object]").
   */
  static formatProviderError(value) {
    if (value == null || value === '') return 'Could not initiate reverse pickup';
    if (typeof value === 'string') return value.slice(0, 800);
    if (typeof value !== 'object') return String(value).slice(0, 800);

    const errors = value.errors;
    if (Array.isArray(errors) && errors.length) {
      const first = errors[0];
      return String(first?.message || first || value.message || JSON.stringify(value)).slice(0, 800);
    }
    if (errors && typeof errors === 'object') {
      const parts = [];
      for (const [field, msgs] of Object.entries(errors)) {
        const list = Array.isArray(msgs) ? msgs : [msgs];
        for (const msg of list) {
          if (msg != null && String(msg).trim()) parts.push(`${field}: ${String(msg).trim()}`);
        }
      }
      if (parts.length) {
        const head = value.message ? `${String(value.message)} — ` : '';
        return `${head}${parts.slice(0, 12).join('; ')}`.slice(0, 800);
      }
    }
    if (value.message) return String(value.message).slice(0, 800);
    try {
      return JSON.stringify(value).slice(0, 800);
    } catch (_) {
      return 'Could not initiate reverse pickup';
    }
  }

  parseNumericShipmentId(shipmentId) {
    const n = Number(String(shipmentId ?? '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** Shiprocket channel order id (numeric) — used for print/invoice, cancel, etc. */
  parseNumericShiprocketOrderId(orderId) {
    const n = Number(String(orderId ?? '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** Today UTC as YYYY-MM-DD (courier pickup plausibility window). */
  static todayYmdUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  static addDaysYmd(ymd, days) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
    if (!m) return null;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    dt.setUTCDate(dt.getUTCDate() + Number(days));
    return dt.toISOString().slice(0, 10);
  }

  /** Calendar-valid YYYY-MM-DD within a realistic courier pickup window. */
  static isPlausibleCourierPickupYmd(ymd, opts = {}) {
    const s = String(ymd || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, mo, d] = s.split('-').map(Number);
    if (y < 2020 || y > 2035 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return false;
    }
    const today = opts.todayYmd || ShiprocketService.todayYmdUtc();
    const min = opts.minYmd || ShiprocketService.addDaysYmd(today, -14);
    const max = opts.maxYmd || ShiprocketService.addDaysYmd(today, 120);
    return Boolean(min && max && s >= min && s <= max);
  }

  /** Unix seconds/ms → YYYY-MM-DD only when the result is a plausible courier pickup day. */
  static parseUnixTimestampToYmd(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    let ms = null;
    if (n >= 1e12) ms = n;
    else if (n >= 1e9) ms = n * 1000;
    if (ms == null) return null;
    const ymd = new Date(ms).toISOString().slice(0, 10);
    return ShiprocketService.isPlausibleCourierPickupYmd(ymd) ? ymd : null;
  }

  /**
   * Normalize admin/API date strings to YYYY-MM-DD (ISO or DD-MM-YYYY only).
   * Does not use loose Date(string) parsing.
   */
  static normalizeYmdDate(value) {
    if (value == null || value === '') return null;
    const s = String(value).trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) {
      const ymd = `${iso[1]}-${iso[2]}-${iso[3]}`;
      return ShiprocketService.isValidCalendarYmd(ymd) ? ymd : null;
    }
    const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
    if (dmy) {
      const ymd = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
      return ShiprocketService.isValidCalendarYmd(ymd) ? ymd : null;
    }
    return null;
  }

  static isValidCalendarYmd(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
    if (!m) return false;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }

  /**
   * Authoritative parser for Shiprocket courier pickup day fields only.
   * Whitelist: ISO / DD-MM-YYYY / unix timestamp / "For 18 May 2026" in status copy.
   */
  static parseCourierPickupDateValue(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' || /^\d{9,13}$/.test(String(value).trim())) {
      return ShiprocketService.parseUnixTimestampToYmd(value);
    }
    const s = String(value).trim();
    const fromToken = ShiprocketService.parseShiprocketDateToken(s);
    if (fromToken && ShiprocketService.isPlausibleCourierPickupYmd(fromToken)) return fromToken;
    const fromHuman = ShiprocketService.parsePickupDateFromHumanText(s);
    if (fromHuman && ShiprocketService.isPlausibleCourierPickupYmd(fromHuman)) return fromHuman;
    const fromNorm = ShiprocketService.normalizeYmdDate(s);
    if (fromNorm && ShiprocketService.isPlausibleCourierPickupYmd(fromNorm)) return fromNorm;
    return null;
  }

  static normalizeForwardOrderRoot(data) {
    if (!data || typeof data !== 'object') return null;
    if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
      return data.data;
    }
    return data;
  }

  /** Shiprocket orders/show returns shipments as an array OR a single object. */
  static getPrimaryShipment(root) {
    if (!root || typeof root !== 'object') return null;
    const s = root.shipments;
    if (Array.isArray(s)) {
      return s.find((row) => row && typeof row === 'object') || null;
    }
    if (s && typeof s === 'object') return s;
    return null;
  }

  static monthDayYearToYmd(day, monthToken, year) {
    const months = {
      jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
      jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
    };
    const mon = months[String(monthToken || '').slice(0, 3).toLowerCase()];
    if (!mon) return null;
    const ymd = `${year}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return ShiprocketService.isValidCalendarYmd(ymd) ? ymd : null;
  }

  /** Shiprocket date tokens: 18-May-2026, 18th May 2026, For 18 May 2026. */
  static parseShiprocketDateToken(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    const forMatch = /for\s+(\d{1,2})\s+([a-z]+)\s+(\d{4})/i.exec(s);
    if (forMatch) {
      return ShiprocketService.monthDayYearToYmd(forMatch[1], forMatch[2], forMatch[3]);
    }
    const dMonY = /^(\d{1,2})-([a-z]+)-(\d{4})$/i.exec(s);
    if (dMonY) {
      return ShiprocketService.monthDayYearToYmd(dMonY[1], dMonY[2], dMonY[3]);
    }
    const dMonYsp = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\s+(\d{4})$/i.exec(s);
    if (dMonYsp) {
      return ShiprocketService.monthDayYearToYmd(dMonYsp[1], dMonYsp[2], dMonYsp[3]);
    }
    const dMonYplain = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/i.exec(s);
    if (dMonYplain) {
      return ShiprocketService.monthDayYearToYmd(dMonYplain[1], dMonYplain[2], dMonYplain[3]);
    }
    return null;
  }

  static extractShiprocketPickupIdFromOrderShow(root) {
    if (!root || typeof root !== 'object') return null;
    const sh0 = ShiprocketService.getPrimaryShipment(root) || {};
    const candidates = [
      root.pickup_id,
      root.pickupId,
      sh0.pickup_id,
      sh0.pickupId,
      root.response?.pickup_id,
      sh0.response?.pickup_id
    ];
    for (const c of candidates) {
      const normalized = ShiprocketService.normalizeShiprocketPickupId(c);
      if (normalized) return normalized;
    }
    const statusText = [root.pickup_status, sh0.pickup_status, root.status, sh0.status]
      .filter(Boolean)
      .join(' ');
    const m = /SRPID[-\s]?(\d+)/i.exec(statusText);
    return m ? `SRPID-${m[1]}` : null;
  }

  /**
   * Map GET /external/orders/show/{id} payload to a stable snapshot for DB sync.
   * @param {object|null} root — normalized order object from Shiprocket
   */
  static extractForwardOrderSnapshot(root) {
    if (!root || typeof root !== 'object') return null;

    const sh0 = ShiprocketService.getPrimaryShipment(root) || {};

    const shiprocketOrderIdRaw =
      root.id ?? root.order_id ?? root.shiprocket_order_id ?? root.channel_order_id ?? null;
    const shipmentIdRaw =
      root.shipment_id ??
      root.shipmentId ??
      sh0.id ??
      sh0.shipment_id ??
      null;

    const awbCode = root.awb ?? root.awb_code ?? sh0.awb ?? sh0.awb_code ?? null;
    const trackingNumber =
      awbCode ||
      root.tracking_number ||
      root.awb ||
      sh0.tracking_number ||
      sh0.awb_code ||
      null;
    const courier =
      root.courier_name ?? sh0.courier_name ?? sh0.courier ?? root.courier ?? null;
    const labelUrl = root.label_url ?? sh0.label_url ?? null;
    const manifestUrl =
      root.manifest_url ??
      sh0.manifest_url ??
      root.manifest ??
      sh0.manifest ??
      null;

    const pickupDate = ShiprocketService.extractStrictPickupScheduledDateFromOrderShow(root);
    const shiprocketPickupId = ShiprocketService.extractShiprocketPickupIdFromOrderShow(root);

    const statusCodeRaw = root.status_code ?? root.current_status_id ?? sh0.status ?? sh0.status_code;
    const statusCode = Number(statusCodeRaw);
    const statusLabel = String(
      root.status ??
        root.shipment_status ??
        root.current_status ??
        sh0.status ??
        root.sr_status_label ??
        ''
    ).trim();

    const {
      collectForwardOrderTexts,
      detectForwardOrderReset,
      classifyForwardStatusCode
    } = require('../services/shipmentOps/shiprocketStatusMap');
    const { CLASSIFICATION } = require('../services/shipmentOps/normalizeProviderSignals');
    const signalTexts = collectForwardOrderTexts(root, sh0);
    const statusMessage = [
      root.status_message,
      root.message,
      root.comment,
      root.remark,
      sh0.status_message,
      sh0.message,
      sh0.comment,
      sh0.remark
    ]
      .map((x) => (x != null ? String(x).trim() : ''))
      .filter(Boolean)
      .join(' · ');

    const resetInfo = detectForwardOrderReset({
      statusCode: Number.isFinite(statusCode) ? statusCode : null,
      statusLabel,
      statusMessage: statusMessage || null,
      texts: signalTexts,
      awbCode: awbCode != null && String(awbCode).trim() ? String(awbCode).trim() : null,
      hadLocalAwb: false,
      apiPickupScheduled: Boolean(pickupDate),
      apiPickupDate: pickupDate
    });

    const trimmedAwb = awbCode != null && String(awbCode).trim() ? String(awbCode).trim() : null;

    const forwardClass = classifyForwardStatusCode(
      Number.isFinite(statusCode) ? statusCode : null,
      statusLabel
    );

    let effectivePickupDate = pickupDate;
    let pickupScheduled;
    let resetDetected = resetInfo.resetDetected;
    let resetReason = resetInfo.reason;

    if (
      forwardClass === CLASSIFICATION.PICKUP_SCHEDULED ||
      forwardClass === CLASSIFICATION.MANIFEST
    ) {
      pickupScheduled = Boolean(trimmedAwb);
    } else if (
      forwardClass === CLASSIFICATION.AWB_ASSIGNED ||
      forwardClass === CLASSIFICATION.PROVIDER_RESET ||
      resetInfo.resetDetected
    ) {
      // Re-shipped after auto-cancel: orders/show may retain stale pickup fields from the prior cycle.
      pickupScheduled = false;
      effectivePickupDate = null;
    } else {
      pickupScheduled =
        Boolean(trimmedAwb && pickupDate) ||
        (Boolean(trimmedAwb) &&
          (statusCode === 4 ||
            statusCode === 12 ||
            statusCode === 13 ||
            statusCode === 14 ||
            statusCode === 15 ||
            /pickup\s*scheduled|pickup\s*queued|in\s+pickup\s+queue|manifested/i.test(statusLabel)));
    }

    // Shiprocket invariant: pickup requires AWB — never mirror stale pickup without AWB.
    if (!trimmedAwb) {
      const stalePickupMirror =
        pickupScheduled ||
        effectivePickupDate ||
        forwardClass === CLASSIFICATION.PICKUP_SCHEDULED ||
        forwardClass === CLASSIFICATION.MANIFEST ||
        /pickup\s*scheduled|pickup\s*generated|pickup\s*queued|in\s+pickup\s+queue/i.test(statusLabel);
      if (stalePickupMirror) {
        resetDetected = true;
        resetReason =
          resetReason ||
          'Pickup scheduled without AWB on Shiprocket — stale shipment cycle';
      }
      effectivePickupDate = null;
      pickupScheduled = false;
    }

    const providerStatus = ShiprocketService.resolveMirrorProviderStatusFromOrderShow(root, {
      pickupScheduled,
      pickupDate: effectivePickupDate,
      statusLabel
    });

    const providerSnapshot = {
      statusCode: Number.isFinite(statusCode) ? statusCode : null,
      statusLabel: providerStatus,
      statusMessage: statusMessage || null,
      awbCode: trimmedAwb,
      pickupScheduled,
      resetDetected,
      resetReason,
      syncedAt: new Date().toISOString()
    };

    const { extractAddressIntelligenceFromShowRoot, normalizeScorePercent, normalizeCategory } =
      require('./addressIntelligenceNormalize');
    const addrIntelRaw = extractAddressIntelligenceFromShowRoot(root) || {};
    const addressScoreRatio = (() => {
      const pct = normalizeScorePercent(addrIntelRaw.address_score);
      return pct == null ? null : Number((pct / 100).toFixed(4));
    })();
    const addressCategory = addrIntelRaw.address_category
      ? normalizeCategory(addrIntelRaw.address_category, normalizeScorePercent(addrIntelRaw.address_score))
      : null;

    return {
      shiprocketOrderId:
        shiprocketOrderIdRaw != null && String(shiprocketOrderIdRaw).trim()
          ? String(shiprocketOrderIdRaw).trim()
          : null,
      shipmentId:
        shipmentIdRaw != null && String(shipmentIdRaw).trim() ? String(shipmentIdRaw).trim() : null,
      awbCode: trimmedAwb,
      trackingNumber:
        trackingNumber != null && String(trackingNumber).trim()
          ? String(trackingNumber).trim()
          : null,
      courier: courier != null && String(courier).trim() ? String(courier).trim() : null,
      labelUrl: labelUrl != null && String(labelUrl).trim() ? String(labelUrl).trim() : null,
      manifestUrl: manifestUrl != null && String(manifestUrl).trim() ? String(manifestUrl).trim() : null,
      pickupDate: effectivePickupDate,
      pickupScheduled,
      shiprocketPickupId,
      providerStatus,
      statusCode: Number.isFinite(statusCode) ? statusCode : null,
      statusMessage: statusMessage || null,
      signalTexts,
      resetDetected,
      resetReason,
      providerSnapshot,
      addressScore: addressScoreRatio,
      addressCategory,
      addressRisk: addrIntelRaw.address_risk != null ? String(addrIntelRaw.address_risk).toLowerCase() : null,
      rtoRisk: addrIntelRaw.rto_risk != null ? String(addrIntelRaw.rto_risk).toLowerCase() : null,
      raw: root
    };
  }

  static isPickupAlreadyScheduledMessage(message) {
    const msg = String(message || '').toLowerCase();
    return (
      /pickup\s+(?:is\s+)?already\s+scheduled/.test(msg) ||
      /already\s+(?:been\s+)?scheduled/.test(msg) ||
      /pickup\s+date\s+scheduled\s+already/.test(msg) ||
      /pickup\s+has\s+already\s+been\s+generated/.test(msg) ||
      /already\s+in\s+pickup\s+queue/.test(msg) ||
      /in\s+pickup\s+queue/.test(msg) ||
      /pickup\s+queue/.test(msg) ||
      /pickup\s+scheduled/.test(msg)
    );
  }

  /** Parse "For 18 May 2026" from Shiprocket panel copy — explicit pattern only. */
  static parsePickupDateFromHumanText(value) {
    return ShiprocketService.parseShiprocketDateToken(value);
  }

  /**
   * Match Shiprocket seller panel status column (not internal AWB sub-status like "Pickup Generated").
   * @param {object|null|undefined} root
   * @param {{ pickupScheduled?: boolean, pickupDate?: string|null, statusLabel?: string|null }} [opts]
   */
  static resolveMirrorProviderStatusFromOrderShow(root, opts = {}) {
    const pickupScheduled = Boolean(opts.pickupScheduled);
    const pickupDate = opts.pickupDate ? String(opts.pickupDate).trim() : '';
    const statusLabel = String(opts.statusLabel || '').trim();
    const sh0 = root && typeof root === 'object' ? ShiprocketService.getPrimaryShipment(root) || {} : {};
    const pickupStatusText = [root?.pickup_status, sh0?.pickup_status]
      .filter(Boolean)
      .map((x) => String(x).trim())
      .join(' ');

    if (pickupScheduled) {
      if (/pickup\s*scheduled/i.test(pickupStatusText)) {
        return /pickup\s*scheduled/i.test(statusLabel) ? statusLabel : 'PICKUP SCHEDULED';
      }
      if (/pickup\s*scheduled/i.test(statusLabel)) return statusLabel;
      if (pickupDate) return 'PICKUP SCHEDULED';
    }

    return statusLabel || (pickupScheduled ? 'PICKUP SCHEDULED' : null);
  }

  /**
   * orders/show — whitelist fields + pickup_status copy only (never pickup_date / generic status).
   */
  static extractStrictPickupScheduledDateFromOrderShow(root) {
    if (!root || typeof root !== 'object') return null;
    const sh0 = ShiprocketService.getPrimaryShipment(root) || {};
    const fieldCandidates = [
      root.pickup_scheduled_date,
      root.pickup_schedule_date,
      sh0.pickup_scheduled_date,
      sh0.pickup_schedule_date,
      root.response?.pickup_scheduled_date,
      sh0.response?.pickup_scheduled_date
    ];
    for (const c of fieldCandidates) {
      const parsed = ShiprocketService.parseCourierPickupDateValue(c);
      if (parsed) return parsed;
    }
    const statusText = [root.pickup_status, sh0.pickup_status].filter(Boolean).join(' ');
    const fromStatus = ShiprocketService.parsePickupDateFromHumanText(statusText);
    return fromStatus && ShiprocketService.isPlausibleCourierPickupYmd(fromStatus) ? fromStatus : null;
  }

  /** @deprecated tests only — use parseCourierPickupDateValue in production paths. */
  static extractPickupDateDeepFromRoot(root) {
    if (!root || typeof root !== 'object') return null;
    return ShiprocketService.extractStrictPickupScheduledDateFromOrderShow(root);
  }

  /** Schedule API response — whitelist fields + pickup_status copy; fallback only if plausible. */
  static parsePickupDateFromScheduleResponse(raw, fallbackYmd) {
    if (raw && typeof raw === 'object') {
      const candidates = [
        raw.pickup_scheduled_date,
        raw.pickup_schedule_date,
        raw.response?.pickup_scheduled_date,
        raw.response?.pickup_schedule_date,
        Array.isArray(raw.pickup_scheduled_dates) ? raw.pickup_scheduled_dates[0] : null
      ];
      for (const c of candidates) {
        const parsed = ShiprocketService.parseCourierPickupDateValue(c);
        if (parsed) return parsed;
      }
      const statusText = [raw.pickup_status, raw.response?.pickup_status].filter(Boolean).join(' ');
      const fromStatus = ShiprocketService.parsePickupDateFromHumanText(statusText);
      if (fromStatus && ShiprocketService.isPlausibleCourierPickupYmd(fromStatus)) return fromStatus;
    }
    const fb = ShiprocketService.normalizeYmdDate(fallbackYmd);
    return fb && ShiprocketService.isPlausibleCourierPickupYmd(fb) ? fb : null;
  }

  /**
   * Courier list for route (same serviceability API as checkout).
   * @returns {{ success: boolean, couriers?: array, message?: string, mock?: boolean }}
   */
  async listCouriersForRoute(deliveryPincode, opts = {}) {
    const pincode = String(deliveryPincode || '').replace(/\D/g, '').slice(0, 6);
    const weight = Math.max(0.05, Number(opts.weightKg) || 0.5);
    const length = Math.max(1, Number(opts.lengthCm) || 1);
    const breadth = Math.max(1, Number(opts.widthCm) || 1);
    const height = Math.max(1, Number(opts.heightCm) || 1);
    const codAmount = Math.max(0, Number(opts.codAmount) || 0);

    if (pincode.length !== 6) {
      return { success: false, message: 'Valid 6-digit delivery pincode required' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        couriers: [
          {
            courier_company_id: 0,
            courier_name: 'Mock Courier',
            rate: 60,
            estimated_delivery_days: 3,
            cod: 1
          }
        ]
      };
    }

    const pickup = String(process.env.STORE_PINCODE || process.env.PICKUP_PINCODE || '560001').replace(/\D/g, '').slice(0, 6);
    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/courier/serviceability`,
        params: {
          pickup_postcode: pickup,
          delivery_postcode: pincode,
          weight,
          cod: codAmount > 0 ? 1 : 0,
          cod_amount: codAmount > 0 ? codAmount : undefined,
          length,
          breadth,
          height
        },
        timeout: 20000
      });
      if (!data) {
        return { success: false, message: 'Shiprocket auth failed' };
      }
      const list = data?.data?.available_courier_companies || data?.data?.available_courier_list || [];
      if (!Array.isArray(list) || list.length === 0) {
        return { success: false, message: 'No courier available for this route' };
      }
      return { success: true, couriers: list };
    } catch (err) {
      logger.error('[Shiprocket] listCouriersForRoute failed:', err.response?.data || err.message);
      return { success: false, message: ShiprocketService.formatAxiosError(err) };
    }
  }

  /**
   * Pick recommended courier_id: cheapest rate among COD-eligible (if COD) else all; tie-break by faster ETD.
   */
  pickRecommendedCourierId(couriers, { codRequired }) {
    const { pickCheapestActiveCourier } = require('../services/courierPolicy.service');
    const picked = pickCheapestActiveCourier(couriers, { codRequired });
    return picked?.courierCompanyId ?? null;
  }

  /**
   * POST /external/courier/assign/awb — panel "Ship Now" equivalent.
   * @see https://apidocs.shiprocket.in/
   */
  /**
   * @param {{ shipmentId: string|number, courierId?: number|null, reassign?: boolean }} opts
   * reassign: Shiprocket panel "Reassign Courier" — status "reassign" (once / 24h).
   */
  async assignAwb({ shipmentId, courierId = null, reassign = false }) {
    const sid = this.parseNumericShipmentId(shipmentId);
    if (!sid) {
      return { success: false, code: 'INVALID_SHIPMENT_ID', message: 'Valid shipment_id is required' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        awbCode: `MOCK-AWB-${sid}`,
        trackingNumber: `MOCK-AWB-${sid}`,
        courier: 'Mock Courier',
        labelUrl: null,
        providerStatus: reassign ? 'mock_reassigned' : 'mock_assigned',
        raw: { mock: true, reassign: Boolean(reassign) }
      };
    }
    if (courierId == null || !Number.isFinite(Number(courierId))) {
      return { success: false, code: 'COURIER_ID_REQUIRED', message: 'courier_id is required for assign AWB' };
    }
    try {
      const body = {
        shipment_id: sid,
        courier_id: Number(courierId)
      };
      if (reassign) {
        body.status = 'reassign';
      }
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/courier/assign/awb`,
        data: body,
        timeout: 30000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }

      const nested = data.response?.data && typeof data.response.data === 'object' ? data.response.data : {};
      const awbCode =
        data.awb_code ||
        nested.awb_code ||
        data.awb ||
        nested.awb ||
        null;
      const trackingNumber =
        data.tracking_number ||
        nested.tracking_number ||
        awbCode ||
        null;
      const courierName = data.courier_name || nested.courier_name || null;
      const labelUrl = data.label_url || nested.label_url || null;

      const awbAssignStatus = data.awb_assign_status != null ? Number(data.awb_assign_status) : null;
      const statusCode = data.status_code != null ? Number(data.status_code) : null;

      const hasAwb = Boolean(String(awbCode || trackingNumber || '').trim());
      /** Shiprocket often returns HTTP 200 with awb_assign_status 0 and a wallet / rules message when no AWB is issued. */
      const assignSucceeded = hasAwb || awbAssignStatus === 1;
      const errMsg =
        nested.awb_assign_error ||
        data.awb_error ||
        (typeof data.payload === 'string' ? data.payload : null) ||
        data.message ||
        'Shiprocket did not return an AWB. Recharge the Shiprocket wallet or check courier availability.';

      if (!assignSucceeded) {
        const walletish =
          statusCode === 350 ||
          /recharge|wallet|balance|insufficient/i.test(String(errMsg || ''));
        return {
          success: false,
          code: walletish ? 'SHIPROCKET_WALLET_OR_BALANCE' : 'ASSIGN_AWB_NOT_COMPLETED',
          message: errMsg,
          details: data,
          awbCode: null,
          trackingNumber: null,
          courier: null,
          labelUrl: null,
          providerStatus: 'assignment_failed',
          raw: data,
          mock: false
        };
      }

      return {
        success: true,
        awbCode: awbCode || null,
        trackingNumber: trackingNumber || null,
        courier: courierName,
        labelUrl,
        providerStatus: 'assigned',
        raw: data,
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] assignAwb failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'ASSIGN_AWB_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /**
   * POST /external/courier/generate/pickup — scheduled pickup (date required).
   * @see https://apidocs.shiprocket.in/
   */
  async schedulePickup({ shipmentId, pickupDate }) {
    const sid = this.parseNumericShipmentId(shipmentId);
    if (!sid) {
      return { success: false, code: 'INVALID_SHIPMENT_ID', message: 'Valid shipment_id is required' };
    }
    const dateStr = String(pickupDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return { success: false, code: 'INVALID_PICKUP_DATE', message: 'pickupDate must be YYYY-MM-DD' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        pickupDate: dateStr,
        providerStatus: 'pickup_scheduled_mock',
        raw: { mock: true }
      };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/courier/generate/pickup`,
        data: {
          shipment_id: sid,
          pickup_date: [dateStr]
        },
        timeout: 30000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      const confirmedDate = ShiprocketService.parsePickupDateFromScheduleResponse(data, null);
      return {
        success: true,
        requestedPickupDate: dateStr,
        pickupDate: confirmedDate,
        dateAdjusted: Boolean(confirmedDate && confirmedDate !== dateStr),
        providerStatus: data.pickup_status || data.status || 'pickup_scheduled',
        raw: data,
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] schedulePickup failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'PICKUP_SCHEDULE_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /**
   * POST /external/courier/generate/pickup — retry failed pickup (status: retry).
   * @see https://apidocs.shiprocket.in/
   */
  async retryPickup({ shipmentId }) {
    const sid = this.parseNumericShipmentId(shipmentId);
    if (!sid) {
      return { success: false, code: 'INVALID_SHIPMENT_ID', message: 'Valid shipment_id is required' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        providerStatus: 'pickup_retry_mock',
        raw: { mock: true, status: 'retry' }
      };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/courier/generate/pickup`,
        data: {
          shipment_id: sid,
          status: 'retry'
        },
        timeout: 30000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      const confirmedDate = ShiprocketService.parsePickupDateFromScheduleResponse(data, null);
      return {
        success: true,
        pickupDate: confirmedDate,
        providerStatus: data.pickup_status || data.status || 'pickup_scheduled',
        raw: data,
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] retryPickup failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'PICKUP_RETRY_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /**
   * GET /external/orders/show/{id} and accept only a payload that belongs to this channel order.
   * @returns {Promise<{ success: true, snapshot: object, raw: object, resolvedVia: string, lookupId: string }|null>}
   */
  async showForwardOrderByLookupId(lookupId, { channelOrderId, resolvedVia }) {
    const id = lookupId != null ? String(lookupId).trim() : '';
    if (!id) return null;
    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/orders/show/${encodeURIComponent(id)}`,
        timeout: 20000
      });
      if (!data) return null;
      const root = ShiprocketService.normalizeForwardOrderRoot(data);
      const snapshot = ShiprocketService.extractForwardOrderSnapshot(root);
      if (!snapshot) return null;
      if (!(snapshot.shiprocketOrderId || snapshot.shipmentId || snapshot.providerStatus)) {
        return null;
      }
      if (!showPayloadMatchesChannel(root, channelOrderId)) {
        logger.warn('[Shiprocket] orders/show payload channel mismatch; ignoring lookup', {
          lookupId: id,
          expectedChannelOrderId: channelOrderId || null,
          payloadChannelOrderId: readForwardOrderIdentity(root).channelOrderId || null
        });
        return null;
      }
      return {
        success: true,
        snapshot,
        raw: root,
        resolvedVia,
        lookupId: id
      };
    } catch (err) {
      logger.warn('[Shiprocket] fetchForwardOrderSnapshot show failed', {
        id,
        status: err.response?.status,
        message: err?.message
      });
      return null;
    }
  }

  /**
   * Official Shiprocket orders list lookup by exact channel_order_id.
   * Filter is preferred; search is the fallback. Fuzzy rows are discarded.
   */
  async listForwardOrdersByChannelOrderId(channelOrderId) {
    const channel = channelOrderId != null ? String(channelOrderId).trim() : '';
    if (!channel) return [];

    const queries = [
      { filter_by: 'channel_order_id', filter: channel, per_page: 50 },
      { search: channel, per_page: 50 }
    ];

    for (const query of queries) {
      try {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          params.set(key, String(value));
        }
        const data = await this.requestWithAuth({
          method: 'get',
          url: `${this.baseURL}/external/orders?${params.toString()}`,
          timeout: 20000
        });
        const rows = listRowsFromOrdersPayload(data);
        const picked = pickCurrentForwardOrderRow(rows, { channelOrderId: channel });
        if (picked) return rows;
      } catch (err) {
        logger.warn('[Shiprocket] channel order list lookup failed', {
          channelOrderId: channel,
          query,
          status: err.response?.status,
          message: err?.message
        });
      }
    }
    return [];
  }

  /**
   * GET /external/orders/show/{id} — full forward-order snapshot for DB sync.
   * Resolves the current live order: stored numeric id, then channel list, then channel show.
   * @returns {Promise<{ success: boolean, snapshot?: object, code?: string, message?: string }>}
   */
  async fetchForwardOrderSnapshot({ shiprocketOrderId, channelOrderId }) {
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }

    const channel = channelOrderId != null ? String(channelOrderId).trim() : '';
    const storedSrId = shiprocketOrderId != null ? String(shiprocketOrderId).trim() : '';
    const storedNumericId = isNumericShiprocketOrderId(storedSrId) ? storedSrId : '';

    if (storedNumericId) {
      const storedShow = await this.showForwardOrderByLookupId(storedNumericId, {
        channelOrderId: channel,
        resolvedVia: 'shiprocket_order_id'
      });
      if (storedShow) {
        const storedCancelled = isCancelledForwardOrder({
          status: storedShow.snapshot?.providerStatus || storedShow.raw?.status,
          status_code: storedShow.snapshot?.statusCode ?? storedShow.raw?.status_code
        });
        if (!storedCancelled || !channel) {
          return storedShow;
        }
        const rows = await this.listForwardOrdersByChannelOrderId(channel);
        const current = pickCurrentForwardOrderRow(rows, {
          channelOrderId: channel,
          storedShiprocketOrderId: storedNumericId
        });
        const currentId = readListRowOrderId(current);
        if (currentId && currentId !== storedNumericId && !isCancelledForwardOrder(current)) {
          const freshShow = await this.showForwardOrderByLookupId(currentId, {
            channelOrderId: channel,
            resolvedVia: 'channel_order_list'
          });
          if (freshShow) {
            logger.info('[Shiprocket] replaced cancelled shiprocketOrderId with live channel order', {
              channelOrderId: channel,
              staleShiprocketOrderId: storedNumericId,
              freshShiprocketOrderId: currentId
            });
            return freshShow;
          }
        }
        return storedShow;
      }
    }

    if (channel) {
      const rows = await this.listForwardOrdersByChannelOrderId(channel);
      const current = pickCurrentForwardOrderRow(rows, {
        channelOrderId: channel,
        storedShiprocketOrderId: storedNumericId
      });
      const currentId = readListRowOrderId(current);
      if (currentId && currentId !== storedNumericId) {
        const listShow = await this.showForwardOrderByLookupId(currentId, {
          channelOrderId: channel,
          resolvedVia: 'channel_order_list'
        });
        if (listShow) {
          if (storedNumericId && storedNumericId !== currentId) {
            logger.info('[Shiprocket] resolved live shiprocketOrderId from channel list', {
              channelOrderId: channel,
              staleShiprocketOrderId: storedNumericId,
              freshShiprocketOrderId: currentId
            });
          }
          return listShow;
        }
      } else if (currentId && currentId === storedNumericId) {
        const retryShow = await this.showForwardOrderByLookupId(currentId, {
          channelOrderId: channel,
          resolvedVia: 'channel_order_list'
        });
        if (retryShow) return retryShow;
      }

      const channelShow = await this.showForwardOrderByLookupId(channel, {
        channelOrderId: channel,
        resolvedVia: 'channel_order_id'
      });
      if (channelShow) return channelShow;
    }

    return {
      success: false,
      code: 'FORWARD_ORDER_LOOKUP_FAILED',
      message:
        'Could not load order details from Shiprocket. Confirm the channel order exists (custom order id), then Refresh. Stale Shiprocket numeric ids after cancel are ignored when the live channel order is found.',
      details: null
    };
  }

  /**
   * Raw GET /external/orders/show/{id} root. Used when the first lookup found the
   * order but address-score fields were missing from that payload.
   * @param {string|number} orderLookupId
   */
  async fetchForwardOrderShowRoot(orderLookupId) {
    if (!this.enabled) {
      return { success: false, raw: null, code: 'SHIPROCKET_DISABLED' };
    }
    const id = orderLookupId != null ? String(orderLookupId).trim() : '';
    if (!id) {
      return { success: false, raw: null, code: 'ORDER_LOOKUP_ID_REQUIRED' };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'get',
        url: `${this.baseURL}/external/orders/show/${encodeURIComponent(id)}`,
        timeout: 20000
      });
      if (!data) {
        return { success: false, raw: null, code: 'SHIPROCKET_AUTH_FAILED' };
      }
      const root = ShiprocketService.normalizeForwardOrderRoot(data);
      if (!root) {
        return { success: false, raw: null, code: 'EMPTY_SHOW_PAYLOAD' };
      }
      return { success: true, raw: root, lookupId: id };
    } catch (err) {
      logger.warn('[Shiprocket] fetchForwardOrderShowRoot failed', {
        id,
        status: err.response?.status,
        message: err?.message
      });
      return {
        success: false,
        raw: null,
        code: 'FORWARD_ORDER_SHOW_FAILED',
        message: err?.message || 'Shiprocket orders/show failed'
      };
    }
  }

  /** True when URL is Shiprocket tax invoice, not courier shipping label. */
  static isLikelyTaxInvoiceUrl(url) {
    const u = String(url || '').toLowerCase();
    if (!u.startsWith('http')) return false;
    return (
      /\/invoice|invoice\.pdf|print\/invoice|tax[-_]?invoice|gst[-_]?invoice/.test(u) ||
      (u.includes('invoice') && !u.includes('label'))
    );
  }

  static extractShippingLabelUrl(data) {
    if (!data) return null;
    if (typeof data === 'string' && /^https?:\/\//i.test(data)) {
      const s = data.trim();
      return ShiprocketService.isLikelyTaxInvoiceUrl(s) ? null : s;
    }
    if (Array.isArray(data)) {
      for (const row of data) {
        const u = ShiprocketService.extractShippingLabelUrl(row);
        if (u) return u;
      }
      return null;
    }
    if (typeof data !== 'object') return null;

    const direct =
      data.label_url ||
      data.labelUrl ||
      data.shipping_label_url ||
      data.shipping_label ||
      data.awb_label_url ||
      (Array.isArray(data.label_url) ? data.label_url[0] : null) ||
      (Array.isArray(data.data) && typeof data.data[0] === 'string' ? data.data[0] : null) ||
      (data.data && typeof data.data === 'object'
        ? data.data.label_url || data.data.shipping_label_url
        : null);
    if (direct && String(direct).trim() && !ShiprocketService.isLikelyTaxInvoiceUrl(direct)) {
      return String(direct).trim();
    }

    if (data.response) return ShiprocketService.extractShippingLabelUrl(data.response);
    if (data.data) return ShiprocketService.extractShippingLabelUrl(data.data);
    if (Array.isArray(data.labels)) {
      for (const row of data.labels) {
        const u = ShiprocketService.extractShippingLabelUrl(row);
        if (u) return u;
      }
    }
    return null;
  }

  /**
   * POST /external/courier/generate/label — courier shipping label (AWB sticker), NOT tax invoice.
   * Tax invoice is our GST HTML / Shiprocket print/invoice — separate from this.
   */
  async generateShippingLabel({ shiprocketOrderId, channelOrderId, shipmentId, expectedAwb } = {}) {
    let sid = this.parseNumericShipmentId(shipmentId);
    let resolvedOrderId = this.parseNumericShiprocketOrderId(shiprocketOrderId);

    if (!sid || !resolvedOrderId) {
      const lookup = await this.fetchForwardOrderSnapshot({ shiprocketOrderId, channelOrderId });
      if (lookup.success && lookup.snapshot) {
        if (!sid) sid = this.parseNumericShipmentId(lookup.snapshot.shipmentId);
        if (!resolvedOrderId) {
          resolvedOrderId = this.parseNumericShiprocketOrderId(lookup.snapshot.shiprocketOrderId);
        }
        const snapLabel = lookup.snapshot.labelUrl;
        const snapAwb = String(lookup.snapshot.awbCode || '').trim();
        // Only use the snapshot label if its AWB matches the expected AWB.
        // If expectedAwb is not provided, we skip this shortcut and always
        // call the generate endpoint to guarantee a fresh label.
        const awbMatches = expectedAwb
          ? snapAwb === String(expectedAwb).trim()
          : false;
        if (awbMatches && snapLabel && !ShiprocketService.isLikelyTaxInvoiceUrl(snapLabel)) {
          return {
            success: true,
            labelUrl: snapLabel,
            shiprocketOrderId: lookup.snapshot.shiprocketOrderId || null,
            shipmentId: sid ? String(sid) : null,
            raw: lookup.raw,
            mock: false,
            source: 'order_snapshot'
          };
        }
      }
    }

    if (!sid) {
      return {
        success: false,
        code: 'SHIPMENT_ID_REQUIRED',
        message:
          'shipment_id is required to generate a courier shipping label. Assign AWB (Ship now) first.'
      };
    }

    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        labelUrl: `https://example.invalid/mock-shipping-label-${sid}.pdf`,
        shiprocketOrderId: resolvedOrderId != null ? String(resolvedOrderId) : null,
        shipmentId: String(sid),
        raw: { mock: true }
      };
    }

    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/courier/generate/label`,
        data: { shipment_id: [sid] },
        timeout: 45000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      const labelUrl = ShiprocketService.extractShippingLabelUrl(data);
      if (!labelUrl) {
        return {
          success: false,
          code: 'LABEL_URL_MISSING',
          message:
            'Shiprocket did not return a shipping label URL. Generate manifest on Shiprocket if required, then retry.',
          details: data
        };
      }
      return {
        success: true,
        labelUrl,
        shiprocketOrderId: resolvedOrderId != null ? String(resolvedOrderId) : null,
        shipmentId: String(sid),
        raw: data,
        mock: false,
        source: 'generate_label'
      };
    } catch (err) {
      logger.error('[Shiprocket] generateShippingLabel failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'LABEL_GENERATE_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /** Normalize pickup-list lookup refs (shipment id, Shiprocket order id, channel order id). */
  static normalizePickupListRefs(refs) {
    if (refs == null) return {};
    if (typeof refs === 'number' || (typeof refs === 'string' && /^\d+$/.test(String(refs).trim()))) {
      return { shipmentId: refs };
    }
    return refs;
  }

  /** Collect shipment / order / channel ids on a pickup-list node (panel often lists order ids). */
  static collectReferenceIdsFromNode(node) {
    const shipmentIds = new Set();
    const orderIds = new Set();
    const channelIds = new Set();
    if (!node || typeof node !== 'object') {
      return { shipmentIds, orderIds, channelIds };
    }

    const addShip = (value) => {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) shipmentIds.add(n);
    };
    const addOrder = (value) => {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) orderIds.add(n);
    };
    const addChannel = (value) => {
      if (value == null) return;
      const s = String(value).trim();
      if (s) channelIds.add(s);
    };

    addShip(node.shipment_id);
    addShip(node.shipmentId);
    addOrder(node.id);
    addOrder(node.order_id);
    addOrder(node.shiprocket_order_id);
    addChannel(node.channel_order_id);

    for (const key of [
      'shipments',
      'shipment_ids',
      'shipmentIds',
      'shipment_data',
      'orders',
      'order_ids',
      'orderIds',
      'data'
    ]) {
      const arr = node[key];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (item == null) continue;
        if (typeof item === 'object') {
          addShip(item.shipment_id ?? item.shipmentId);
          addOrder(item.id ?? item.order_id ?? item.shiprocket_order_id);
          addChannel(item.channel_order_id);
        } else {
          addShip(item);
          addOrder(item);
          if (typeof item === 'string' && !/^\d+$/.test(item.trim())) {
            addChannel(item);
          }
        }
      }
    }
    return { shipmentIds, orderIds, channelIds };
  }

  /** @deprecated use collectReferenceIdsFromNode */
  static collectShipmentIdsFromNode(node) {
    return ShiprocketService.collectReferenceIdsFromNode(node).shipmentIds;
  }

  static nodeMatchesPickupRefs(node, refs) {
    const { shipmentIds, orderIds, channelIds } = ShiprocketService.collectReferenceIdsFromNode(node);
    const sid = Number(refs.shipmentId);
    const oid = Number(refs.shiprocketOrderId);
    const cid = refs.channelOrderId != null ? String(refs.channelOrderId).trim() : '';
    if (Number.isFinite(sid) && sid > 0 && shipmentIds.has(sid)) return true;
    if (Number.isFinite(oid) && oid > 0 && orderIds.has(oid)) return true;
    if (cid && channelIds.has(cid)) return true;
    return false;
  }

  static extractPickupIdFromBatchNode(node) {
    if (!node || typeof node !== 'object') return null;
    return ShiprocketService.normalizeShiprocketPickupId(node.pickup_id ?? node.pickupId ?? null);
  }

  /** Normalize Shiprocket pickup batch id to `SRPID-48421432`. */
  static normalizeShiprocketPickupId(value) {
    if (value == null || value === '') return null;
    const s = String(value).trim();
    if (!s) return null;
    const prefixed = /^SRPID[-\s]?(\d+)$/i.exec(s);
    if (prefixed) return `SRPID-${prefixed[1]}`;
    if (/^\d+$/.test(s)) return `SRPID-${s}`;
    return s;
  }

  static extractScheduledDateFromPickupBatchNode(node) {
    if (!node || typeof node !== 'object') return null;
    const fieldCandidates = [
      node.pickup_scheduled_date,
      node.pickup_schedule_date,
      node.scheduled_date
    ];
    for (const c of fieldCandidates) {
      const parsed = ShiprocketService.parseCourierPickupDateValue(c);
      if (parsed) return parsed;
    }
    const statusText = [
      node.pickup_status,
      node.pickup_status_text,
      node.pickup_status_label
    ]
      .filter(Boolean)
      .join(' ');
    const fromStatus = ShiprocketService.parsePickupDateFromHumanText(statusText);
    return fromStatus && ShiprocketService.isPlausibleCourierPickupYmd(fromStatus) ? fromStatus : null;
  }

  static scorePickupBatchNode(node) {
    const pickupIdStr = String(node?.pickup_id ?? node?.pickupId ?? '');
    const pickupStatus = String(node?.pickup_status || node?.pickup_status_text || '');
    let score = 0;
    if (/srpid/i.test(pickupIdStr)) score += 100;
    if (node?.pickup_scheduled_date) score += 20;
    if (/pickup\s*scheduled/i.test(pickupStatus)) score += 10;
    if (/pickup\s*completed|completed/i.test(pickupStatus)) score += 15;
    return score;
  }

  /**
   * Match panel "Pickups & Manifests" list — pickup batch (SRPID-…) contains many shipments.
   * Returns scheduled date and pickup id when the shipment/order ref matches a batch row.
   * @returns {{ pickupDate: string|null, pickupId: string|null, score: number }|null}
   */
  static findPickupBatchMatchInPickupListPayload(data, refs) {
    const r = ShiprocketService.normalizePickupListRefs(refs);
    const sid = Number(r.shipmentId);
    const oid = Number(r.shiprocketOrderId);
    const cid = r.channelOrderId != null ? String(r.channelOrderId).trim() : '';
    const hasRef =
      (Number.isFinite(sid) && sid > 0) ||
      (Number.isFinite(oid) && oid > 0) ||
      Boolean(cid);
    if (!hasRef) return null;

    let best = null;
    const queue = [data];
    const seen = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) queue.push(item);
        continue;
      }

      const { shipmentIds, orderIds } = ShiprocketService.collectReferenceIdsFromNode(node);
      const pickupIdStr = String(node.pickup_id ?? node.pickupId ?? '');
      const looksLikePickupBatch =
        /srpid/i.test(pickupIdStr) ||
        node.pickup_id != null ||
        node.pickupId != null ||
        (node.pickup_status && (shipmentIds.size > 0 || orderIds.size > 0)) ||
        (node.pickup_scheduled_date && (shipmentIds.size > 0 || orderIds.size > 0));

      if (looksLikePickupBatch && ShiprocketService.nodeMatchesPickupRefs(node, r)) {
        const scheduled = ShiprocketService.extractScheduledDateFromPickupBatchNode(node);
        const pickupId = ShiprocketService.extractPickupIdFromBatchNode(node);
        const plausibleDate =
          scheduled && ShiprocketService.isPlausibleCourierPickupYmd(scheduled) ? scheduled : null;
        const score =
          ShiprocketService.scorePickupBatchNode(node) +
          (plausibleDate ? 50 : 0) +
          (pickupId ? 30 : 0);

        if (pickupId || plausibleDate) {
          if (
            !best ||
            score > best.score ||
            (score === best.score && plausibleDate && (!best.pickupDate || plausibleDate > best.pickupDate))
          ) {
            best = { pickupDate: plausibleDate, pickupId, score };
          }
        }
      }

      for (const v of Object.values(node)) {
        if (v && typeof v === 'object') queue.push(v);
      }
    }
    return best;
  }

  /**
   * @deprecated use findPickupBatchMatchInPickupListPayload — date only
   */
  static findPickupDateInPickupListPayload(data, refs) {
    const match = ShiprocketService.findPickupBatchMatchInPickupListPayload(data, refs);
    return match?.pickupDate || null;
  }

  async fetchPickupBatchForShipment({ shipmentId, shiprocketOrderId, channelOrderId } = {}) {
    const sid = this.parseNumericShipmentId(shipmentId);
    const oid = this.parseNumericShiprocketOrderId(shiprocketOrderId);
    const cid = channelOrderId != null ? String(channelOrderId).trim() : '';
    if (!sid && !oid && !cid) {
      return { success: false, code: 'INVALID_REF', message: 'shipment_id or order id required' };
    }
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }

    const refs = { shipmentId: sid, shiprocketOrderId: oid, channelOrderId: cid };
    const baseAttempts = [
      { path: '/external/pickup/pickupids', params: { per_page: 100 } },
      { path: '/external/pickup', params: { per_page: 100 } }
    ];
    if (sid) {
      baseAttempts.unshift(
        { path: '/external/pickup/pickupids', params: { shipment_id: sid, per_page: 100 } },
        { path: '/external/pickup/pickupids', params: { shipment_ids: [sid], per_page: 100 } }
      );
    }
    if (oid) {
      baseAttempts.unshift({
        path: '/external/pickup/pickupids',
        params: { order_id: oid, per_page: 100 }
      });
    }

    for (const { path, params: baseParams } of baseAttempts) {
      for (let page = 1; page <= 15; page += 1) {
        try {
          const data = await this.requestWithAuth({
            method: 'get',
            url: `${this.baseURL}${path}`,
            params: { ...baseParams, page },
            timeout: 25000
          });
          const match = ShiprocketService.findPickupBatchMatchInPickupListPayload(data, refs);
          if (match && (match.pickupId || match.pickupDate)) {
            const plausibleDate =
              match.pickupDate && ShiprocketService.isPlausibleCourierPickupYmd(match.pickupDate)
                ? match.pickupDate
                : null;
            if (match.pickupId || plausibleDate) {
              return {
                success: true,
                pickupDate: plausibleDate,
                shiprocketPickupId: match.pickupId || null,
                source: path,
                raw: data
              };
            }
          }
          const rows = Array.isArray(data?.data)
            ? data.data
            : Array.isArray(data)
              ? data
              : [];
          if (rows.length < (baseParams.per_page || 100)) break;
        } catch (err) {
          logger.warn('[Shiprocket] fetchPickupDateForShipment failed', {
            path,
            page,
            shipmentId: sid,
            shiprocketOrderId: oid,
            status: err.response?.status,
            message: err?.message
          });
          break;
        }
      }
    }
    return {
      success: false,
      code: 'PICKUP_BATCH_NOT_IN_LIST',
      message: 'Pickup batch not found in Shiprocket pickup list'
    };
  }

  /** @deprecated use fetchPickupBatchForShipment */
  async fetchPickupDateForShipment(opts) {
    const res = await this.fetchPickupBatchForShipment(opts);
    if (!res.success) return res;
    if (!res.pickupDate) {
      return {
        success: false,
        code: 'PICKUP_DATE_NOT_IN_LIST',
        message: 'Pickup date not found in Shiprocket pickup list'
      };
    }
    return res;
  }

  /**
   * Authoritative courier pickup day — Shiprocket panel is source of truth (never admin UI date).
   * Priority: GET orders/show (pickup_scheduled_date) → pickup list API when available.
   */
  async resolveAuthoritativePickupDate({
    shipmentId,
    shiprocketOrderId,
    channelOrderId,
    allowPickupListFallback = true
  } = {}) {
    let sid = this.parseNumericShipmentId(shipmentId);
    const oid = this.parseNumericShiprocketOrderId(shiprocketOrderId);
    const cid = channelOrderId != null ? String(channelOrderId).trim() : '';

    const lookup = await this.fetchForwardOrderSnapshot({ shiprocketOrderId, channelOrderId });
    let listRes = null;

    const loadPickupListBatch = async () => {
      if (listRes) return listRes;
      listRes = await this.fetchPickupBatchForShipment({
        shipmentId: sid,
        shiprocketOrderId:
          oid ||
          (lookup.success
            ? this.parseNumericShiprocketOrderId(lookup.snapshot?.shiprocketOrderId)
            : null),
        channelOrderId: cid
      });
      return listRes;
    };

    if (lookup.success && lookup.snapshot) {
      if (!sid && lookup.snapshot.shipmentId) {
        sid = this.parseNumericShipmentId(lookup.snapshot.shipmentId);
      }
      if (lookup.snapshot.pickupScheduled === true) {
        const fromShow =
          lookup.snapshot.pickupDate ||
          (lookup.raw
            ? ShiprocketService.extractStrictPickupScheduledDateFromOrderShow(lookup.raw)
            : null);
        if (fromShow && ShiprocketService.isPlausibleCourierPickupYmd(fromShow)) {
          const batch = allowPickupListFallback ? await loadPickupListBatch() : null;
          return {
            success: true,
            pickupDate: fromShow,
            shiprocketPickupId: batch?.shiprocketPickupId || null,
            source: 'orders_show',
            shipmentId: sid
          };
        }
      }
      if (lookup.snapshot.pickupScheduled === false || allowPickupListFallback === false) {
        return {
          success: false,
          pickupDate: null,
          shiprocketPickupId: null,
          source: 'orders_show_no_pickup',
          shipmentId: sid
        };
      }
    }

    const batch = await loadPickupListBatch();
    if (batch?.success && (batch.pickupDate || batch.shiprocketPickupId)) {
      return {
        success: true,
        pickupDate: batch.pickupDate || null,
        shiprocketPickupId: batch.shiprocketPickupId || null,
        source: 'pickup_list',
        shipmentId: sid
      };
    }

    return { success: false, pickupDate: null, shiprocketPickupId: null, source: 'none', shipmentId: sid };
  }

  isPickupAlreadyScheduledMessage(message) {
    return ShiprocketService.isPickupAlreadyScheduledMessage(message);
  }

  parsePickupDateFromScheduleResponse(raw, fallbackYmd) {
    return ShiprocketService.parsePickupDateFromScheduleResponse(raw, fallbackYmd);
  }

  isLikelyTaxInvoiceUrl(url) {
    return ShiprocketService.isLikelyTaxInvoiceUrl(url);
  }

  normalizeYmdDate(value) {
    return ShiprocketService.normalizeYmdDate(value);
  }

  normalizeShiprocketPickupId(value) {
    return ShiprocketService.normalizeShiprocketPickupId(value);
  }

  isPlausibleCourierPickupYmd(ymd, opts) {
    return ShiprocketService.isPlausibleCourierPickupYmd(ymd, opts);
  }

  parseCourierPickupDateValue(value) {
    return ShiprocketService.parseCourierPickupDateValue(value);
  }

  parsePickupDateFromHumanText(value) {
    return ShiprocketService.parsePickupDateFromHumanText(value);
  }

  /**
   * When we stored Shiprocket order id but not shipment_id, resolve shipment_id via orders/show.
   */
  async fetchShipmentIdForForwardOrder({ shiprocketOrderId, channelOrderId }) {
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }
    const lookup = await this.fetchForwardOrderSnapshot({ shiprocketOrderId, channelOrderId });
    if (lookup.success && lookup.snapshot?.shipmentId) {
      return {
        success: true,
        shipmentId: lookup.snapshot.shipmentId,
        shiprocketOrderId: lookup.snapshot.shiprocketOrderId || null,
        raw: lookup.raw
      };
    }
    return {
      success: false,
      code: 'SHIPMENT_ID_LOOKUP_FAILED',
      message:
        lookup.message ||
        'Could not read shipment_id from Shiprocket. If the order is waiting for courier selection on Shiprocket, finish that there or retry after saving.'
    };
  }

  /**
   * Load pickup locations / schedule rules from Shiprocket (panel preferences).
   * Tries documented external settings paths until one succeeds.
   */
  async fetchPickupLocationsRaw() {
    if (!this.enabled) {
      return { success: false, code: 'SHIPROCKET_DISABLED', message: 'Shiprocket is disabled' };
    }
    const nickname = this.getConfiguredPickupLocationNickname();
    const paths = [
      '/external/settings/company/pickup',
      '/external/settings/company/pickupaddress',
      '/external/settings/company/pickup-address',
      '/external/settings/company/getpickup'
    ];

    let best = null;
    let bestScore = -1;

    for (const path of paths) {
      try {
        const data = await this.requestWithAuth({
          method: 'get',
          url: `${this.baseURL}${path}`,
          timeout: 20000
        });
        if (!data) continue;

        const parsed = pickupCalendarUtil.parsePickupPreferencesFromPayload(data, {
          pickupLocationNickname: nickname
        });
        const score =
          (parsed.hasScheduleRules ? 100 : 0) +
          (parsed.locationRecordFound ? 20 : 0) +
          parsed.blockedWeekdays.length * 2 +
          parsed.holidays.length;

        if (score > bestScore) {
          bestScore = score;
          best = { raw: data, path, parsed };
        }
      } catch (err) {
        logger.warn('[Shiprocket] fetchPickupLocationsRaw failed', {
          path,
          status: err.response?.status,
          message: err?.message
        });
      }
    }

    if (best) {
      return { success: true, raw: best.raw, path: best.path, parsed: best.parsed };
    }

    return {
      success: false,
      code: 'PICKUP_SETTINGS_UNAVAILABLE',
      message: 'Could not load pickup schedule settings from Shiprocket.'
    };
  }

  /**
   * Pickup days off / holidays as configured in Shiprocket panel (cached 1h).
   */
  async getPickupSchedulePreferences({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.pickupPreferencesCache.preferences &&
      now - this.pickupPreferencesCache.at < PICKUP_PREFS_CACHE_MS
    ) {
      return { success: true, preferences: this.pickupPreferencesCache.preferences };
    }

    const nickname = this.getConfiguredPickupLocationNickname();
    let preferences = {
      pickupLocationNickname: nickname || null,
      blockedWeekdays: [],
      holidays: [],
      hasScheduleRules: false,
      source: 'none',
      locationRecordFound: false
    };

    if (this.enabled) {
      const api = await this.fetchPickupLocationsRaw();
      if (api.success) {
        const parsed =
          api.parsed ||
          pickupCalendarUtil.parsePickupPreferencesFromPayload(api.raw, {
            pickupLocationNickname: nickname
          });
        preferences = { ...preferences, ...parsed, apiPath: api.path };
      }
    }

    if (this.enabled && !preferences.hasScheduleRules) {
      logger.warn(
        '[Shiprocket] Pickup schedule fields were not found in API responses. ' +
          'Only preferences saved in the Shiprocket panel can drive closed days — verify pickup location settings in Shiprocket.'
      );
    }

    this.pickupPreferencesCache = { at: now, preferences };
    return { success: true, preferences };
  }

  /** Calendar of allowed pickup dates for admin date picker (from Shiprocket rules). */
  async getPickupCalendar({ daysAhead = 45, forceRefresh = false } = {}) {
    const prefsRes = await this.getPickupSchedulePreferences({ forceRefresh });
    const preferences = prefsRes.preferences || {
      blockedWeekdays: [],
      holidays: [],
      hasScheduleRules: false,
      source: 'none'
    };
    const calendar = pickupCalendarUtil.buildPickupCalendar(preferences, { daysAhead });
    return {
      success: true,
      preferences,
      calendar
    };
  }

  /** Validate admin-selected date against Shiprocket pickup rules. */
  async validatePickupDateForSchedule(pickupDateYmd) {
    const ymd = pickupCalendarUtil.normalizeYmd(pickupDateYmd);
    if (!ymd) {
      return { ok: false, code: 'INVALID_PICKUP_DATE', message: 'pickupDate must be YYYY-MM-DD' };
    }
    const prefsRes = await this.getPickupSchedulePreferences();
    const preferences = prefsRes.preferences;
    if (!preferences?.hasScheduleRules) {
      return { ok: true, date: ymd, preferences };
    }
    const check = pickupCalendarUtil.isPickupDateAllowed(preferences, ymd);
    if (!check.allowed) {
      return {
        ok: false,
        code: 'PICKUP_DATE_NOT_ALLOWED',
        message: check.reason || 'This pickup date is not available in your Shiprocket settings.',
        date: ymd,
        preferences
      };
    }
    return { ok: true, date: ymd, preferences };
  }

  static extractManifestUrl(data) {
    if (!data) return null;
    if (typeof data === 'string' && /^https?:\/\//i.test(data)) return data.trim();
    if (Array.isArray(data)) {
      for (const row of data) {
        const u = ShiprocketService.extractManifestUrl(row);
        if (u) return u;
      }
      return null;
    }
    if (typeof data !== 'object') return null;
    const direct =
      data.url ||
      data.manifest_url ||
      data.manifestUrl ||
      (Array.isArray(data.data) && typeof data.data[0] === 'string' ? data.data[0] : null) ||
      (data.data && typeof data.data === 'object' ? data.data.url || data.data.manifest_url : null);
    if (direct && String(direct).trim()) return String(direct).trim();
    if (data.response) return ShiprocketService.extractManifestUrl(data.response);
    if (data.data) return ShiprocketService.extractManifestUrl(data.data);
    return null;
  }

  /**
   * POST /external/manifests/generate — create manifest for shipment(s).
   */
  async generateManifest({ shipmentId }) {
    const sid = this.parseNumericShipmentId(shipmentId);
    if (!sid) {
      return { success: false, code: 'INVALID_SHIPMENT_ID', message: 'Valid shipment_id is required' };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        manifestUrl: `https://example.invalid/mock-manifest-${sid}.pdf`,
        raw: { mock: true }
      };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/manifests/generate`,
        data: { shipment_id: [sid] },
        timeout: 45000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      const manifestUrl = ShiprocketService.extractManifestUrl(data);
      return {
        success: true,
        manifestUrl,
        raw: data,
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] generateManifest failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'MANIFEST_GENERATE_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /**
   * POST /external/orders/print/manifest — print manifest PDF URL (after generate).
   */
  async printManifest({ shiprocketOrderId, channelOrderId }) {
    let numericOrderId = this.parseNumericShiprocketOrderId(shiprocketOrderId);
    if (!numericOrderId && (channelOrderId || shiprocketOrderId)) {
      const lookup = await this.fetchForwardOrderSnapshot({ shiprocketOrderId, channelOrderId });
      if (lookup.success && lookup.snapshot?.shiprocketOrderId) {
        numericOrderId = this.parseNumericShiprocketOrderId(lookup.snapshot.shiprocketOrderId);
      }
    }
    if (!numericOrderId) {
      return {
        success: false,
        code: 'SHIPROCKET_ORDER_ID_REQUIRED',
        message: 'Shiprocket order id is required to print a manifest.'
      };
    }
    if (!this.enabled) {
      return {
        success: true,
        mock: true,
        manifestUrl: `https://example.invalid/mock-manifest-order-${numericOrderId}.pdf`,
        raw: { mock: true }
      };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/orders/print/manifest`,
        data: { order_ids: [numericOrderId] },
        timeout: 45000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      const manifestUrl = ShiprocketService.extractManifestUrl(data);
      return {
        success: true,
        manifestUrl,
        shiprocketOrderId: String(numericOrderId),
        raw: data,
        mock: false
      };
    } catch (err) {
      logger.error('[Shiprocket] printManifest failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'MANIFEST_PRINT_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }

  /**
   * Read-only: extract RTO reverse freight (₹) from Shiprocket order/shipment JSON.
   * Prefers RTO-specific keys only — never treats forward freight / COD as RTO.
   * Does not call any write APIs.
   * @param {object|null|undefined} payload
   * @returns {number|null}
   */
  static extractRtoFreightInrFromPayload(payload) {
    try {
      if (!payload || typeof payload !== 'object') return null;

      const pickMoney = (v) => {
        if (v == null || v === '') return null;
        if (typeof v === 'object' && !Array.isArray(v)) {
          const nested =
            v.rto_amount ??
            v.rto_charge ??
            v.amount ??
            v.value ??
            v.charge ??
            v.charges;
          return pickMoney(nested);
        }
        const n = Number(String(v).replace(/,/g, '').replace(/[^\d.-]/g, ''));
        if (!Number.isFinite(n) || n < 0.01) return null;
        return roundMoney2(n);
      };

      const EXACT_KEYS = new Set([
        'rto_amount',
        'rto_charge',
        'rto_charges',
        'rto_freight',
        'rto_freight_charge',
        'rto_freight_charges',
        'charged_weight_amount_rto',
        'rtofreightcharge',
        'freight_charge_rto',
        'rto_applied_amount',
        'applied_rto_charge',
        'rto_shipping_charge',
        'rto_shipping_charges'
      ]);

      const isExcludedKey = (lk) =>
        /risk|score|predict|awb|status|reason|address|cod|wallet|on_hold|onhold|excess_weight|forward|fwd/.test(
          lk
        );

      const looksLikeRtoFreightKey = (key) => {
        const lk = String(key || '')
          .toLowerCase()
          .replace(/[\s-]+/g, '_');
        if (!lk || isExcludedKey(lk)) return false;
        if (EXACT_KEYS.has(lk)) return true;
        if (/rto/.test(lk) && /(amount|charge|freight|shipping)/.test(lk)) return true;
        return false;
      };

      const queue = [payload];
      const seen = new Set();
      let steps = 0;
      while (queue.length && steps < 60) {
        steps += 1;
        const node = queue.shift();
        if (!node || typeof node !== 'object') continue;
        if (seen.has(node)) continue;
        seen.add(node);

        if (Array.isArray(node)) {
          for (const item of node.slice(0, 30)) {
            if (item && typeof item === 'object') queue.push(item);
          }
          continue;
        }

        for (const [key, val] of Object.entries(node)) {
          if (looksLikeRtoFreightKey(key)) {
            const money = pickMoney(val);
            if (money != null) return money;
          }
          if (val && typeof val === 'object' && seen.size < 100) {
            queue.push(val);
          }
        }
      }
      return null;
    } catch (err) {
      logger.warn('[Shiprocket] extractRtoFreightInrFromPayload failed', { message: err?.message });
      return null;
    }
  }

  /**
   * Read-only GET: resolve RTO reverse freight for an existing shipment/order.
   * Uses shipments/{id} then orders/show — never mutates Shiprocket state.
   * @param {{ shipmentId?: string|number|null, shiprocketOrderId?: string|number|null, channelOrderId?: string|null }} refs
   * @returns {Promise<{ success: boolean, rtoFreightInr: number|null, source?: string|null, code?: string, message?: string }>}
   */
  async fetchRtoFreightCharge(refs = {}) {
    try {
      if (!this.enabled) {
        return {
          success: false,
          rtoFreightInr: null,
          deliveryFreightInr: null,
          deliveryCodFeeInr: null,
          code: 'SHIPROCKET_DISABLED',
          message: 'Shiprocket is disabled'
        };
      }

      const shipmentId = this.parseNumericShipmentId(refs.shipmentId);
      const orderIds = [refs.shiprocketOrderId, refs.channelOrderId]
        .map((x) => (x != null ? String(x).trim() : ''))
        .filter(Boolean);

      const pack = (data, source) => {
        const rtoFreightInr = ShiprocketService.extractRtoFreightInrFromPayload(data);
        const split = ShiprocketService.extractDeliveryChargeSplitFromPayload(data);
        return {
          success: rtoFreightInr != null || split.freightInr != null || split.codFeeInr != null,
          rtoFreightInr,
          deliveryFreightInr: split.freightInr,
          deliveryCodFeeInr: split.codFeeInr,
          source
        };
      };

      if (shipmentId) {
        try {
          const data = await this.requestWithAuth({
            method: 'get',
            url: `${this.baseURL}/external/shipments/${encodeURIComponent(shipmentId)}`,
            timeout: 15000
          });
          const packed = pack(data, 'shipments_show');
          if (packed.success) return packed;
        } catch (err) {
          logger.warn('[Shiprocket] fetchRtoFreightCharge shipments failed', {
            shipmentId,
            status: err.response?.status,
            message: err?.message
          });
        }
      }

      for (const id of [...new Set(orderIds)]) {
        try {
          const data = await this.requestWithAuth({
            method: 'get',
            url: `${this.baseURL}/external/orders/show/${encodeURIComponent(id)}`,
            timeout: 15000
          });
          const root = ShiprocketService.normalizeForwardOrderRoot(data);
          const packed = pack(root || data, 'orders_show');
          if (packed.success) return packed;
        } catch (err) {
          logger.warn('[Shiprocket] fetchRtoFreightCharge orders/show failed', {
            id,
            status: err.response?.status,
            message: err?.message
          });
        }
      }

      return {
        success: false,
        rtoFreightInr: null,
        deliveryFreightInr: null,
        deliveryCodFeeInr: null,
        code: 'RTO_FREIGHT_NOT_FOUND',
        message: 'RTO freight amount not present in Shiprocket response yet'
      };
    } catch (err) {
      logger.warn('[Shiprocket] fetchRtoFreightCharge unexpected error', { message: err?.message });
      return {
        success: false,
        rtoFreightInr: null,
        deliveryFreightInr: null,
        deliveryCodFeeInr: null,
        code: 'RTO_FREIGHT_LOOKUP_FAILED',
        message: err?.message || 'Failed to fetch RTO freight'
      };
    }
  }

  /**
   * POST /external/orders/cancel — cancel before dispatch (Shiprocket-side).
   * @param {{ ids: (string|number)[] }} shiprocketIds — Shiprocket order ids (numeric) as returned by create/adhoc.
   */
  async cancelShiprocketOrders(shiprocketIds = []) {
    const ids = (Array.isArray(shiprocketIds) ? shiprocketIds : [])
      .map((x) => Number(String(x).trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) {
      return { success: false, code: 'SHIPROCKET_IDS_REQUIRED', message: 'At least one Shiprocket order id is required' };
    }
    if (!this.enabled) {
      return { success: true, mock: true, raw: { cancelled: ids } };
    }
    try {
      const data = await this.requestWithAuth({
        method: 'post',
        url: `${this.baseURL}/external/orders/cancel`,
        data: { ids },
        timeout: 30000
      });
      if (!data) {
        return { success: false, code: 'SHIPROCKET_AUTH_FAILED', message: 'Shiprocket auth failed' };
      }
      return { success: true, raw: data, mock: false };
    } catch (err) {
      logger.error('[Shiprocket] cancelShiprocketOrders failed:', err.response?.data || err.message);
      return {
        success: false,
        code: 'SHIPROCKET_CANCEL_FAILED',
        message: ShiprocketService.formatAxiosError(err),
        details: err.response?.data || null
      };
    }
  }
}

const shiprocketService = new ShiprocketService();
// Expose static helpers on the singleton so controllers can call them safely.
shiprocketService.formatProviderError = ShiprocketService.formatProviderError;
shiprocketService.formatAxiosError = ShiprocketService.formatAxiosError;
module.exports = shiprocketService;
