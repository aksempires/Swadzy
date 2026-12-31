/**
 * SWADZY V4.0.3 — SHARED FRONTEND PRICING & VARIANT HELPERS
 * Keeps menu cards, customization modal, dish search cards, cart & checkout
 * 100% consistent with server-side `src/pricing.js`.
 */

export const DEFAULT_PRICE_POINT_STEP_PAISE = 1000;
export const MARKUP_ROUNDING_MODES = Object.freeze(['NEAREST_PRICE_POINT', 'CHARM_9_MARKUP', 'EXACT']);

/**
 * Resolves the customer-facing FINAL unit price of a variant (in paise).
 * - Absolute variant prices (`pricePaise`) are returned directly (NEVER added onto item.pricePaise).
 * - Legacy records where owners typed final Half/Full prices into `priceDeltaPaise` are treated
 *   as absolute final prices unless `priceMode === 'DELTA'` is explicitly set.
 */
export function resolveVariantFinalPricePaise(item, variant) {
  const dishPrice = Math.max(0, Math.round(Number(item?.pricePaise || 0)));
  if (!variant || typeof variant !== 'object') return dishPrice;
  if (variant.pricePaise !== undefined && variant.pricePaise !== null && Number(variant.pricePaise) > 0) {
    return Math.round(Number(variant.pricePaise));
  }
  if (variant.priceMode === 'DELTA') {
    return Math.max(0, dishPrice + Math.round(Number(variant.priceDeltaPaise || 0)));
  }
  if (variant.basePricePaise !== undefined && variant.basePricePaise !== null && Number(variant.basePricePaise) > 0) {
    return Math.round(Number(variant.basePricePaise));
  }
  const legacyAmt = Math.round(Number(variant.priceDeltaPaise || 0));
  return legacyAmt > 0 ? legacyAmt : dishPrice;
}

/**
 * Computes final unit price for a menu item + optional selected variant + optional add-ons.
 * Variants set the FINAL unit price; Add-Ons genuinely add on top; item discount applies once.
 */
export function computeCustomerUnitPricePaise(item, variantName = null, addOnNames = []) {
  const vObj = variantName
    ? (Array.isArray(item?.variants) ? item.variants.find((v) => v.name === variantName) : null)
    : null;
  const baseSelling = vObj
    ? resolveVariantFinalPricePaise(item, vObj)
    : Math.max(0, Math.round(Number(item?.pricePaise || 0)));
  const itemDiscount = Math.max(0, Math.round(Number(item?.discountPaise || 0)));
  const addOns = (Array.isArray(addOnNames) ? addOnNames : [])
    .map((n) => (Array.isArray(item?.addOns) ? item.addOns.find((a) => a.name === n) : null))
    .filter(Boolean);
  const addOnTotal = addOns.reduce((s, a) => s + Math.max(0, Math.round(Number(a.pricePaise || 0))), 0);
  return Math.max(0, baseSelling - itemDiscount + addOnTotal);
}

/**
 * Returns { minPaise, maxPaise, hasRange } for displaying a dish's customer price on menu/search cards.
 */
export function getDishPriceRangePaise(item) {
  const discount = Math.max(0, Math.round(Number(item?.discountPaise || 0)));
  const variants = Array.isArray(item?.variants) ? item.variants : [];
  if (!variants.length) {
    const p = Math.max(0, Math.round(Number(item?.pricePaise || 0)) - discount);
    return { minPaise: p, maxPaise: p, hasRange: false };
  }
  const prices = variants.map((v) => Math.max(0, resolveVariantFinalPricePaise(item, v) - discount));
  const minPaise = Math.min(...prices);
  const maxPaise = Math.max(...prices);
  return { minPaise, maxPaise, hasRange: minPaise !== maxPaise };
}
