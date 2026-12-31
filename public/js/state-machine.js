export const ORDER_STEPS = [
  { key: 'PLACED', label: 'Order Placed' },
  { key: 'ACCEPTED', label: 'Restaurant Accepted' },
  { key: 'PREPARING', label: 'Preparing Food' },
  { key: 'READY_FOR_PICKUP', label: 'Ready for Pickup' },
  { key: 'RIDER_ASSIGNED', label: 'Rider Assigned' },
  { key: 'OUT_FOR_DELIVERY', label: 'Out for Delivery' },
  { key: 'DELIVERED', label: 'Delivered' }
];

export const CUSTOMER_TRACKING_STAGES = [
  { key: 'ORDER_PLACED', label: 'Order Placed', shortLabel: 'Placed' },
  { key: 'PREPARING', label: 'Preparing', shortLabel: 'Preparing' },
  { key: 'ON_THE_WAY', label: 'On the Way', shortLabel: 'On the Way' },
  { key: 'DELIVERED', label: 'Delivered', shortLabel: 'Delivered' }
];

export const STATUS_LABELS = {
  PAYMENT_PENDING: 'Awaiting Payment',
  PLACED: 'Order Placed',
  ACCEPTED: 'Accepted by Restaurant',
  REJECTED: 'Rejected',
  PREPARING: 'Preparing Your Food',
  READY_FOR_PICKUP: 'Ready for Pickup',
  RIDER_ASSIGNED: 'Rider Assigned',
  PICKED_UP: 'Picked Up',
  OUT_FOR_DELIVERY: 'On the Way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  PAYMENT_FAILED: 'Payment Failed'
};

export const TERMINAL_ERROR_STATUSES = ['CANCELLED', 'REJECTED', 'PAYMENT_FAILED'];
export const CANCELLABLE_CUSTOMER_STATUSES = ['PLACED', 'ACCEPTED', 'PAYMENT_PENDING'];
export const ACTIVE_RIDER_TRACKING_STATUSES = ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'];

/**
 * Maps internal order lifecycle statuses to the 4 clean customer-facing stages:
 * 0: Order Placed | 1: Preparing | 2: On the Way | 3: Delivered
 *
 * Rules:
 * - completedIndices: stages turned GREEN with checkmark
 * - activeIndex: currently highlighted stage (-1 if all delivered or cancelled/rejected)
 * - greenSegments: number of connecting line segments (0..3) turned GREEN
 * - Never falsely shows Delivered on cancelled/rejected/failed orders.
 */
export function mapOrderStatusToCustomerStage(orderStatus) {
  const status = String(orderStatus || '').trim().toUpperCase();
  if (TERMINAL_ERROR_STATUSES.includes(status)) {
    return {
      status,
      isTerminalError: true,
      isDelivered: false,
      completedIndices: [],
      activeIndex: -1,
      greenSegments: 0,
      headline: STATUS_LABELS[status] || status
    };
  }
  if (status === 'DELIVERED') {
    return {
      status,
      isTerminalError: false,
      isDelivered: true,
      completedIndices: [0, 1, 2, 3],
      activeIndex: -1,
      greenSegments: 3,
      headline: 'Order Delivered'
    };
  }
  if (status === 'OUT_FOR_DELIVERY' || status === 'PICKED_UP') {
    return {
      status,
      isTerminalError: false,
      isDelivered: false,
      completedIndices: [0, 1],
      activeIndex: 2,
      greenSegments: 2,
      headline: 'Your order is on the way'
    };
  }
  if (status === 'READY_FOR_PICKUP' || status === 'RIDER_ASSIGNED') {
    return {
      status,
      isTerminalError: false,
      isDelivered: false,
      completedIndices: [0, 1],
      activeIndex: 1,
      greenSegments: 1,
      headline: status === 'RIDER_ASSIGNED' ? 'Rider assigned — heading to pickup' : 'Food is ready — assigning rider'
    };
  }
  if (status === 'ACCEPTED' || status === 'PREPARING') {
    return {
      status,
      isTerminalError: false,
      isDelivered: false,
      completedIndices: [0],
      activeIndex: 1,
      greenSegments: 1,
      headline: status === 'PREPARING' ? 'Kitchen is preparing your order' : 'Restaurant accepted your order'
    };
  }
  if (status === 'PLACED') {
    return {
      status,
      isTerminalError: false,
      isDelivered: false,
      completedIndices: [0],
      activeIndex: 0,
      greenSegments: 0,
      headline: 'Order sent to restaurant'
    };
  }
  // PAYMENT_PENDING or unknown early state
  return {
    status: status || 'PAYMENT_PENDING',
    isTerminalError: false,
    isDelivered: false,
    completedIndices: [],
    activeIndex: 0,
    greenSegments: 0,
    headline: STATUS_LABELS[status] || 'Awaiting confirmation'
  };
}

export function canCustomerCancelOrder(orderStatus) {
  return CANCELLABLE_CUSTOMER_STATUSES.includes(String(orderStatus || '').trim().toUpperCase());
}

export function getCancelDisabledReason(orderStatus) {
  const s = String(orderStatus || '').trim().toUpperCase();
  if (s === 'DELIVERED') return 'Order has already been delivered.';
  if (s === 'CANCELLED') return 'Order is already cancelled.';
  if (s === 'REJECTED') return 'Order was rejected by the restaurant.';
  if (s === 'PAYMENT_FAILED') return 'Payment failed for this order.';
  if (['PREPARING', 'READY_FOR_PICKUP', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'].includes(s)) {
    return 'Cancellation is unavailable after preparation starts.';
  }
  return '';
}

export function statusBadgeClass(s) {
  if (s === 'DELIVERED') return 'badge-success';
  if (['REJECTED', 'CANCELLED', 'PAYMENT_FAILED'].includes(s)) return 'badge-danger';
  if (['OUT_FOR_DELIVERY', 'RIDER_ASSIGNED', 'PICKED_UP'].includes(s)) return 'badge-info';
  return 'badge-orange';
}
