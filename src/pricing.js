/**
 * SWADZY V4.0 — SERVER-SIDE INTEGER PAISE FINANCIAL ENGINE
 * Pure, deterministic, zero-floating-point-drift monetary calculations.
 */

const DOC_ID_RE = /^[A-Za-z0-9_-]{2,96}$/;

export function assertValidDocId(id, label = 'ID') {
  const clean = String(id || '').trim();
  if (!DOC_ID_RE.test(clean)) {
    throw Object.assign(new Error(`Invalid ${label} format.`), { status: 400 });
  }
  return clean;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const a1 = Number(lat1), o1 = Number(lng1), a2 = Number(lat2), o2 = Number(lng2);
  if (![a1, o1, a2, o2].every(Number.isFinite)) return null;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(a2 - a1);
  const dLng = rad(o2 - o1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.sin(dLng / 2) ** 2;
  return Number((6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))).toFixed(2));
}

export function computeSellingPricePaise(
  basePricePaise,
  { markupEnabled = true, markupBps = 1000, noMarkup = false, mrpPaise = null } = {}
) {
  const base = Math.max(0, Math.round(Number(basePricePaise || 0)));
  const bps = Math.max(0, Math.min(5000, Math.round(Number(markupBps ?? 1000))));
  let selling = (markupEnabled && !noMarkup)
    ? Math.round((base * (10000 + bps)) / 10000)
    : base;
  if (mrpPaise !== null && mrpPaise !== undefined && Number(mrpPaise) > 0) {
    selling = Math.min(selling, Math.round(Number(mrpPaise)));
  }
  return selling;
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

  let distanceKm = null;
  if (
    customerAddress &&
    Number.isFinite(Number(customerAddress.lat)) &&
    Number.isFinite(Number(customerAddress.lng)) &&
    Number.isFinite(Number(rest?.lat)) &&
    Number.isFinite(Number(rest?.lng))
  ) {
    distanceKm = haversineKm(rest.lat, rest.lng, customerAddress.lat, customerAddress.lng);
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

  // Convert to IST (UTC+5:30) hours for India food delivery windows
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
  const restMarkupBps = rest.markupBps !== undefined && rest.markupBps !== null ? Number(rest.markupBps) : 1000;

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

    const vObj = line.variantName
      ? (Array.isArray(pubItem.variants) ? pubItem.variants.find((v) => v.name === line.variantName) : null)
      : null;
    if (line.variantName && !vObj) {
      throw Object.assign(new Error(`Invalid variant "${line.variantName}" for ${pubItem.title}.`), { status: 400 });
    }
    const reqAddOnNames = Array.isArray(line.addOnNames) ? line.addOnNames : [];
    const selectedAddOns = [];
    for (const addOnName of reqAddOnNames) {
      const found = Array.isArray(pubItem.addOns) ? pubItem.addOns.find((a) => a.name === addOnName) : null;
      if (!found) {
        throw Object.assign(new Error(`Invalid add-on "${addOnName}" for ${pubItem.title}.`), { status: 400 });
      }
      selectedAddOns.push({ name: found.name, pricePaise: Math.max(0, Math.round(Number(found.pricePaise || 0))) });
    }

    const variantDeltaPaise = Math.round(Number(vObj?.priceDeltaPaise || 0));
    const addOnsPaise = selectedAddOns.reduce((s, a) => s + a.pricePaise, 0);
    const itemDiscountPaise = Math.max(0, Math.round(Number(pubItem.discountPaise || 0)));

    const rawBaseUnit = Math.max(0, Math.round(Number(baseItem?.basePricePaise ?? pubItem.pricePaise ?? 0)));
    const baseUnit = Math.max(0, rawBaseUnit - itemDiscountPaise + variantDeltaPaise + addOnsPaise);
    const sellBase = computeSellingPricePaise(rawBaseUnit, {
      markupEnabled: rest.markupEnabled === true,
      markupBps: restMarkupBps,
      noMarkup: Boolean(pubItem.noMarkup),
      mrpPaise: pubItem.mrpPaise || null
    });
    const sellUnit = Math.max(0, sellBase - itemDiscountPaise + variantDeltaPaise + addOnsPaise);

    const custLineTotal = sellUnit * qty;
    const restLineTotal = baseUnit * qty;
    custSub += custLineTotal;
    restSub += restLineTotal;

    custItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      veg: Boolean(pubItem.veg),
      quantity: qty,
      variantName: vObj?.name || null,
      selectedAddOns,
      unitPricePaise: sellUnit,
      lineTotalPaise: custLineTotal
    });
    restItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      veg: Boolean(pubItem.veg),
      quantity: qty,
      variantName: vObj?.name || null,
      selectedAddOns,
      basePricePaise: baseUnit,
      lineTotalPaise: restLineTotal
    });
    adminItems.push({
      itemId: pubItem.itemId || itemId,
      title: pubItem.title,
      quantity: qty,
      variantName: vObj?.name || null,
      basePricePaise: baseUnit,
      sellingPricePaise: sellUnit,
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
  const peakHourChargePaise = computePeakHourChargePaise(platformSettings, nowDate);
  const platformFeePaise = Math.max(0, Math.round(Number(platformSettings?.platformFeePaise ?? 500)));
  const taxBps = Math.max(0, Math.min(5000, Math.round(Number(platformSettings?.taxBps ?? 500))));
  const taxablePaise = Math.max(0, custSub - discountPaise);
  const taxPaise = Math.round((taxablePaise * taxBps) / 10000);
  const grossTotalPaise = taxablePaise + deliveryCalc.deliveryFeePaise + peakHourChargePaise + platformFeePaise + taxPaise;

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
    deliveryFeePaise: deliveryCalc.deliveryFeePaise,
    distanceSurchargePaise: deliveryCalc.distanceSurchargePaise,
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
    estimatedRiderPayPaise: riderPay.totalRiderPayPaise
  };
}
