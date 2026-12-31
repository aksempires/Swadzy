/**
 * SWADZY V4.1 (PHASE 2) — ADMIN DAILY FINANCIAL REPORT ENGINE (IST / INTEGER PAISE)
 * Aggregates daily sales, commissions, markup margin, rider COD cash, and restaurant payouts.
 */
import { computeCommissionAndSettlement } from './pricing.js';

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30

export function formatIstDateString(dateInput = new Date()) {
  const ms = typeof dateInput === 'number'
    ? dateInput
    : (dateInput instanceof Date ? dateInput.getTime() : Date.parse(String(dateInput || '')));
  if (!Number.isFinite(ms)) return null;
  const ist = new Date(ms + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeReportDateIst(input, nowDate = new Date()) {
  const raw = String(input || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const probe = new Date(Date.UTC(y, mo - 1, d));
    if (probe.getUTCFullYear() === y && (probe.getUTCMonth() + 1) === mo && probe.getUTCDate() === d) {
      return raw;
    }
  }
  return formatIstDateString(nowDate);
}

/**
 * Pure server-side daily financial aggregator (integer paise).
 */
export function buildDailyReport({
  dateIst,
  adminOrders = [],
  restaurants = [],
  riders = [],
  codLedger = [],
  settlements = [],
  defaultCommissionBps = 1500
}) {
  const targetDate = normalizeReportDateIst(dateIst);
  const restById = new Map((restaurants || []).map((r) => [r.restaurantId || r._id, r]));
  const riderByUid = new Map((riders || []).map((r) => [r.riderUid || r._id, r]));

  const settledOrderIds = new Set(
    (settlements || []).flatMap((s) => (Array.isArray(s.orderIds) ? s.orderIds : []))
  );

  const dayOrders = (adminOrders || []).filter((o) => formatIstDateString(o.createdAt) === targetDate);
  const deliveredOrders = dayOrders.filter((o) => o.orderStatus === 'DELIVERED');
  const cancelledOrders = dayOrders.filter((o) => ['CANCELLED', 'REJECTED'].includes(o.orderStatus));
  const pendingOrders = dayOrders.filter((o) => !['DELIVERED', 'CANCELLED', 'REJECTED', 'PAYMENT_FAILED'].includes(o.orderStatus));

  const summary = {
    dateIst: targetDate,
    totalOrders: dayOrders.length,
    deliveredOrders: deliveredOrders.length,
    refundedOrders: dayOrders.filter((o) => o.paymentStatus === 'REFUNDED').length,
    refundedAmountPaise: dayOrders.filter((o) => o.paymentStatus === 'REFUNDED').reduce((s, o) => s + Math.max(0, Math.round(Number(o.refundAmountPaise ?? o.grossTotalPaise ?? o.totalPaise ?? 0))), 0),
    pendingOrders: pendingOrders.length,
    cancelledOrders: cancelledOrders.length,
    grossSalesPaise: 0,
    sellingSubtotalPaise: 0,
    baseSubtotalPaise: 0,
    discountsPaise: 0,
    deliveryFeesPaise: 0,
    platformFeesPaise: 0,
    peakHourFeesPaise: 0,
    taxCollectedPaise: 0,
    walletUsedPaise: 0,
    totalCommissionPaise: 0,
    totalMarkupMarginPaise: 0,
    totalPlatformRevenuePaise: 0,
    totalRestaurantNetPayoutPaise: 0,
    settledRestaurantPayoutPaise: 0,
    unsettledRestaurantPayoutPaise: 0,
    totalRiderEarningsPaise: 0,
    totalRiderCodCollectedPaise: 0,
    totalRiderCodDepositedPaise: 0,
    totalRiderCodOutstandingPaise: 0
  };

  const restAgg = new Map();
  const riderAgg = new Map();

  const ensureRestRow = (restId, restName, commBps) => {
    if (!restAgg.has(restId)) {
      const rObj = restById.get(restId);
      restAgg.set(restId, {
        restaurantId: restId,
        restaurantName: restName || rObj?.name || restId,
        deliveredOrders: 0,
        baseSalesPaise: 0,
        sellingSalesPaise: 0,
        commissionBps: Number(commBps ?? rObj?.commissionBps ?? defaultCommissionBps),
        commissionPaise: 0,
        markupMarginPaise: 0,
        netPayoutPaise: 0,
        unsettledNetPayoutPaise: 0
      });
    }
    return restAgg.get(restId);
  };

  const ensureRiderRow = (uid) => {
    if (!uid) return null;
    if (!riderAgg.has(uid)) {
      const rObj = riderByUid.get(uid);
      riderAgg.set(uid, {
        riderUid: uid,
        riderName: rObj?.name || uid,
        phone: rObj?.phone || '',
        deliveredOrders: 0,
        codCollectedTodayPaise: 0,
        codDepositedTodayPaise: 0,
        earningsTodayPaise: 0,
        currentCodHoldingPaise: Math.max(0, Math.round(Number(rObj?.codHoldingPaise || 0)))
      });
    }
    return riderAgg.get(uid);
  };

  // Include all active riders with non-zero COD holding even if they had 0 orders today
  for (const r of (riders || [])) {
    const uid = r.riderUid || r._id;
    if (Number(r.codHoldingPaise || 0) > 0) ensureRiderRow(uid);
    summary.totalRiderCodOutstandingPaise += Math.max(0, Math.round(Number(r.codHoldingPaise || 0)));
  }

  for (const o of deliveredOrders) {
    const orderId = o.orderId || o._id;
    const restObj = restById.get(o.restaurantId);
    const commBps = Number(o.commissionBps ?? restObj?.commissionBps ?? defaultCommissionBps);
    const baseSub = Math.max(0, Math.round(Number(o.baseSubtotalPaise || 0)));
    const sellSub = Math.max(0, Math.round(Number(o.sellingSubtotalPaise ?? baseSub)));
    const calc = computeCommissionAndSettlement({ baseSubtotalPaise: baseSub, sellingSubtotalPaise: sellSub, commissionBps: commBps });

    const commission = Math.max(0, Math.round(Number(o.commissionPaise ?? calc.commissionPaise)));
    const margin = Math.round(Number(o.marginPaise ?? calc.markupMarginPaise));
    const netPayout = Math.max(0, Math.round(Number(o.restaurantNetPayoutPaise ?? calc.restaurantNetPayoutPaise)));
    const grossTotal = Math.max(0, Math.round(Number(o.grossTotalPaise ?? o.totalPaise ?? 0)));
    const payableTotal = Math.max(0, Math.round(Number(o.totalPaise ?? 0)));
    const platFee = Math.max(0, Math.round(Number(o.platformFeePaise || 0)));
    const peakFee = Math.max(0, Math.round(Number(o.peakHourChargePaise || 0)));
    const delFee = Math.max(0, Math.round(Number(o.deliveryFeePaise || 0)));
    const tax = Math.max(0, Math.round(Number(o.taxPaise || 0)));
    const disc = Math.max(0, Math.round(Number(o.discountPaise || 0)));
    const walletUsed = Math.max(0, Math.round(Number(o.walletUsedPaise || 0)));
    const riderPay = Math.max(0, Math.round(Number(o.riderPayPaise ?? o.estimatedRiderPayPaise ?? 0)));
    const isCodCollected = o.paymentStatus === 'COD_COLLECTED' || (o.paymentMethod === 'COD' && payableTotal > 0);
    const codCollectedAmt = isCodCollected ? payableTotal : 0;

    summary.grossSalesPaise += grossTotal;
    summary.sellingSubtotalPaise += sellSub;
    summary.baseSubtotalPaise += baseSub;
    summary.discountsPaise += disc;
    summary.deliveryFeesPaise += delFee;
    summary.platformFeesPaise += platFee;
    summary.peakHourFeesPaise += peakFee;
    summary.taxCollectedPaise += tax;
    summary.walletUsedPaise += walletUsed;
    summary.totalCommissionPaise += commission;
    summary.totalMarkupMarginPaise += margin;
    summary.totalPlatformRevenuePaise += commission + margin + platFee + peakFee;
    summary.totalRestaurantNetPayoutPaise += netPayout;
    summary.totalRiderEarningsPaise += riderPay;
    summary.totalRiderCodCollectedPaise += codCollectedAmt;

    const isSettled = settledOrderIds.has(orderId);
    if (isSettled) summary.settledRestaurantPayoutPaise += netPayout;
    else summary.unsettledRestaurantPayoutPaise += netPayout;

    const rRow = ensureRestRow(o.restaurantId, o.restaurantName, commBps);
    rRow.deliveredOrders += 1;
    rRow.baseSalesPaise += baseSub;
    rRow.sellingSalesPaise += sellSub;
    rRow.commissionPaise += commission;
    rRow.markupMarginPaise += margin;
    rRow.netPayoutPaise += netPayout;
    if (!isSettled) rRow.unsettledNetPayoutPaise += netPayout;

    if (o.assignedRiderUid) {
      const rdRow = ensureRiderRow(o.assignedRiderUid);
      rdRow.deliveredOrders += 1;
      rdRow.earningsTodayPaise += riderPay;
      rdRow.codCollectedTodayPaise += codCollectedAmt;
    }
  }

  // Add COD deposits settled today from codLedger
  for (const entry of (codLedger || [])) {
    if (formatIstDateString(entry.createdAt) !== targetDate) continue;
    if (entry.type === 'SETTLEMENT_DEPOSIT') {
      const deposited = Math.abs(Math.round(Number(entry.amountPaise || 0)));
      summary.totalRiderCodDepositedPaise += deposited;
      const rdRow = ensureRiderRow(entry.riderUid);
      if (rdRow) rdRow.codDepositedTodayPaise += deposited;
    }
  }

  const restaurantPayouts = Array.from(restAgg.values()).sort((a, b) => b.netPayoutPaise - a.netPayoutPaise);
  const riderCash = Array.from(riderAgg.values()).sort((a, b) => b.currentCodHoldingPaise - a.currentCodHoldingPaise || b.codCollectedTodayPaise - a.codCollectedTodayPaise);

  return {
    dateIst: targetDate,
    summary,
    restaurantPayouts,
    riderCash
  };
}
