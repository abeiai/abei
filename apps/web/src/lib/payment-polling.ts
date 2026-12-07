export function paymentSyncPath(orderId: string) {
  return `/api/payment/orders/${encodeURIComponent(orderId)}/sync`;
}

export function isPendingPaymentStatus(status: string | null | undefined) {
  return status === "CREATED" || status === "PAYING";
}

type PolledOrder = { id: string; status: string; canRetryPreparation?: boolean; checkoutExpired?: boolean };

export function paymentPollNeedsRefresh(previous: PolledOrder, order: PolledOrder) {
  return order.id !== previous.id || order.status !== previous.status ||
    (order.checkoutExpired && !previous.checkoutExpired) ||
    (order.status === "CREATED" && Boolean(order.canRetryPreparation) !== Boolean(previous.canRetryPreparation));
}
