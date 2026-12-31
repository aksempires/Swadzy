import { computeCustomerUnitPricePaise } from './pricing-utils.js';
const KEY = 'swadzy_demo_sandbox_v1';
const ch = (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('swadzy_demo_sync') : null;
const subs = new Set();

function seed() {
  return {
    platformSettings: { brandName: 'Swadzy – Food Delivery', tagline: 'Fresh Local Flavors, Delivered Fast', taxBps: 500, platformFeePaise: 500, commissionBps: 1500, supportPhone: '+91-98765-43210', supportEmail: 'support@swadzy.demo', serviceZones: ['Central Zone', 'Market Road', 'College Square', 'Station Road'] },
    banners: [
      { bannerId: 'ban_1', title: 'Flat 20% OFF on Orders Above ₹199', subtitle: 'Use code SWADZY20 at checkout', target: 'SWADZY20', active: true },
      { bannerId: 'ban_2', title: 'Flat ₹50 OFF Weekend Feast', subtitle: 'Use code FLAT50 on orders above ₹249', target: 'FLAT50', active: true }
    ],
    coupons: [
      { couponId: 'SWADZY20', code: 'SWADZY20', active: true, minimumOrderPaise: 19900, discountType: 'PERCENT', discountValue: 20, maxDiscountPaise: 12000, usageLimit: 500, usedCount: 12 },
      { couponId: 'FLAT50', code: 'FLAT50', active: true, minimumOrderPaise: 24900, discountType: 'FLAT', discountValue: 5000, maxDiscountPaise: 5000, usageLimit: 300, usedCount: 5 }
    ],
    restaurants: [
      { restaurantId: 'rest_tandoor', ownerUid: 'demo_owner_1', name: 'Royal Tandoor & Curry House', description: 'Authentic North Indian clay-oven breads, rich gravies, and royal thalis.', address: 'Station Road, Central Market', lat: 24.5362, lng: 81.3037, cuisines: ['North Indian', 'Tandoor', 'Biryani'], openingHours: '10:00 AM - 11:00 PM', isOpen: true, approvalStatus: 'approved', deliveryFeePaise: 2500, minimumOrderPaise: 14900, defaultPrepMins: 22, ratingAvg: 4.6, ratingCount: 184 },
      { restaurantId: 'rest_spice', ownerUid: 'demo_owner_2', name: 'Spice Street Cafe & Pizzeria', description: 'Stone-baked pizzas, loaded burgers, thick shakes, and crispy street snacks.', address: 'College Square, Main Road', lat: 24.5410, lng: 81.2980, cuisines: ['Pizza', 'Burgers', 'Cafe', 'Fast Food'], openingHours: '11:00 AM - 11:30 PM', isOpen: true, approvalStatus: 'approved', deliveryFeePaise: 2000, minimumOrderPaise: 9900, defaultPrepMins: 18, ratingAvg: 4.5, ratingCount: 132 },
      { restaurantId: 'rest_dosa', ownerUid: 'demo_owner_3', name: 'Dakshin Express Tiffins', description: 'Crisp ghee roast dosas, fluffy idlis, filter coffee, and fresh chutneys.', address: 'Market Road, Civil Lines', lat: 24.5320, lng: 81.3105, cuisines: ['South Indian', 'Breakfast'], openingHours: '7:30 AM - 10:00 PM', isOpen: true, approvalStatus: 'pending', deliveryFeePaise: 1500, minimumOrderPaise: 9900, defaultPrepMins: 15, ratingAvg: 4.7, ratingCount: 64 }
    ],
    menuItems: [
      { itemId: 'item_paneer', restaurantId: 'rest_tandoor', category: 'Main Course', title: 'Paneer Tikka Masala', description: 'Char-grilled cottage cheese in spiced tomato-cashew gravy.', pricePaise: 24900, discountPaise: 0, veg: true, availability: true, stock: 40, variants: [{ name: 'Half', pricePaise: 24900, basePricePaise: 24900, priceMode: 'ABSOLUTE' }, { name: 'Full', pricePaise: 38900, basePricePaise: 38900, priceMode: 'ABSOLUTE' }], addOns: [{ name: 'Butter Naan (2 pcs)', pricePaise: 6000 }, { name: 'Extra Paneer', pricePaise: 4500 }] },
      { itemId: 'item_biryani', restaurantId: 'rest_tandoor', category: 'Biryani', title: 'Hyderabadi Dum Biryani', description: 'Fragrant basmati rice slow-cooked with saffron spices and raita.', pricePaise: 27900, discountPaise: 2000, veg: false, availability: true, stock: 30, variants: [{ name: 'Regular', pricePaise: 27900, basePricePaise: 27900, priceMode: 'ABSOLUTE' }, { name: 'Family Pack', pricePaise: 49900, basePricePaise: 49900, priceMode: 'ABSOLUTE' }], addOns: [{ name: 'Extra Raita', pricePaise: 3000 }] },
      { itemId: 'item_thali', restaurantId: 'rest_tandoor', category: 'Thali', title: 'Swadzy Maharaja Veg Thali', description: 'Dal Makhani, Paneer Butter Masala, Jeera Rice, 3 Butter Roti, Gulab Jamun.', pricePaise: 29900, discountPaise: 0, veg: true, availability: true, stock: 25, variants: [{ name: 'Standard', pricePaise: 29900, basePricePaise: 29900, priceMode: 'ABSOLUTE' }], addOns: [{ name: 'Sweet Lassi', pricePaise: 5000 }] },
      { itemId: 'item_pizza', restaurantId: 'rest_spice', category: 'Pizzas', title: 'Wood-Fired Margherita Pizza', description: 'Rich tomato sauce, fresh mozzarella, olive oil, and basil leaves.', pricePaise: 21900, discountPaise: 0, veg: true, availability: true, stock: 35, variants: [{ name: 'Regular 8"', pricePaise: 21900, basePricePaise: 21900, priceMode: 'ABSOLUTE' }, { name: 'Medium 10"', pricePaise: 32900, basePricePaise: 32900, priceMode: 'ABSOLUTE' }], addOns: [{ name: 'Cheese Burst', pricePaise: 5500 }] },
      { itemId: 'item_burger', restaurantId: 'rest_spice', category: 'Burgers', title: 'Crispy Peri-Peri Paneer Burger', description: 'Crunchy spiced paneer patty, melted cheddar, lettuce, smoky mayo.', pricePaise: 15900, discountPaise: 1000, veg: true, availability: true, stock: 50, variants: [{ name: 'Single', pricePaise: 15900, basePricePaise: 15900, priceMode: 'ABSOLUTE' }, { name: 'Double', pricePaise: 22400, basePricePaise: 22400, priceMode: 'ABSOLUTE' }], addOns: [{ name: 'Peri-Peri Fries', pricePaise: 7900 }] }
    ],
    riders: [
      { riderUid: 'demo_rider_1', name: 'Ravi Kumar (Rider 1)', phone: '+91-98000-11111', vehicle: 'Honda Activa • MP-17-AB-1234', approvalStatus: 'approved', availability: true, currentAssignmentId: null },
      { riderUid: 'demo_rider_2', name: 'Vikram Singh (Rider 2)', phone: '+91-98000-22222', vehicle: 'Bajaj Pulsar • MP-17-CD-5678', approvalStatus: 'approved', availability: true, currentAssignmentId: null },
      { riderUid: 'demo_rider_3', name: 'Amit Verma (Pending)', phone: '+91-98000-33333', vehicle: 'TVS Jupiter • MP-17-EF-9012', approvalStatus: 'pending', availability: false, currentAssignmentId: null }
    ],
    orders: [], riderLocations: {}, reviews: [{ reviewId: 'rev_1', restaurantId: 'rest_tandoor', customerName: 'Neha Patel', rating: 5, comment: 'Hot paneer tikka and soft butter naan delivered fast!', createdAt: new Date(Date.now() - 86400000).toISOString() }],
    supportTickets: [], auditLogs: [{ logId: 'log_0', actorRole: 'system', action: 'DEMO_SANDBOX_INITIALIZED', targetId: 'platform', createdAt: new Date().toISOString() }]
  };
}
export function loadDemoState() {
  try { const r = localStorage.getItem(KEY); if (r) return JSON.parse(r); } catch (_) {}
  const f = seed(); saveDemoState(f, false); return f;
}
export function saveDemoState(st, bc = true) {
  try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (_) {}
  subs.forEach((fn) => fn(st));
  if (bc && ch) ch.postMessage({ type: 'SYNC' });
}
export function subscribeDemoState(fn) { subs.add(fn); fn(loadDemoState()); return () => subs.delete(fn); }
if (ch) ch.onmessage = () => { const s = loadDemoState(); subs.forEach((fn) => fn(s)); };
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => { if (e.key === KEY) { const s = loadDemoState(); subs.forEach((fn) => fn(s)); } });
}

const TR = { PLACED: ['ACCEPTED','REJECTED','CANCELLED'], ACCEPTED: ['PREPARING','CANCELLED'], PREPARING: ['READY_FOR_PICKUP','CANCELLED'], READY_FOR_PICKUP: ['RIDER_ASSIGNED','CANCELLED'], RIDER_ASSIGNED: ['PICKED_UP','READY_FOR_PICKUP','CANCELLED'], PICKED_UP: ['OUT_FOR_DELIVERY','DELIVERED','CANCELLED'], OUT_FOR_DELIVERY: ['DELIVERED','CANCELLED'], DELIVERED: [], REJECTED: [], CANCELLED: [] };
export function assertDemoTransition(c, n) { if (!TR[c] || !TR[c].includes(n)) throw new Error(`Invalid transition ${c} -> ${n}`); }
export function demoCalculateTotals(st, restaurantId, items, couponCode) {
  const rest = st.restaurants.find((r) => r.restaurantId === restaurantId);
  if (!rest || !rest.isOpen || rest.approvalStatus !== 'approved') throw new Error('Restaurant closed or unapproved.');
  let subtotalPaise = 0;
  const itemSnapshots = items.map((line) => {
    const it = st.menuItems.find((m) => m.itemId === line.itemId && m.restaurantId === restaurantId);
    if (!it || !it.availability) throw new Error('Item unavailable.');
    const vObj = (it.variants || []).find((v) => v.name === line.variantName);
    const addOns = (line.addOnNames || []).map((n) => (it.addOns || []).find((a) => a.name === n)).filter(Boolean);
    const unit = computeCustomerUnitPricePaise(it, vObj?.name || null, addOns.map((a) => a.name));
    const lineTotal = unit * Number(line.quantity || 1);
    subtotalPaise += lineTotal;
    return { itemId: it.itemId, title: it.title, veg: it.veg, quantity: Number(line.quantity || 1), variantName: vObj?.name || null, selectedAddOns: addOns, unitPricePaise: unit, lineTotalPaise: lineTotal };
  });
  if (subtotalPaise < rest.minimumOrderPaise) throw new Error(`Minimum order ₹${rest.minimumOrderPaise / 100}`);
  let discountPaise = 0, appliedCoupon = null;
  if (couponCode) {
    const cl = String(couponCode).trim().toUpperCase();
    const cp = st.coupons.find((c) => c.code === cl && c.active);
    if (!cp) throw new Error('Invalid coupon.');
    if (subtotalPaise < cp.minimumOrderPaise) throw new Error(`Minimum ₹${cp.minimumOrderPaise / 100} required.`);
    discountPaise = cp.discountType === 'PERCENT' ? Math.min(Math.round(subtotalPaise * cp.discountValue / 100), cp.maxDiscountPaise || subtotalPaise) : Math.min(cp.discountValue, subtotalPaise);
    appliedCoupon = cp.code;
  }
  const deliveryFeePaise = rest.deliveryFeePaise || 2500, platformFeePaise = st.platformSettings.platformFeePaise || 500;
  const taxPaise = Math.round(Math.max(0, subtotalPaise - discountPaise) * (st.platformSettings.taxBps || 500) / 10000);
  const totalPaise = Math.max(0, subtotalPaise - discountPaise) + deliveryFeePaise + platformFeePaise + taxPaise;
  return { rest, itemSnapshots, subtotalPaise, discountPaise, deliveryFeePaise, platformFeePaise, taxPaise, totalPaise, appliedCoupon };
}
