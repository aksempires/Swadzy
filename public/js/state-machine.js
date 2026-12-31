export const ORDER_STEPS = [
  { key: 'PLACED', label: 'Order Placed' },
  { key: 'ACCEPTED', label: 'Restaurant Accepted' },
  { key: 'PREPARING', label: 'Preparing Food' },
  { key: 'READY_FOR_PICKUP', label: 'Ready for Pickup' },
  { key: 'RIDER_ASSIGNED', label: 'Rider Assigned' },
  { key: 'OUT_FOR_DELIVERY', label: 'Out for Delivery' },
  { key: 'DELIVERED', label: 'Delivered' }
];
export const STATUS_LABELS = {
  PAYMENT_PENDING: 'Awaiting Payment',
  PLACED: 'Order Placed',
  ACCEPTED: 'Accepted',
  REJECTED: 'Rejected',
  PREPARING: 'Preparing',
  READY_FOR_PICKUP: 'Ready for Pickup',
  RIDER_ASSIGNED: 'Rider Assigned',
  PICKED_UP: 'Picked Up',
  OUT_FOR_DELIVERY: 'Out for Delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  PAYMENT_FAILED: 'Payment Failed'
};
export function statusBadgeClass(s) {
  if (s === 'DELIVERED') return 'badge-success';
  if (['REJECTED', 'CANCELLED', 'PAYMENT_FAILED'].includes(s)) return 'badge-danger';
  if (['OUT_FOR_DELIVERY', 'RIDER_ASSIGNED', 'PICKED_UP'].includes(s)) return 'badge-info';
  return 'badge-orange';
}
