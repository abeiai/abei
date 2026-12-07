import assert from "node:assert/strict";
import test from "node:test";

import {
  isPendingPaymentStatus,
  paymentPollNeedsRefresh,
  paymentSyncPath
} from "../src/lib/payment-polling.js";

test("支付轮询使用用户订单同步接口", () => {
  assert.equal(paymentSyncPath("order-1"), "/api/payment/orders/order-1/sync");
  assert.equal(paymentSyncPath("order/with/slash"), "/api/payment/orders/order%2Fwith%2Fslash/sync");
});

test("渠道状态或下单准备状态变化时才刷新结算页", () => {
  const pending = { id: "first", status: "PAYING" };
  assert.equal(paymentPollNeedsRefresh(pending, pending), false);
  assert.equal(paymentPollNeedsRefresh(pending, { ...pending, status: "PAID" }), true);
  assert.equal(paymentPollNeedsRefresh(pending, { ...pending, status: "CLOSED" }), true);
  assert.equal(paymentPollNeedsRefresh(pending, { ...pending, id: "replacement" }), true);
  assert.equal(paymentPollNeedsRefresh(pending, { ...pending, checkoutExpired: true }), true);
  assert.equal(paymentPollNeedsRefresh({ ...pending, status: "CREATED" }, { ...pending, status: "CREATED", canRetryPreparation: true }), true);
});

test("支付轮询只对待处理订单继续查单", () => {
  assert.equal(isPendingPaymentStatus("CREATED"), true);
  assert.equal(isPendingPaymentStatus("PAYING"), true);
  assert.equal(isPendingPaymentStatus("PAID"), false);
  assert.equal(isPendingPaymentStatus("CLOSED"), false);
  assert.equal(isPendingPaymentStatus("FAILED"), false);
  assert.equal(isPendingPaymentStatus(null), false);
});
