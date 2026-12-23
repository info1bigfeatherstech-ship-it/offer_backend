'use strict';

/**
 * Isolated dropship order create + Razorpay initiation.
 * Does not use ecomm/wholesale cart or CheckoutQuote.
 * Online (prepaid) only — COD is rejected.
 */

const mongoose = require('mongoose');
const Razorpay = require('razorpay');
const Product = require('../../models/Product');
const Order = require('../../models/Order');
const Address = require('../../models/Address');
const {
  roundMoney2,
  calculateTax,
  aggregateShipping
} = require('../../services/checkoutComputation.service');
const { overlayExternalStockOnProducts } = require('../../services/inventoryStockOverlay.service');
const {
  reserveCheckoutStock,
  releaseOrderStockHold
} = require('../../services/orderStockBridge.service');
const { allocateUniqueOrderId, orderIdsForDigitSuffix } = require('../../utils/orderId');
const { buildShippingWeightSnapshotFromCheckoutLines } = require('../../utils/shippingWeightSnapshot');
const { resolveVariantShipping } = require('../../utils/variantCatalogFields');
const { validatePhysicalAddressForSave } = require('../../utils/addressValidation');
const paymentHoldExpiryService = require('../../services/paymentHoldExpiry.service');
const { buildCustomerVisibleOrdersFilter } = require('../../utils/orderPaymentState');
const shippingProviderSettingsService = require('../../services/shippingProviderSettings.service');
const { SHIPPING_PROVIDERS } = require('../../constants/shippingProviders');
const logger = require('../../utils/logger');
const {
  isVariantDropshipListed,
  normalizeProductCode
} = require('../utils/dropshipCatalog');
const { checkServiceability } = require('./serviceability.service');
const dropshipCustomerService = require('./dropshipCustomer.service');

const DROPSHIP_STOREFRONT = 'dropship';
const MAX_LINES = 30;
const MAX_QTY_PER_LINE = 99;
const MAX_REF_LEN = 64;
const MAX_PRODUCT_NAME_LEN = 200;
const MAX_THUMBNAIL_URL_LEN = 500;

function createError(statusCode, code, message, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Lean display snapshot for order items — name + one thumbnail URL only.
 * Caps lengths so payloads cannot bloat the orders collection.
 */
function resolveItemDisplaySnapshot(product, variant) {
  const productName =
    String(product?.name || product?.title || variant?.title || '')
      .trim()
      .slice(0, MAX_PRODUCT_NAME_LEN) || null;

  let thumbnail = null;
  const variantImages = Array.isArray(variant?.images) ? variant.images : [];
  if (variantImages.length) {
    const sorted = variantImages
      .slice()
      .sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0));
    const url = sorted.find((img) => img && String(img.url || '').trim())?.url;
    if (url) {
      thumbnail = String(url).trim().slice(0, MAX_THUMBNAIL_URL_LEN) || null;
    }
  }

  return { productName, thumbnail };
}

function getRazorpayClient() {
  const key_id = String(process.env.RAZORPAY_KEY_ID || '').trim();
  const key_secret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!key_id || !key_secret) {
    return { client: null, missingEnv: true };
  }
  return {
    client: new Razorpay({ key_id, key_secret }),
    missingEnv: false
  };
}

function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw createError(400, 'VALIDATION_ERROR', 'items must be a non-empty array');
  }
  if (rawItems.length > MAX_LINES) {
    throw createError(400, 'VALIDATION_ERROR', `Maximum ${MAX_LINES} line items allowed`);
  }

  const merged = new Map();
  for (const row of rawItems) {
    const productCode = normalizeProductCode(row?.productCode || row?.sku || row?.code);
    if (!productCode) {
      throw createError(400, 'VALIDATION_ERROR', 'Each item requires productCode');
    }
    const qty = Number(row?.quantity ?? row?.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) {
      throw createError(
        400,
        'VALIDATION_ERROR',
        `quantity for ${productCode} must be an integer 1–${MAX_QTY_PER_LINE}`
      );
    }
    merged.set(productCode, (merged.get(productCode) || 0) + qty);
  }

  return [...merged.entries()].map(([productCode, quantity]) => ({ productCode, quantity }));
}

function normalizeDropshipRef(value) {
  if (value == null || value === '') return null;
  const ref = String(value).trim().slice(0, MAX_REF_LEN);
  return ref || null;
}

const DROPSHIP_CUSTOMER_EMAIL_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9._%+-]{0,62}[a-zA-Z0-9])?@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z]{2,})+$/;

function normalizeCustomerEmail(raw) {
  const email = String(raw || '')
    .trim()
    .toLowerCase();
  if (!email) {
    throw createError(400, 'VALIDATION_ERROR', 'Customer email is required');
  }
  if (email.length > 120 || email.includes('..') || !DROPSHIP_CUSTOMER_EMAIL_RE.test(email)) {
    throw createError(400, 'VALIDATION_ERROR', 'Customer email must be a valid email address');
  }
  return email;
}

function parseOptionalPackageOverride(pkg) {
  if (!pkg || typeof pkg !== 'object') return null;
  const weightKg = Number(pkg.weightKg ?? pkg.weight);
  const lengthCm = Number(pkg.lengthCm ?? pkg.length ?? pkg.l);
  const widthCm = Number(pkg.widthCm ?? pkg.breadthCm ?? pkg.breadth ?? pkg.width ?? pkg.b);
  const heightCm = Number(pkg.heightCm ?? pkg.height ?? pkg.h);
  if (
    ![weightKg, lengthCm, widthCm, heightCm].every((n) => Number.isFinite(n) && n > 0)
  ) {
    throw createError(
      400,
      'VALIDATION_ERROR',
      'package requires positive weightKg, lengthCm, widthCm, heightCm'
    );
  }
  return {
    weightKg: Math.max(0.05, weightKg),
    lengthCm,
    widthCm,
    heightCm
  };
}

/**
 * Resolve dropship-listed variants by productCode and price with dropshipBase only.
 */
async function resolveDropshipLines(items) {
  const codes = items.map((i) => i.productCode);
  const products = await Product.find({
    'variants.productCode': { $in: codes }
  }).exec();

  await overlayExternalStockOnProducts(products, {
    storefront: 'ecomm',
    logContext: 'dropshipOrder.resolve'
  });

  const byCode = new Map();
  for (const product of products) {
    for (const variant of product.variants || []) {
      const code = normalizeProductCode(variant.productCode);
      if (code) byCode.set(code, { product, variant });
    }
  }

  const lines = [];
  const orderItems = [];
  let subtotal = 0;

  for (const item of items) {
    const hit = byCode.get(item.productCode);
    if (!hit) {
      throw createError(404, 'VARIANT_NOT_FOUND', `Variant ${item.productCode} not found`);
    }
    const { product, variant } = hit;
    if (!isVariantDropshipListed(variant)) {
      throw createError(
        400,
        'DROPSHIP_NOT_LISTED',
        `${item.productCode} is not available for dropship`
      );
    }
    const dropshipPrice = Number(variant.price?.dropshipBase);
    if (!Number.isFinite(dropshipPrice) || dropshipPrice <= 0) {
      throw createError(
        400,
        'DROPSHIP_PRICE_MISSING',
        `${item.productCode} has no valid dropship price`
      );
    }
    if (variant.inventory?.trackInventory !== false) {
      const qty = Number(variant.inventory?.quantity) || 0;
      if (qty < item.quantity) {
        throw createError(
          409,
          'INSUFFICIENT_STOCK',
          `${product.name || item.productCode} has only ${qty} in stock`,
          { productCode: item.productCode, available: qty, requested: item.quantity }
        );
      }
    }

    const itemTotal = roundMoney2(dropshipPrice * item.quantity);
    subtotal = roundMoney2(subtotal + itemTotal);
    const resolvedShipping = resolveVariantShipping(variant, product);

    lines.push({
      product,
      variant,
      quantity: item.quantity,
      itemTotal,
      resolvedShipping,
      unitPrice: dropshipPrice
    });

    const display = resolveItemDisplaySnapshot(product, variant);

    orderItems.push({
      productId: product._id,
      variantId: variant._id,
      productCode: item.productCode,
      productName: display.productName,
      thumbnail: display.thumbnail,
      quantity: item.quantity,
      priceSnapshot: {
        base: dropshipPrice,
        sale: dropshipPrice,
        total: itemTotal
      },
      variantAttributesSnapshot: Array.isArray(variant.attributes)
        ? variant.attributes.map((a) => ({
            key: a?.key != null ? String(a.key) : '',
            value: a?.value != null ? String(a.value) : ''
          }))
        : [],
      userType: 'normal',
      hsnCode: product.hsnCode || null,
      gstRate: product.gstRate != null ? product.gstRate : null,
      isFragile: Boolean(product.isFragile)
    });
  }

  const dims = aggregateShipping(lines);
  const tax = calculateTax(lines);

  return {
    lines,
    orderItems,
    subtotal,
    tax,
    dims,
    totalWeight: dims.weightKg
  };
}

async function quoteDropshipOrder(input = {}) {
  const items = normalizeItems(input.items);
  const evaluated = await resolveDropshipLines(items);

  const customerPincode = String(
    input.customerPincode ||
      input.deliveryPincode ||
      input.pincode ||
      input.customer?.postalCode ||
      ''
  ).replace(/\D/g, '');

  let shipping = null;
  if (/^\d{6}$/.test(customerPincode) && input.warehousePincode) {
    const pkg = parseOptionalPackageOverride(input.package) || {
      weightKg: evaluated.dims.weightKg,
      lengthCm: evaluated.dims.lengthCm,
      widthCm: evaluated.dims.widthCm,
      heightCm: evaluated.dims.heightCm
    };
    const svc = await checkServiceability({
      customerPincode,
      warehousePincode: input.warehousePincode,
      ...pkg,
      paymentMode: 'prepaid',
      orderAmount: evaluated.subtotal,
      storefront: 'ecomm'
    });
    shipping = svc.quotes?.prepaid || null;
    if (!shipping?.isDeliverable) {
      throw createError(
        400,
        'NOT_SERVICEABLE',
        shipping?.message || 'Delivery not available for this pincode',
        { serviceability: svc }
      );
    }
  }

  const deliveryCharges = shipping ? roundMoney2(shipping.deliveryCharges || 0) : null;
  const amountPayable =
    deliveryCharges != null
      ? roundMoney2(evaluated.subtotal + deliveryCharges + evaluated.tax)
      : null;

  return {
    storefront: DROPSHIP_STOREFRONT,
    paymentMethod: 'online',
    items: evaluated.lines.map((l) => ({
      productCode: normalizeProductCode(l.variant.productCode),
      productName: l.product.name || l.product.title || null,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      lineTotal: l.itemTotal
    })),
    package: parseOptionalPackageOverride(input.package) || {
      weightKg: evaluated.dims.weightKg,
      lengthCm: evaluated.dims.lengthCm,
      widthCm: evaluated.dims.widthCm,
      heightCm: evaluated.dims.heightCm
    },
    subtotal: evaluated.subtotal,
    tax: evaluated.tax,
    discount: 0,
    deliveryCharges,
    amountPayable,
    shipping,
    currency: 'INR'
  };
}

async function createDropshipOrder({ userId, dropshipperId, body }) {
  const partnerId =
    dropshipperId && mongoose.Types.ObjectId.isValid(String(dropshipperId))
      ? dropshipperId
      : null;
  const ownerId =
    userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : partnerId;
  if (!ownerId || !partnerId) {
    throw createError(401, 'UNAUTHORIZED', 'Authenticated dropshipper required to place dropship order');
  }
  userId = ownerId;

  const paymentMethod = String(body?.paymentMethod || 'online').toLowerCase().trim();
  if (paymentMethod !== 'online') {
    throw createError(400, 'COD_NOT_ALLOWED', 'Dropship orders support online payment only');
  }

  const items = normalizeItems(body?.items);
  const dropshipRef = normalizeDropshipRef(body?.dropshipRef || body?.ref || body?.tag);
  const warehousePincode = body?.warehousePincode || body?.pickupPincode;
  if (!warehousePincode) {
    throw createError(400, 'VALIDATION_ERROR', 'warehousePincode is required');
  }

  const addressCheck = validatePhysicalAddressForSave(body?.customer || body?.address || {});
  if (!addressCheck.ok) {
    throw createError(400, addressCheck.code || 'ADDRESS_VALIDATION_FAILED', addressCheck.message, {
      errors: addressCheck.errors
    });
  }

  const customerEmail = normalizeCustomerEmail(body?.customer?.email || body?.email);

  const evaluated = await resolveDropshipLines(items);
  const pkg =
    parseOptionalPackageOverride(body?.package) || {
      weightKg: evaluated.dims.weightKg,
      lengthCm: evaluated.dims.lengthCm,
      widthCm: evaluated.dims.widthCm,
      heightCm: evaluated.dims.heightCm
    };

  const svc = await checkServiceability({
    customerPincode: addressCheck.data.postalCode,
    warehousePincode,
    ...pkg,
    paymentMode: 'prepaid',
    orderAmount: evaluated.subtotal,
    storefront: 'ecomm'
  });
  const prepaid = svc.quotes?.prepaid;
  if (!prepaid?.isDeliverable) {
    throw createError(
      400,
      'NOT_SERVICEABLE',
      prepaid?.message || 'Delivery not available for this pincode',
      { serviceability: svc }
    );
  }

  const deliveryCharges = roundMoney2(prepaid.deliveryCharges || 0);
  const tax = evaluated.tax;
  const subtotal = evaluated.subtotal;
  const discount = 0;
  const totalAmount = roundMoney2(subtotal + deliveryCharges + tax - discount);
  if (!(totalAmount > 0)) {
    throw createError(400, 'INVALID_TOTAL', 'Order total must be greater than zero');
  }

  let orderShippingProvider = prepaid.shippingProvider || null;
  if (orderShippingProvider !== 'shipmozo' && orderShippingProvider !== 'shiprocket') {
    try {
      orderShippingProvider = await shippingProviderSettingsService.getActiveProviderForNewOrders(
        'ecomm'
      );
    } catch (_) {
      orderShippingProvider = SHIPPING_PROVIDERS.SHIPROCKET;
    }
  }

  const shippingWeightSnapshot = buildShippingWeightSnapshotFromCheckoutLines({
    lines: evaluated.lines,
    totalWeightKg: pkg.weightKg,
    dims: {
      lengthCm: pkg.lengthCm,
      widthCm: pkg.widthCm,
      heightCm: pkg.heightCm
    }
  });

  const session = await mongoose.startSession();
  session.startTransaction();

  let candidateOrderId = null;
  let order = null;
  let inventoryHold = null;

  try {
    const addressDoc = new Address({
      userId,
      storefront: 'ecomm',
      ...addressCheck.data,
      addressType: 'other',
      isGift: false,
      deliveryInstructions: String(
        body?.customer?.deliveryInstructions || body?.deliveryInstructions || ''
      ).trim(),
      isDefault: false
    });
    await addressDoc.save({ session });

    candidateOrderId = await allocateUniqueOrderId({
      storefront: DROPSHIP_STOREFRONT,
      userType: 'normal',
      maxAttempts: 32,
      isSuffixTaken: async (digits) => {
        const ids = orderIdsForDigitSuffix(digits);
        return Boolean(await Order.exists({ orderId: { $in: ids } }).session(session));
      }
    });

    inventoryHold = await reserveCheckoutStock({
      orderId: candidateOrderId,
      storefront: 'ecomm', // inventory API only knows ecomm|wholesale; DS uses shared warehouse
      lines: evaluated.lines.map((l) => ({
        product: l.product,
        variant: l.variant,
        quantity: l.quantity
      })),
      session
    });

    const razorpayChargePaise = Math.round(totalAmount * 100);

    order = new Order({
      orderId: candidateOrderId,
      userId,
      items: evaluated.orderItems,
      subtotal,
      deliveryCharges,
      deliveryFreightInr:
        prepaid.freightInr != null ? roundMoney2(Number(prepaid.freightInr)) : deliveryCharges,
      deliveryCodFeeInr: 0,
      tax,
      discount,
      totalAmount,
      address: addressDoc._id,
      addressSnapshot: addressDoc.toObject(),
      userType: 'normal',
      storefront: DROPSHIP_STOREFRONT,
      dropshipMeta: {
        ref: dropshipRef,
        placedByUserId: userId,
        dropshipperId: partnerId,
        customerPhone: addressCheck.data.phone,
        customerName: addressCheck.data.fullName,
        customerEmail
      },
      shippingProvider: orderShippingProvider,
      inventoryHold,
      orderStatus: 'pending',
      paymentStatus: 'pending',
      amountPaidInr: 0,
      balanceDueInr: totalAmount,
      appliedCoupon: { code: null, discount: 0 },
      paymentInfo: {
        method: 'online',
        status: 'initiated',
        amountPaise: razorpayChargePaise,
        splitMode: 'full',
        advancePercent: null,
        balanceCollectionMethod: 'online',
        fullOrderAmountPaise: razorpayChargePaise,
        channel: 'dropship',
        sessions: []
      },
      shippingSnapshot: {
        courierName: prepaid.courierName || null,
        estimatedDays: prepaid.estimatedDays || null,
        courierCompanyId:
          prepaid.courierCompanyId != null && Number.isFinite(Number(prepaid.courierCompanyId))
            ? Number(prepaid.courierCompanyId)
            : null,
        shipmozoCourierId:
          orderShippingProvider === 'shipmozo' &&
          prepaid.courierCompanyId != null &&
          Number.isFinite(Number(prepaid.courierCompanyId))
            ? Number(prepaid.courierCompanyId)
            : null,
        provider: orderShippingProvider,
        pickupsAutomaticallyScheduled: null
      },
      shippingWeightSnapshot,
      paymentHoldExpiresAt: new Date(Date.now() + paymentHoldExpiryService.getPaymentHoldMs())
    });

    await order.save({ session });
    await session.commitTransaction();
    session.endSession();
  } catch (err) {
    await session.abortTransaction().catch(() => {});
    session.endSession();
    if (candidateOrderId && inventoryHold?.inventoryReserved) {
      try {
        const stub = { orderId: candidateOrderId, inventoryHold, storefront: 'ecomm', items: [] };
        await releaseOrderStockHold(stub);
      } catch (releaseErr) {
        logger.warn('[dropshipOrder] release after failed create', {
          orderId: candidateOrderId,
          message: releaseErr?.message
        });
      }
    }
    if (err?.code === 11000) {
      throw createError(503, 'ORDER_ID_GENERATION_FAILED', 'Could not allocate unique order ID');
    }
    throw err;
  }

  // Soft CRM upsert after commit — never blocks Razorpay or rolls back the order
  if (order) {
    await dropshipCustomerService.maybeUpsertFromOrder(order, {
      email: customerEmail
    });
  }

  // Razorpay after commit (same pattern as ecomm checkout)
  const { client: razorpay, missingEnv } = getRazorpayClient();
  if (missingEnv) {
    logger.error('[dropshipOrder] Razorpay env missing');
    return {
      order,
      razorpayOrder: null,
      razorpayError: true,
      razorpayErrorDetail: {
        description: 'Server env: set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET',
        code: 'MISSING_RAZORPAY_ENV'
      }
    };
  }

  try {
    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(totalAmount * 100),
      currency: 'INR',
      receipt: order.orderId.slice(0, 40),
      payment_capture: 1,
      notes: {
        orderId: order.orderId,
        userId: String(userId),
        dropshipperId: String(partnerId),
        channel: 'dropship',
        dropshipRef: dropshipRef || ''
      }
    });

    order.paymentInfo.razorpayOrderId = razorpayOrder.id;
    order.paymentInfo.amountPaise = razorpayOrder.amount;
    order.paymentInfo.status = 'created';
    order.paymentInfo.sessions = [
      {
        razorpayOrderId: razorpayOrder.id,
        expectedAmountPaise: Number(razorpayOrder.amount),
        status: 'created'
      }
    ];
    order.markModified('paymentInfo');
    await order.save();

    return { order, razorpayOrder, razorpayError: false };
  } catch (razorpayError) {
    logger.error('[dropshipOrder] Razorpay create failed', {
      orderId: order.orderId,
      message: razorpayError?.message
    });
    const bodyErr = razorpayError && (razorpayError.error || razorpayError);
    return {
      order,
      razorpayOrder: null,
      razorpayError: true,
      razorpayErrorDetail: {
        description:
          (bodyErr && (bodyErr.description || bodyErr.message)) ||
          razorpayError?.message ||
          'Razorpay API rejected the request',
        code: bodyErr?.code || null,
        statusCode: razorpayError?.statusCode != null ? razorpayError.statusCode : null
      }
    };
  }
}

/**
 * Public-safe carrier scan rows for dropshipper UI.
 * Strips internal/provider noise; never invents events; caps list size.
 * Read-only — does not mutate Mongo docs.
 */
function sanitizeTrackingEventsForDropship(rawEvents, { max = 20 } = {}) {
  const list = Array.isArray(rawEvents) ? rawEvents : [];
  const cap = Math.min(40, Math.max(1, Number(max) || 20));
  const out = [];

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const status = String(ev.status || ev.current_status || '').trim();
    const description = String(
      ev.description ||
        ev.activity ||
        ev.message ||
        ev.remarks ||
        ev.comment ||
        ev.status_code_description ||
        ''
    ).trim();
    const location = String(ev.location || ev.city || '').trim();
    const atRaw =
      ev.at ??
      ev.timestamp ??
      ev.time ??
      ev.date ??
      ev.datetime ??
      ev.status_time ??
      null;
    let at = null;
    if (atRaw != null && atRaw !== '') {
      if (atRaw instanceof Date && !Number.isNaN(atRaw.getTime())) {
        at = atRaw.toISOString();
      } else {
        let s = String(atRaw).trim();
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T');
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) at = d.toISOString();
        else at = String(atRaw).trim().slice(0, 40) || null;
      }
    }
    if (!status && !description && !at) continue;
    out.push({
      status: status ? status.slice(0, 120) : null,
      description: description ? description.slice(0, 280) : null,
      location: location ? location.slice(0, 120) : null,
      at
    });
  }

  // Newest first for UI; keep only last `cap` after sort by time when possible
  out.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : 0;
    const tb = b.at ? Date.parse(b.at) : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });

  // Collapse near-duplicate carrier scans (e.g. Shiprocket "Custom Order" on every sync)
  const isNoisyStatus = (status, description) => {
    const s = String(status || description || '')
      .toLowerCase()
      .trim();
    return (
      s === 'custom order' ||
      s === 'new' ||
      s === 'order placed' ||
      s === 'shipment update' ||
      /cancelled_on_shiprocket|cancelled on shiprocket/.test(s)
    );
  };

  const deduped = [];
  for (const ev of out) {
    const t = ev.at ? Date.parse(ev.at) : NaN;
    const statusKey = String(ev.status || '').toLowerCase();
    const descKey = String(ev.description || '').toLowerCase();
    const last = deduped[deduped.length - 1];

    if (
      last &&
      String(last.status || '').toLowerCase() === statusKey &&
      String(last.description || '').toLowerCase() === descKey &&
      isNoisyStatus(ev.status, ev.description)
    ) {
      continue;
    }

    const isDup = deduped.some((prev) => {
      const sameStatus =
        String(prev.status || '').toLowerCase() === statusKey;
      const sameDesc =
        String(prev.description || '').toLowerCase() === descKey;
      if (!sameStatus || !sameDesc) return false;
      const tp = prev.at ? Date.parse(prev.at) : NaN;
      if (Number.isFinite(t) && Number.isFinite(tp)) {
        const windowMs = isNoisyStatus(ev.status, ev.description)
          ? 6 * 60 * 60 * 1000
          : 30 * 60 * 1000;
        return Math.abs(t - tp) <= windowMs;
      }
      return (
        String(prev.location || '').toLowerCase() ===
        String(ev.location || '').toLowerCase()
      );
    });
    if (!isDup) deduped.push(ev);
  }

  return deduped.slice(0, cap);
}

function serializeDropshipOrder(order) {
  if (!order) return null;
  const o = typeof order.toObject === 'function' ? order.toObject() : order;
  const si = o.shipmentInfo || null;
  return {
    orderId: o.orderId,
    storefront: o.storefront,
    orderStatus: o.orderStatus,
    paymentStatus: o.paymentStatus,
    subtotal: o.subtotal,
    tax: o.tax,
    discount: o.discount,
    deliveryCharges: o.deliveryCharges,
    totalAmount: o.totalAmount,
    amountPaidInr: o.amountPaidInr,
    balanceDueInr: o.balanceDueInr,
    paymentHoldExpiresAt: o.paymentHoldExpiresAt,
    dropshipMeta: o.dropshipMeta || null,
    items: (o.items || []).map((it) => {
      const thumbnail = it.thumbnail || null;
      return {
        productCode: it.productCode,
        productName: it.productName || null,
        /** Canonical snapshot field */
        thumbnail,
        /** FE normalizeBackendOrder also reads `image` */
        image: thumbnail,
        quantity: it.quantity,
        priceSnapshot: it.priceSnapshot
      };
    }),
    shippingSnapshot: o.shippingSnapshot || null,
    shippingProvider: o.shippingProvider || null,
    shipmentInfo: si
      ? {
          awbCode: si.awbCode || null,
          trackingNumber: si.trackingNumber || null,
          courier: si.courier || null,
          providerStatus: si.providerStatus || null,
          estimatedDelivery: si.estimatedDelivery || null,
          shippedAt: si.shippedAt || null,
          outForDeliveryAt: si.outForDeliveryAt || null,
          deliveredAt: si.deliveredAt || null,
          labelDownloaded: Boolean(si.labelDownloaded),
          /** Sanitized carrier scans only — no raw provider payloads */
          trackingEvents: sanitizeTrackingEventsForDropship(si.rawEvents, { max: 20 })
        }
      : null,
    addressSnapshot: o.addressSnapshot
      ? {
          fullName: o.addressSnapshot.fullName,
          phone: o.addressSnapshot.phone,
          city: o.addressSnapshot.city,
          state: o.addressSnapshot.state,
          postalCode: o.addressSnapshot.postalCode
        }
      : null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt
  };
}

/**
 * Read-only enrich for legacy dropship orders that predate name/thumbnail snapshots.
 * Mutates lean order docs in memory only — does not write to MongoDB.
 */
async function attachMissingItemDisplaySnapshots(orders) {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  if (!list.length) return;

  const codesNeeded = new Set();
  for (const o of list) {
    for (const it of o.items || []) {
      const missingName = !String(it.productName || '').trim();
      const missingThumb = !String(it.thumbnail || '').trim();
      if (!missingName && !missingThumb) continue;
      const code = normalizeProductCode(it.productCode);
      if (code) codesNeeded.add(code);
    }
  }
  if (!codesNeeded.size) return;

  const products = await Product.find({
    'variants.productCode': { $in: [...codesNeeded] }
  })
    .select('name title variants.productCode variants.title variants.images')
    .lean();

  const byCode = new Map();
  for (const product of products) {
    for (const variant of product.variants || []) {
      const code = normalizeProductCode(variant.productCode);
      if (!code || byCode.has(code)) continue;
      byCode.set(code, resolveItemDisplaySnapshot(product, variant));
    }
  }

  for (const o of list) {
    for (const it of o.items || []) {
      const code = normalizeProductCode(it.productCode);
      const snap = code ? byCode.get(code) : null;
      if (!snap) continue;
      if (!String(it.productName || '').trim() && snap.productName) {
        it.productName = snap.productName;
      }
      if (!String(it.thumbnail || '').trim() && snap.thumbnail) {
        it.thumbnail = snap.thumbnail;
      }
    }
  }
}

async function listDropshipOrdersForUser(userId, { page = 1, limit = 20, ref } = {}) {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 20));
  const filter = {
    storefront: DROPSHIP_STOREFRONT,
    $or: [
      { userId },
      { 'dropshipMeta.placedByUserId': userId },
      { 'dropshipMeta.dropshipperId': userId }
    ]
  };
  const refNorm = normalizeDropshipRef(ref);
  if (refNorm) filter['dropshipMeta.ref'] = refNorm;

  const customerFilter = buildCustomerVisibleOrdersFilter(filter);

  const [rows, total] = await Promise.all([
    Order.find(customerFilter)
      .sort({ createdAt: -1 })
      .skip((p - 1) * l)
      .limit(l)
      .lean(),
    Order.countDocuments(customerFilter)
  ]);

  await attachMissingItemDisplaySnapshots(rows);

  return {
    orders: rows.map(serializeDropshipOrder),
    page: p,
    limit: l,
    total,
    totalPages: Math.ceil(total / l) || 1
  };
}

async function getDropshipOrderForUser(userId, orderId) {
  const order = await Order.findOne(
    buildCustomerVisibleOrdersFilter({
      orderId: String(orderId || '').trim(),
      storefront: DROPSHIP_STOREFRONT,
      $or: [
        { userId },
        { 'dropshipMeta.placedByUserId': userId },
        { 'dropshipMeta.dropshipperId': userId }
      ]
    })
  ).lean();
  if (order) {
    await attachMissingItemDisplaySnapshots([order]);
  }
  return order;
}

async function listAdminDropshipOrders({
  page = 1,
  limit = 20,
  ref,
  q,
  paymentStatus,
  orderStatus,
  dropshipperId,
  from,
  to
} = {}) {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 20));
  const filter = { storefront: DROPSHIP_STOREFRONT };

  const refNorm = normalizeDropshipRef(ref);
  if (refNorm) filter['dropshipMeta.ref'] = refNorm;

  if (paymentStatus) filter.paymentStatus = String(paymentStatus).toLowerCase().trim();
  if (orderStatus) filter.orderStatus = String(orderStatus).toLowerCase().trim();

  // Scope to one partner (ObjectId + string — legacy-safe)
  const partnerRaw = dropshipperId != null ? String(dropshipperId).trim() : '';
  if (partnerRaw) {
    if (!mongoose.Types.ObjectId.isValid(partnerRaw)) {
      const err = new Error('Invalid dropshipper id');
      err.statusCode = 400;
      err.code = 'INVALID_DROPSHIPPER_ID';
      throw err;
    }
    const partnerOid = new mongoose.Types.ObjectId(partnerRaw);
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { 'dropshipMeta.dropshipperId': partnerOid },
          { 'dropshipMeta.dropshipperId': partnerRaw }
        ]
      }
    ];
  }

  const fromDate = from ? new Date(from) : null;
  const toDate = to ? new Date(to) : null;
  if (fromDate && !Number.isNaN(fromDate.getTime())) {
    filter.createdAt = filter.createdAt || {};
    fromDate.setHours(0, 0, 0, 0);
    filter.createdAt.$gte = fromDate;
  }
  if (toDate && !Number.isNaN(toDate.getTime())) {
    filter.createdAt = filter.createdAt || {};
    toDate.setHours(23, 59, 59, 999);
    filter.createdAt.$lte = toDate;
  }

  const query = String(q || '').trim();
  if (query) {
    const safe = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchOr = [
      { orderId: { $regex: safe, $options: 'i' } },
      { 'dropshipMeta.ref': { $regex: safe, $options: 'i' } },
      { 'dropshipMeta.customerPhone': { $regex: safe, $options: 'i' } },
      { 'dropshipMeta.customerName': { $regex: safe, $options: 'i' } },
      { 'addressSnapshot.postalCode': { $regex: safe, $options: 'i' } }
    ];
    filter.$and = [...(filter.$and || []), { $or: searchOr }];
  }

  const [rows, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((p - 1) * l)
      .limit(l)
      .lean(),
    Order.countDocuments(filter)
  ]);

  await attachMissingItemDisplaySnapshots(rows);

  return {
    orders: rows.map(serializeDropshipOrder),
    page: p,
    limit: l,
    total,
    totalPages: Math.ceil(total / l) || 1
  };
}

async function getAdminDropshipOrder(orderId) {
  const order = await Order.findOne({
    orderId: String(orderId || '').trim(),
    storefront: DROPSHIP_STOREFRONT
  }).lean();
  if (order) {
    await attachMissingItemDisplaySnapshots([order]);
  }
  return order;
}

module.exports = {
  DROPSHIP_STOREFRONT,
  quoteDropshipOrder,
  createDropshipOrder,
  serializeDropshipOrder,
  attachMissingItemDisplaySnapshots,
  listDropshipOrdersForUser,
  getDropshipOrderForUser,
  listAdminDropshipOrders,
  getAdminDropshipOrder,
  getRazorpayClient
};
