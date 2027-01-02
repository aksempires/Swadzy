/**
 * SWADZY V4.0.3 — SERVER-SIDE INTEGER PAISE FINANCIAL ENGINE
 * Pure, deterministic, zero-floating-point-drift monetary calculations.
 *
 * Includes:
 * - Task 2: Absolute/final Half & Full variant unit pricing (never added onto base dish price)
 * - Task 3: 10% markup with nearest-price-point rounding + required reference mapping:
 *     Base ₹1 -> ₹10 final (₹9 markup)
 *     Base ₹2 -> ₹20 final (₹19 markup)
 *     Base ₹3 -> ₹30 final (₹29 markup)
 *     Base ₹4 -> ₹40 final (₹39 markup)
 *     Base ₹5 -> ₹50 final (₹49 markup)
 *   Deterministic tie-break rule: when a 10%-marked-up target is equidistant between two
 *   adjacent price points (e.g. ₹15 between ₹10 and ₹20), round UP to the higher price point.
 *   Selling price is never rounded below the original base price (unless capped by MRP).
 */

const DOC_ID_RE = /^[A-Za-z0-9_-]{2,96}$/;

export const DEFAULT_PRICE_POINT_STEP_PAISE = 1000; // ₹10 step (₹10, ₹20, ₹30, ₹40, ₹50, ...)
export const MARKUP_ROUNDING_MODES = Object.freeze(['NEAREST_PRICE_POINT', 'CHARM_9_MARKUP', 'EXACT']);

export function assertValidDocId(id, label = 'ID') {
  const clean = String(id || '').trim();
  if (!DOC_ID_RE.test(clean)) {
    throw Object.assign(new Error(`Invalid ${label} format.`), { status: 400 });
  }
  return clean;
}

/**
 * Strictly parses an optional latitude/longitude coordinate.
 * Treats null, undefined, empty/whitespace strings, booleans, NaN, and out-of-range
 * values as null ("no location") instead of coercing to 0 (Null Island ~9127 km bug).
 */
export function parseOptionalCoord(val, min = -180, max = 180) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

export const LEGACY_DEFAULT_REWA_COORDS = Object.freeze({ lat: 24.5385, lng: 81.3070 });

export function isDefaultLegacyRewaCoords(lat, lng, locationVerified = false) {
  if (locationVerified === true) return false;
  const a = parseOptionalCoord(lat, -90, 90);
  const o = parseOptionalCoord(lng, -180, 180);
  if (a === null || o === null) return false;
  return Math.abs(a - LEGACY_DEFAULT_REWA_COORDS.lat) < 0.0002 && Math.abs(o - LEGACY_DEFAULT_REWA_COORDS.lng) < 0.0002;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const a1 = parseOptionalCoord(lat1, -90, 90);
  const o1 = parseOptionalCoord(lng1, -180, 180);
  const a2 = parseOptionalCoord(lat2, -90, 90);
  const o2 = parseOptionalCoord(lng2, -180, 180);
  if (a1 === null || o1 === null || a2 === null || o2 === null) return null;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(a2 - a1);
  const dLng = rad(o2 - o1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.sin(dLng / 2) ** 2;
  return Number((6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))).toFixed(2));
}

export function getMarkupOptionsFromSettings(rest, platformSettings = null, { noMarkup = false, mrpPaise = null } = {}) {
  const markupEnabled = rest?.markupEnabled === true;
  const markupBps = rest?.markupBps !== undefined && rest?.markupBps !== null
    ? Math.max(0, Math.min(5000, Math.round(Number(rest.markupBps))))
    : 1000;
  const rawMode = String(platformSettings?.markupRoundingMode || 'NEAREST_PRICE_POINT').toUpperCase();
  const roundingMode = MARKUP_ROUNDING_MODES.includes(rawMode) ? rawMode : 'NEAREST_PRICE_POINT';
  const pricePointStepPaise = platformSettings?.markupPriceStepPaise !== undefined && platformSettings?.markupPriceStepPaise !== null
    ? Math.max(0, Math.round(Number(platformSettings.markupPriceStepPaise)))
    : DEFAULT_PRICE_POINT_STEP_PAISE;
  const pricePointsPaise = Array.isArray(platformSettings?.markupPricePointsPaise) && platformSettings.markupPricePointsPaise.length
    ? platformSettings.markupPricePointsPaise.map((x) => Math.round(Number(x))).filter((x) => x > 0).sort((a, b) => a - b)
    : null;
  return { markupEnabled, markupBps, noMarkup, mrpPaise, roundingMode, pricePointStepPaise, pricePointsPaise };
}

/**
 * Computes full integer-paise selling price details from a base restaurant price.
 * Never mutates the original base price.
 */
export function computeSellingPriceDetails(
  basePricePaise,
  {
    markupEnabled = true,
    markupBps = 1000,
    noMarkup = false,
    mrpPaise = null,
    roundingMode = 'NEAREST_PRICE_POINT',
    pricePointStepPaise = DEFAULT_PRICE_POINT_STEP_PAISE,
    pricePointsPaise = null
  } = {}
) {
  const base = Math.max(0, Math.round(Number(basePricePaise || 0)));
  const bps = Math.max(0, Math.min(5000, Math.round(Number(markupBps ?? 1000))));
  const step = Math.max(0, Math.round(Number(pricePointStepPaise ?? DEFAULT_PRICE_POINT_STEP_PAISE)));
  const rawMode = String(roundingMode || 'NEAREST_PRICE_POINT').toUpperCase();
  const mode = MARKUP_ROUNDING_MODES.includes(rawMode) ? rawMode : 'NEAREST_PRICE_POINT';

  if (!markupEnabled || noMarkup || bps <= 0 || base === 0) {
    let selling = base;
    if (mrpPaise !== null && mrpPaise !== undefined && Number(mrpPaise) > 0) {
      selling = Math.min(selling, Math.round(Number(mrpPaise)));
    }
    return {
      basePricePaise: base,
      markupBps: 0,
      rawTargetPaise: base,
      sellingPricePaise: selling,
      actualMarkupPaise: selling - base,
      roundingMode: mode,
      pricePointStepPaise: step
    };
  }

  const rawTargetPaise = Math.round((base * (10000 + bps)) / 10000);
  const rawMarkupPaise = rawTargetPaise - base;
  let selling = rawTargetPaise;

  if (mode === 'CHARM_9_MARKUP') {
    // Snap the 10% markup itself to the nearest ₹10 tier (₹10, ₹20, ₹30, ₹40, ₹50...),
    // then subtract ₹1 (100 paise) so actual markup is ₹9, ₹19, ₹29, ₹39, ₹49...
    const effStep = step > 0 ? step : DEFAULT_PRICE_POINT_STEP_PAISE;
    let tier = Math.floor((rawMarkupPaise + Math.floor(effStep / 2)) / effStep) * effStep;
    if (tier < effStep) tier = effStep;
    const charmMarkupPaise = Math.max(0, tier - 100);
    selling = base + charmMarkupPaise;
  } else if (mode === 'NEAREST_PRICE_POINT' && (step > 0 || (Array.isArray(pricePointsPaise) && pricePointsPaise.length))) {
    const customPoints = Array.isArray(pricePointsPaise) && pricePointsPaise.length
      ? pricePointsPaise.map((x) => Math.round(Number(x))).filter((x) => x > 0).sort((a, b) => a - b)
      : null;

    if (customPoints && rawTargetPaise <= customPoints[customPoints.length - 1]) {
      // Pick nearest custom price point >= base; deterministic half-up tie-break (higher point wins)
      const eligible = customPoints.filter((p) => p >= base);
      if (eligible.length) {
        let best = eligible[0];
        let bestDist = Math.abs(rawTargetPaise - best);
        for (let i = 1; i < eligible.length; i++) {
          const cand = eligible[i];
          const dist = Math.abs(rawTargetPaise - cand);
          if (dist < bestDist || (dist === bestDist && cand > best)) {
            best = cand;
            bestDist = dist;
          }
        }
        selling = best;
      } else {
        const effStep = step > 0 ? step : DEFAULT_PRICE_POINT_STEP_PAISE;
        selling = Math.ceil(base / effStep) * effStep;
      }
    } else if (step > 0) {
      // Nearest multiple of `step` (e.g. ₹10 = 1000 paise); deterministic half-up tie-break
      let snapped = Math.floor((rawTargetPaise + Math.floor(step / 2)) / step) * step;
      if (snapped < step) snapped = step;
      if (snapped < base) snapped = Math.ceil(base / step) * step;
      selling = snapped;
    }
  }

  if (mrpPaise !== null && mrpPaise !== undefined && Number(mrpPaise) > 0) {
    selling = Math.min(selling, Math.round(Number(mrpPaise)));
  }

  return {
    basePricePaise: base,
    markupBps: bps,
    rawTargetPaise,
    sellingPricePaise: selling,
    actualMarkupPaise: selling - base,
    roundingMode: mode,
    pricePointStepPaise: step
  };
}

export function computeSellingPricePaise(basePricePaise, options = {}) {
  return computeSellingPriceDetails(basePricePaise, options).sellingPricePaise;
}

/**
 * Resolves the authoritative FINAL base unit price for a selected variant (in paise).
 * Supports new absolute variant records (`basePricePaise` / `pricePaise`) as well as
 * backward-compatible legacy records (`priceDeltaPaise` where owners entered final Half/Full prices).
 */
export function resolveVariantBasePricePaise(itemBasePricePaise, variant) {
  const fallbackBase = Math.max(0, Math.round(Number(itemBasePricePaise || 0)));
  if (!variant || typeof variant !== 'object') return fallbackBase;
  if (variant.basePricePaise !== undefined && variant.basePricePaise !== null && Number(variant.basePricePaise) > 0) {
    return Math.round(Number(variant.basePricePaise));
  }
  if (variant.pricePaise !== undefined && variant.pricePaise !== null && Number(variant.pricePaise) > 0) {
    return Math.round(Number(variant.pricePaise));
  }
  if (variant.priceMode === 'DELTA') {
    return Math.max(0, fallbackBase + Math.round(Number(variant.priceDeltaPaise || 0)));
  }
  const legacyAmt = Math.round(Number(variant.priceDeltaPaise || 0));
  if (legacyAmt > 0) {
    // Legacy bug fix: owners entered absolute Half/Full prices (e.g. Half=100, Full=160) in priceDeltaPaise.
    // Treat positive variant price as the FINAL variant price — never add onto base dish price.
    return legacyAmt;
  }
  return fallbackBase;
}

/**
 * Resolves the customer-facing FINAL selling unit price for a variant on a public menu item.
 * Never applies markup a second time and never adds Half/Full price onto base price.
 */
export function resolvePublicVariantPricePaise(pubItem, variant) {
  const fallbackSelling = Math.max(0, Math.round(Number(pubItem?.pricePaise || 0)));
  if (!variant || typeof variant !== 'object') return fallbackSelling;
  if (variant.pricePaise !== undefined && variant.pricePaise !== null && Number(variant.pricePaise) > 0) {
    return Math.round(Number(variant.pricePaise));
  }
  if (variant.priceMode === 'DELTA') {
    return Math.max(0, fallbackSelling + Math.round(Number(variant.priceDeltaPaise || 0)));
  }
  if (variant.basePricePaise !== undefined && variant.basePricePaise !== null && Number(variant.basePricePaise) > 0) {
    return Math.round(Number(variant.basePricePaise));
  }
  const legacyAmt = Math.round(Number(variant.priceDeltaPaise || 0));
  return legacyAmt > 0 ? legacyAmt : fallbackSelling;
}

export function normalizeCouponDoc(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.code || raw.couponId || '').trim().toUpperCase();
  if (!code) return null;
  const discountType = String(raw.discountType || raw.type || 'FLAT').toUpperCase() === 'PERCENT' ? 'PERCENT' : 'FLAT';
  const discountValue = Math.max(0, Math.round(Number(raw.discountValue ?? raw.valuePaise ?? 0)));
  const minimumOrderPaise = Math.max(0, Math.round(Number(raw.minimumOrderPaise ?? raw.minOrderPaise ?? 0)));
  const maxDiscountPaise = raw.maxDiscountPaise !== undefined && raw.maxDiscountPaise !== null && Number(raw.maxDiscountPaise) > 0
    ? Math.round(Number(raw.maxDiscountPaise))
    : null;
  const usageLimit = raw.usageLimit !== undefined && raw.usageLimit !== null && Number(raw.usageLimit) > 0
    ? Math.round(Number(raw.usageLimit))
    : null;
  const usedCount = Math.max(0, Math.round(Number(raw.usedCount || 0)));
  const budgetPaise = raw.budgetPaise !== undefined && raw.budgetPaise !== null && Number(raw.budgetPaise) > 0
    ? Math.round(Number(raw.budgetPaise))
    : null;
  const spentPaise = Math.max(0, Math.round(Number(raw.spentPaise || 0)));
  const allowedRestaurantIds = Array.isArray(raw.allowedRestaurantIds)
    ? raw.allowedRestaurantIds.map((x) => String(x).trim()).filter(Boolean)
    : [];
  return {
    couponId: code,
    code,
    active: raw.active === true,
    discountType,
    discountValue,
    minimumOrderPaise,
    maxDiscountPaise,
    usageLimit,
    usedCount,
    budgetPaise,
    spentPaise,
    allowedRestaurantIds,
    firstOrderOnly: Boolean(raw.firstOrderOnly),
    expiresAt: raw.expiresAt || null
  };
}

export function computeDeliveryFeePaise({ rest, customerAddress = null, platformSettings = null }) {
  const baseFee = Math.max(0, Math.round(Number(rest?.deliveryFeePaise ?? platformSettings?.baseDeliveryFeePaise ?? 2500)));
  const perKmPaise = Math.max(0, Math.round(Number(platformSettings?.deliveryPerKmPaise ?? 0)));
  const freeKm = Math.max(0, Number(platformSettings?.deliveryBaseKm ?? 3));
  const maxRadiusKm = Number(rest?.deliveryRadiusKm ?? platformSettings?.defaultDeliveryRadiusKm ?? 0);

  const cLat = parseOptionalCoord(customerAddress?.lat, -90, 90);
  const cLng = parseOptionalCoord(customerAddress?.lng, -180, 180);
  const rLat = parseOptionalCoord(rest?.lat, -90, 90);
  const rLng = parseOptionalCoord(rest?.lng, -180, 180);

  let distanceKm = null;
  if (cLat !== null && cLng !== null && rLat !== null && rLng !== null) {
    distanceKm = haversineKm(rLat, rLng, cLat, cLng);
  }

  // Issue 1: If restaurant has no real location, never charge per-km; block if radius check is required
  if (rLat === null || rLng === null) {
    if (maxRadiusKm > 0) {
      throw Object.assign(
        new Error(`${rest?.name || 'Restaurant'} ka shop GPS location abhi set nahi hai, isliye ${maxRadiusKm} km delivery radius verify nahi ho sakta. Restaurant ya Admin se shop location set karwayein.`),
        { status: 400 }
      );
    }
    return {
      distanceKm: null,
      baseDeliveryFeePaise: baseFee,
      distanceSurchargePaise: 0,
      deliveryFeePaise: baseFee
    };
  }

  // Option B: Customer GPS is mandatory whenever restaurant has a delivery radius configured
  if (maxRadiusKm > 0 && distanceKm === null) {
    throw Object.assign(
      new Error(`GPS location zaroori hai: ${rest?.name || 'restaurant'} ka ${maxRadiusKm} km delivery radius verify karne ke liye "Capture Current GPS" dabayein.`),
      { status: 400 }
    );
  }

  if (distanceKm !== null && maxRadiusKm > 0 && distanceKm > maxRadiusKm) {
    throw Object.assign(
      new Error(`Delivery address is ${distanceKm} km away, outside ${rest.name || 'restaurant'}'s ${maxRadiusKm} km delivery radius.`),
      { status: 400 }
    );
  }

  let distanceSurchargePaise = 0;
  if (distanceKm !== null && perKmPaise > 0 && distanceKm > freeKm) {
    const extraKm = Math.ceil(distanceKm - freeKm);
    distanceSurchargePaise = extraKm * perKmPaise;
  }

  return {
    distanceKm,
    baseDeliveryFeePaise: baseFee,
    distanceSurchargePaise,
    deliveryFeePaise: baseFee + distanceSurchargePaise
  };
}

export function computePeakHourChargePaise(platformSettings = null, nowDate = new Date()) {
  if (!platformSettings || !platformSettings.peakHourEnabled) return 0;
  const charge = Math.max(0, Math.round(Number(platformSettings.peakHourChargePaise || 0)));
  if (charge <= 0) return 0;

  const utcMs = nowDate.getTime();
  const istDate = new Date(utcMs + 330 * 60 * 1000);
  const mins = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();

  const windows = Array.isArray(platformSettings.peakHourWindows) && platformSettings.peakHourWindows.length
    ? platformSettings.peakHourWindows
    : ['12:00-14:30', '19:00-22:30'];

  for (const w of windows) {
    const m = String(w || '').match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!m) continue;
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    if (mins >= start && mins <= end) return charge;
  }
  return 0;
}

export function computeCommissionAndSettlement({ baseSubtotalPaise, sellingSubtotalPaise, commissionBps = 1500 }) {
  const base = Math.max(0, Math.round(Number(baseSubtotalPaise || 0)));
  const sell = Math.max(0, Math.round(Number(sellingSubtotalPaise || 0)));
  const bps = Math.max(0, Math.min(5000, Math.round(Number(commissionBps ?? 1500))));
  const commissionPaise = Math.round((base * bps) / 10000);
  const markupMarginPaise = sell - base;
  const restaurantNetPayoutPaise = Math.max(0, base - commissionPaise);
  const platformGrossRevenuePaise = commissionPaise + markupMarginPaise;
  return {
    commissionBps: bps,
    commissionPaise,
    markupMarginPaise,
    restaurantNetPayoutPaise,
    platformGrossRevenuePaise
  };
}

export function computeRiderEarningsPaise({ distanceKm = null, platformSettings = null }) {
  const basePayPaise = Math.max(0, Math.round(Number(platformSettings?.riderBasePayPaise ?? 2000)));
  const perKmPayPaise = Math.max(0, Math.round(Number(platformSettings?.riderPerKmPayPaise ?? 500)));
  const km = distanceKm !== null && Number.isFinite(Number(distanceKm)) ? Math.max(0, Number(distanceKm)) : 2;
  const distancePayPaise = Math.round(km * perKmPayPaise);
  return {
    basePayPaise,
    distancePayPaise,
    totalRiderPayPaise: basePayPaise + distancePayPaise
  };
}

export function calculateOrderPricing({
  rest,
  lines,
  itemMap,
  platformSettings = null,
  coupon = null,
  customerAddress = null,
  customerOrderCount = 0,
  walletBalancePaise = 0,
  useWallet = false,
  deliveryTipPaise = 0,
  deliveryType = 'STANDARD',
  nowDate = new Date()
}) {
  if (!rest || !rest.isOpen || rest.approvalStatus !== 'approved' || rest.suspended === true) {
    throw Object.assign(new Error('Restaurant is closed or unavailable.'), { status: 400 });
  }
  if (!Array.isArray(lines) || !lines.length) {
    throw Object.assign(new Error('Order must contain at least one item.'), { status: 400 });
  }
  if (lines.length > 50) {
    throw Object.assign(new Error('Too many distinct line items in a single order.'), { status: 400 });
  }

  let custSub = 0;
  let restSub = 0;
  const custItems = [];
  const restItems = [];
  const adminItems = [];
  const qtyByItem = new Map();

  for (const line of lines) {
    const itemId = assertValidDocId(line?.itemId, 'itemId');
    const pair = itemMap.get(itemId);
    const pubItem = pair?.pubItem || null;
    const baseItem = pair?.baseItem || null;
    const qty = Math.round(Number(line?.quantity));
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      throw Object.assign(new Error(`Invalid quantity for item ${itemId}.`), { status: 400 });
    }
    if (!pubItem || !pubItem.availability || pubItem.restaurantId !== rest.restaurantId) {
      throw Object.assign(new Error(`Item unavailable: ${itemId}`), { status: 400 });
    }

    const totalQtyForItem = (qtyByItem.get(itemId) || 0) + qty;
    qtyByItem.set(itemId, totalQtyForItem);
    if (pubItem.stock !== undefined && pubItem.stock !== null && Number.isFinite(Number(pubItem.stock))) {
      const stockNum = Math.round(Number(pubItem.stock));
      if (stockNum <= 0 || totalQtyForItem > stockNum) {
        throw Object.assign(new Error(`Insufficient stock for ${pubItem.title}.`), { status: 400 });
      }
    }

    const pubVariant = line.variantName
      ? (Array.isArray(pubItem.variants) ? pubItem.variants.find((v) => v.name === line.variantName) : null)
      : null;
    const baseVariant = line.variantName
      ? (Array.isArray(baseItem?.variants) ? baseItem.variants.find((v) => v.name === line.variantName) : null)
      : null;
    if (line.variantName && !pubVariant) {
      throw Object.assign(new Error(`Invalid variant "${line.variantName}" for ${pubItem.title}.`), { status: 400 });
    }

    const reqAddOnNames = Array.isArray(line.addOnNames) ? [...new Set(line.addOnNames.map((x) => String(x || '').trim()).filter(Boolean))] : [];
    const selectedAddOns = [];
    for (const addOnName of reqAddOnNames) {
      const found = Array.isArray(pubItem.addOns) ? pubItem.addOns.find((a) => a.name === addOnName) : null;
      if (!found) {
        throw Object.assign(new Error(`Invalid add-on "${addOnName}" for ${pubItem.title}.`), { status: 400 });
      }
      selectedAddOns.push({ name: found.name, pricePaise: Math.max(0, Math.round(Number(found.pricePaise || 0))) });
    }

    const addOnsPaise = selectedAddOns.reduce((s, a) => s + a.pricePaise, 0);
    const itemDiscountPaise = Math.max(0, Math.round(Number(pubItem.discountPaise || 0)));

    // Resolve base price for this dish or selected variant (absolute/final variant unit price — NEVER base + variant)
    const dishBasePaise = Math.max(0, Math.round(Number(baseItem?.basePricePaise ?? pubItem.basePricePaise ?? pubItem.pricePaise ?? 0)));
    const rawBaseUnit = pubVariant
      ? resolveVariantBasePricePaise(dishBasePaise, baseVariant || pubVariant)
      : dishBasePaise;

    // Apply markup ONCE using restaurant + platformSettings configuration
    const markupOpts = getMarkupOptionsFromSettings(rest, platformSettings, {
      noMarkup: Boolean(pubItem.noMarkup),
      mrpPaise: pubItem.mrpPaise || null
    });

    // If baseItem is missing and pubVariant already carries an explicit final selling pricePaise, don't double-markup!
    const hasAuthoritativeBase = Boolean(baseItem || pubItem.basePricePaise || (pubVariant && pubVariant.basePricePaise));
    let sellCorePaise;
    let actualMarkupUnitPaise;
    if (hasAuthoritativeBase) {
      const detail = computeSellingPriceDetails(rawBaseUnit, markupOpts);
      sellCorePaise = detail.sellingPricePaise;
      actualMarkupUnitPaise = detail.actualMarkupPaise;
    } else {
      sellCorePaise = pubVariant
        ? resolvePublicVariantPricePaise(pubItem, pubVariant)
        : Math.max(0, Math.round(Number(pubItem.pricePaise || 0)));
      actualMarkupUnitPaise = Math.max(0, sellCorePaise - rawBaseUnit);
    }

    const baseUnit = Math.max(0, rawBaseUnit - itemDiscountPaise + addOnsPaise);
    const sellUnit = Math.max(0, sellCorePaise - itemDiscountPaise + addOnsPaise);

    const custLineTotal = sellUnit * qty;
    const restLineTotal = baseUnit * qty;
    custSub += custLineTotal;
    restSub += restLineTotal;

    custItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      veg: Boolean(pubItem.veg),
      quantity: qty,
      variantName: pubVariant?.name || null,
      selectedAddOns,
      unitPricePaise: sellUnit,
      lineTotalPaise: custLineTotal
    });
    restItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      veg: Boolean(pubItem.veg),
      quantity: qty,
      variantName: pubVariant?.name || null,
      selectedAddOns,
      basePricePaise: baseUnit,
      lineTotalPaise: restLineTotal
    });
    adminItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      quantity: qty,
      variantName: pubVariant?.name || null,
      basePricePaise: baseUnit,
      sellingPricePaise: sellUnit,
      actualMarkupPaise: actualMarkupUnitPaise * qty,
      marginPaise: (sellUnit - baseUnit) * qty
    });
  }

  const minOrderPaise = Math.max(0, Math.round(Number(rest.minimumOrderPaise || 0)));
  if (minOrderPaise > 0 && custSub < minOrderPaise) {
    throw Object.assign(new Error(`Minimum order amount is ₹${(minOrderPaise / 100).toFixed(0)}.`), { status: 400 });
  }

  let discountPaise = 0;
  let appliedCoupon = null;
  if (coupon) {
    const cp = normalizeCouponDoc(coupon);
    if (!cp || !cp.active) {
      throw Object.assign(new Error('Coupon not found or inactive.'), { status: 400 });
    }
    if (cp.expiresAt && Date.parse(cp.expiresAt) < nowDate.getTime()) {
      throw Object.assign(new Error(`Coupon ${cp.code} has expired.`), { status: 400 });
    }
    if (cp.allowedRestaurantIds.length && !cp.allowedRestaurantIds.includes(rest.restaurantId)) {
      throw Object.assign(new Error(`Coupon ${cp.code} is not valid for this restaurant.`), { status: 400 });
    }
    if (cp.firstOrderOnly && Number(customerOrderCount || 0) > 0) {
      throw Object.assign(new Error(`Coupon ${cp.code} is valid on first order only.`), { status: 400 });
    }
    if (cp.usageLimit !== null && cp.usedCount >= cp.usageLimit) {
      throw Object.assign(new Error('Coupon usage limit reached.'), { status: 400 });
    }
    if (custSub < cp.minimumOrderPaise) {
      throw Object.assign(new Error(`Minimum order ₹${(cp.minimumOrderPaise / 100).toFixed(0)} required for coupon ${cp.code}.`), { status: 400 });
    }
    if (cp.discountType === 'PERCENT') {
      const pct = Math.min(100, cp.discountValue);
      const rawDisc = Math.round((custSub * pct) / 100);
      discountPaise = Math.min(rawDisc, cp.maxDiscountPaise ?? custSub, custSub);
    } else {
      discountPaise = Math.min(cp.discountValue, cp.maxDiscountPaise ?? custSub, custSub);
    }
    if (cp.budgetPaise !== null && (cp.spentPaise + discountPaise) > cp.budgetPaise) {
      throw Object.assign(new Error(`Coupon ${cp.code} budget has been exhausted.`), { status: 400 });
    }
    appliedCoupon = cp.code;
  }

  const deliveryCalc = computeDeliveryFeePaise({ rest, customerAddress, platformSettings });
  const cleanDeliveryType = String(deliveryType || 'STANDARD').trim().toUpperCase() === 'ECO' ? 'ECO' : 'STANDARD';
  const configuredEcoDiscount = Math.max(0, Math.round(Number(platformSettings?.ecoDeliveryDiscountPaise || 0)));
  const ecoDiscountPaise = cleanDeliveryType === 'ECO'
    ? Math.min(configuredEcoDiscount, deliveryCalc.deliveryFeePaise)
    : 0;
  const effectiveDeliveryFeePaise = Math.max(0, deliveryCalc.deliveryFeePaise - ecoDiscountPaise);

  const rawTip = Number(deliveryTipPaise ?? 0);
  if (!Number.isFinite(rawTip) || rawTip < 0 || rawTip > 50000) {
    throw Object.assign(new Error('Delivery tip must be between ₹0 and ₹500.'), { status: 400 });
  }
  const cleanTipPaise = Math.round(rawTip);

  const peakHourChargePaise = computePeakHourChargePaise(platformSettings, nowDate);
  const platformFeePaise = Math.max(0, Math.round(Number(platformSettings?.platformFeePaise ?? 500)));
  const taxBps = Math.max(0, Math.min(5000, Math.round(Number(platformSettings?.taxBps ?? 500))));
  const taxablePaise = Math.max(0, custSub - discountPaise);
  const taxPaise = Math.round((taxablePaise * taxBps) / 10000);
  const grossTotalPaise = taxablePaise + effectiveDeliveryFeePaise + peakHourChargePaise + platformFeePaise + taxPaise + cleanTipPaise;

  const availWallet = Math.max(0, Math.round(Number(walletBalancePaise || 0)));
  const walletUsedPaise = useWallet && availWallet > 0 ? Math.min(availWallet, grossTotalPaise) : 0;
  const payableTotalPaise = Math.max(0, grossTotalPaise - walletUsedPaise);

  const comm = computeCommissionAndSettlement({
    baseSubtotalPaise: restSub,
    sellingSubtotalPaise: custSub,
    commissionBps: rest.commissionBps ?? platformSettings?.defaultCommissionBps ?? 1500
  });
  const riderPay = computeRiderEarningsPaise({ distanceKm: deliveryCalc.distanceKm, platformSettings });

  return {
    custItems,
    restItems,
    adminItems,
    subtotalPaise: custSub,
    baseSubtotalPaise: restSub,
    discountPaise,
    appliedCoupon,
    distanceKm: deliveryCalc.distanceKm,
    baseDeliveryFeePaise: deliveryCalc.baseDeliveryFeePaise,
    deliveryFeePaise: effectiveDeliveryFeePaise,
    distanceSurchargePaise: deliveryCalc.distanceSurchargePaise,
    deliveryType: cleanDeliveryType,
    ecoDiscountPaise,
    deliveryTipPaise: cleanTipPaise,
    peakHourChargePaise,
    platformFeePaise,
    taxBps,
    taxPaise,
    grossTotalPaise,
    walletUsedPaise,
    totalPaise: payableTotalPaise,
    marginPaise: comm.markupMarginPaise,
    commissionBps: comm.commissionBps,
    commissionPaise: comm.commissionPaise,
    restaurantNetPayoutPaise: comm.restaurantNetPayoutPaise,
    platformRevenuePaise: comm.platformGrossRevenuePaise + platformFeePaise + peakHourChargePaise,
    estimatedRiderPayPaise: riderPay.totalRiderPayPaise + cleanTipPaise
  };
}
