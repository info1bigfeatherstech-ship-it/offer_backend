'use strict';

/**
 * Dropshipper-facing catalog serializers.
 * Never expose ecomm/wholesale as the payable price.
 */

const {
  isVariantDropshipListed,
  hasDropshipPricingConfig,
  mongoDropshipCatalogListFilter,
  normalizeProductCode
} = require('./dropshipCatalog');

function safeNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Dropship display shipping — real catalog values only.
 * Does NOT invent 0.5kg / 1cm defaults (those are for checkout weight math).
 */
function shippingForDropshipDisplay(variant, product) {
  const fromVariant = variant?.shipping;
  const fromProduct = product?.shipping;
  const pick = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const weight = safeNumber(raw.weight ?? raw.weightKg, null);
    const dims = raw.dimensions && typeof raw.dimensions === 'object' ? raw.dimensions : raw;
    const length = safeNumber(dims.length ?? dims.lengthCm, null);
    const width = safeNumber(dims.width ?? dims.widthCm, null);
    const height = safeNumber(dims.height ?? dims.heightCm, null);
    if (weight == null && length == null && width == null && height == null) return null;
    return {
      weight: weight != null && weight > 0 ? weight : null,
      dimensions: {
        length: length != null && length > 0 ? length : null,
        width: width != null && width > 0 ? width : null,
        height: height != null && height > 0 ? height : null
      }
    };
  };
  // Prefer product-level shipping for primary catalog truth (admin Edit Product form)
  return pick(fromProduct) || pick(fromVariant) || null;
}

function pickImages(variant, product) {
  const variantImages = Array.isArray(variant?.images) ? variant.images : [];
  if (variantImages.length) {
    return variantImages
      .slice()
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
      .map((img, idx) => ({
        url: img.url,
        altText: img.altText || '',
        order: img.order != null ? img.order : idx,
        publicId: img.publicId || null
      }))
      .filter((img) => Boolean(img.url));
  }
  // Fallback: no product-level gallery on Product model beyond variants — return empty
  return [];
}

function stockMeta(variant) {
  const track = variant?.inventory?.trackInventory !== false;
  const qty = safeNumber(variant?.inventory?.quantity, 0) ?? 0;
  const low = safeNumber(variant?.inventory?.lowStockThreshold, 5) ?? 5;
  if (!track) {
    return { trackInventory: false, quantity: null, stockStatus: 'in_stock' };
  }
  if (qty <= 0) {
    return { trackInventory: true, quantity: qty, stockStatus: 'out_of_stock' };
  }
  if (qty <= low) {
    return { trackInventory: true, quantity: qty, stockStatus: 'low_stock' };
  }
  return { trackInventory: true, quantity: qty, stockStatus: 'in_stock' };
}

/**
 * Suggested retail from ecomm prices — display/margin hint ONLY.
 * Must never be used as dropship checkout price.
 */
function suggestedRetailFromVariant(variant) {
  const sale = safeNumber(variant?.price?.sale, null);
  const base = safeNumber(variant?.price?.base, null);
  if (sale != null && sale > 0 && (base == null || sale < base)) return sale;
  if (base != null && base > 0) return base;
  return null;
}

function serializeDropshipperVariant(variant, product, { detailed = false } = {}) {
  if (!isVariantDropshipListed(variant)) return null;

  const dropshipPrice = safeNumber(variant?.price?.dropshipBase, null);
  if (dropshipPrice == null || dropshipPrice <= 0) return null;

  const images = pickImages(variant, product);
  const stock = stockMeta(variant);
  const title = String(variant.title || product.title || product.name || '').trim();
  const description = String(
    variant.description != null && variant.description !== ''
      ? variant.description
      : product.description || ''
  );

  const base = {
    id: String(variant._id || ''),
    productId: String(product._id || ''),
    productSlug: product.slug,
    productName: product.name,
    productCode: variant.productCode,
    sku: variant.sku || null,
    title,
    /** Payable price for dropshipper → OWB */
    dropshipPrice,
    /**
     * Optional market hint from ecomm (NOT payable).
     * FE may show margin estimate only.
     */
    suggestedRetailPrice: suggestedRetailFromVariant(variant),
    currency: 'INR',
    attributes: Array.isArray(variant.attributes)
      ? variant.attributes
          .filter((a) => a && a.key && a.value)
          .map((a) => ({ key: a.key, value: a.value }))
      : [],
    thumbnail: images[0]?.url || null,
    images: images.map((img) => img.url),
    ...stock,
    category: product.category
      ? {
          id: String(product.category._id || product.category),
          name: product.category.name || null,
          slug: product.category.slug || null
        }
      : null,
    brand: product.brand || null
  };

  if (!detailed) return base;

  const shipping = shippingForDropshipDisplay(variant, product) || {};
  return {
    ...base,
    description,
    imageDetails: images,
    shipping: {
      weight: shipping.weight != null ? shipping.weight : null,
      dimensions: {
        length: shipping.dimensions?.length != null ? shipping.dimensions.length : null,
        width: shipping.dimensions?.width != null ? shipping.dimensions.width : null,
        height: shipping.dimensions?.height != null ? shipping.dimensions.height : null
      }
    },
    hsnCode: product.hsnCode || null,
    gstRate: product.gstRate != null ? product.gstRate : null,
    isFragile: product.isFragile === true,
    downloadPack: {
      productName: product.name,
      productCode: variant.productCode,
      title,
      description,
      dropshipPrice,
      suggestedRetailPrice: base.suggestedRetailPrice,
      attributes: base.attributes,
      images: images.map((img) => ({ url: img.url, altText: img.altText })),
      shipping: {
        weightKg: shipping.weight != null ? shipping.weight : null,
        lengthCm: shipping.dimensions?.length != null ? shipping.dimensions.length : null,
        widthCm: shipping.dimensions?.width != null ? shipping.dimensions.width : null,
        heightCm: shipping.dimensions?.height != null ? shipping.dimensions.height : null
      }
    }
  };
}

function serializeDropshipperProductCard(product) {
  const variants = (product.variants || [])
    .map((v) => serializeDropshipperVariant(v, product, { detailed: false }))
    .filter(Boolean);

  if (!variants.length) return null;

  const minPrice = Math.min(...variants.map((v) => v.dropshipPrice));
  const maxPrice = Math.max(...variants.map((v) => v.dropshipPrice));
  const suggestedRetailPrice = Math.max(
    0,
    ...variants.map((v) => safeNumber(v.suggestedRetailPrice, 0) || 0)
  );
  const bestMargin = Math.max(
    0,
    ...variants.map((v) => {
      const retail = safeNumber(v.suggestedRetailPrice, 0) || 0;
      const cost = safeNumber(v.dropshipPrice, 0) || 0;
      return retail > 0 ? retail - cost : 0;
    })
  );

  return {
    id: String(product._id),
    slug: product.slug,
    name: product.name,
    title: product.title || product.name,
    brand: product.brand || null,
    category: product.category
      ? {
          id: String(product.category._id || product.category),
          name: product.category.name || null,
          slug: product.category.slug || null
        }
      : null,
    thumbnail: variants[0]?.thumbnail || null,
    dropshipPriceMin: minPrice,
    dropshipPriceMax: maxPrice,
    /** Best MSRP among listed variants — used for margin sort / FE MSRP. */
    suggestedRetailPrice: suggestedRetailPrice > 0 ? suggestedRetailPrice : null,
    bestMargin,
    variantCount: variants.length,
    variants,
    createdAt: product.createdAt || null,
    updatedAt: product.updatedAt || null
  };
}

function serializeDropshipperProductDetail(product) {
  const variants = (product.variants || [])
    .map((v) => serializeDropshipperVariant(v, product, { detailed: true }))
    .filter(Boolean);

  if (!variants.length) return null;

  return {
    id: String(product._id),
    slug: product.slug,
    name: product.name,
    title: product.title || product.name,
    description: product.description || '',
    brand: product.brand || null,
    category: product.category
      ? {
          id: String(product.category._id || product.category),
          name: product.category.name || null,
          slug: product.category.slug || null
        }
      : null,
    hsnCode: product.hsnCode || null,
    gstRate: product.gstRate != null ? product.gstRate : null,
    isFragile: product.isFragile === true,
    variants
  };
}

module.exports = {
  mongoDropshipCatalogListFilter,
  normalizeProductCode,
  isVariantDropshipListed,
  hasDropshipPricingConfig,
  serializeDropshipperVariant,
  serializeDropshipperProductCard,
  serializeDropshipperProductDetail
};
