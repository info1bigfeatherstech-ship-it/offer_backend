'use strict';

const catalogService = require('../services/catalog.service');

function sendError(res, error, fallbackMessage) {
  const status = error.statusCode || 500;
  if (status >= 500) {
    console.error('dropshipper catalog:', error);
  }
  return res.status(status).json({
    success: false,
    code: error.code || (status === 500 ? 'DROPSHIP_CATALOG_ERROR' : 'DROPSHIP_ERROR'),
    message: error.message || fallbackMessage
  });
}

/**
 * GET /api/dropshipper/catalog/products
 */
const listProducts = async (req, res) => {
  try {
    const inStockOnly =
      req.query.inStockOnly === 'true' ||
      req.query.inStockOnly === '1' ||
      req.query.inStockOnly === true;

    const result = await catalogService.listCatalogProducts({
      page: req.query.page,
      limit: req.query.limit,
      q: req.query.q || req.query.search,
      categoryId: req.query.categoryId || req.query.category,
      inStockOnly,
      sort: req.query.sort
    });

    return res.status(200).json({
      success: true,
      message: 'Dropship catalog fetched successfully',
      ...result
    });
  } catch (error) {
    return sendError(res, error, 'Failed to fetch dropship catalog');
  }
};

/**
 * GET /api/dropshipper/catalog/products/:slug
 */
const getProductBySlug = async (req, res) => {
  try {
    const product = await catalogService.getCatalogProductBySlug(req.params.slug);
    return res.status(200).json({
      success: true,
      message: 'Dropship product fetched successfully',
      product
    });
  } catch (error) {
    return sendError(res, error, 'Failed to fetch dropship product');
  }
};

/**
 * GET /api/dropshipper/catalog/variants/:productCode
 */
const getVariantByProductCode = async (req, res) => {
  try {
    const data = await catalogService.getCatalogVariantByProductCode(
      req.params.productCode
    );
    return res.status(200).json({
      success: true,
      message: 'Dropship variant fetched successfully',
      ...data
    });
  } catch (error) {
    return sendError(res, error, 'Failed to fetch dropship variant');
  }
};

/**
 * GET /api/dropshipper/catalog/variants/:productCode/download-pack
 */
const getVariantDownloadPack = async (req, res) => {
  try {
    const data = await catalogService.getVariantDownloadPack(req.params.productCode);
    return res.status(200).json({
      success: true,
      message: 'Download pack ready',
      ...data
    });
  } catch (error) {
    return sendError(res, error, 'Failed to build download pack');
  }
};

const ALLOWED_IMAGE_HOSTS = new Set([
  'res.cloudinary.com',
  'images.unsplash.com'
]);

/** Cloudinary + Cloudflare R2 public buckets (new catalog uploads). */
function isAllowedCatalogImageHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  if (ALLOWED_IMAGE_HOSTS.has(host)) return true;
  if (host.endsWith('.cloudinary.com')) return true;
  // Cloudflare R2 public.dev / custom domains used for product media
  if (host.endsWith('.r2.dev')) return true;
  if (host.endsWith('.r2.cloudflarestorage.com')) return true;
  return false;
}

/**
 * GET /api/dropshipper/catalog/image-proxy?url=
 * Same-origin image fetch for catalogue PDF embedding (avoids browser CORS/canvas taint).
 * Required for R2-hosted assets which do not send Access-Control-Allow-Origin.
 */
const proxyCatalogImage = async (req, res) => {
  try {
    const raw = String(req.query.url || '').trim();
    if (!raw) {
      return res.status(400).json({ success: false, message: 'url is required' });
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return res.status(400).json({ success: false, message: 'invalid url' });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return res.status(400).json({ success: false, message: 'invalid protocol' });
    }
    const host = String(parsed.hostname || '').toLowerCase();
    if (!isAllowedCatalogImageHost(host)) {
      return res.status(403).json({ success: false, message: 'host not allowed' });
    }

    const upstream = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: { Accept: 'image/*,*/*' }
    });
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        success: false,
        message: `upstream image failed (${upstream.status})`
      });
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    if (!/^image\//i.test(contentType) && !/octet-stream/i.test(contentType)) {
      return res.status(415).json({ success: false, message: 'not an image' });
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    return res.status(200).send(buf);
  } catch (error) {
    return sendError(res, error, 'Failed to proxy catalog image');
  }
};

module.exports = {
  listProducts,
  getProductBySlug,
  getVariantByProductCode,
  getVariantDownloadPack,
  proxyCatalogImage
};
