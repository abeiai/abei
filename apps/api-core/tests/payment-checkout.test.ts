import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";
import { BadRequestException, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { getPrismaClient } from "@xueleai/database";
import { assertCreatorTestDatabase, creatorTestHttpPort } from "./helpers/abei-test-environment.js";
import { PaymentController } from "../src/payment/payment.controller.js";
import { AuthService } from "../src/auth/auth.service.js";
import { ProfileContextService } from "../src/profiles/profile-context.service.js";
import { WechatOAuthService } from "../src/payment/wechat-oauth.service.js";
import { AlipayClient, buildAlipaySignContent } from "../src/payment/alipay.client.js";
import { PaymentService } from "../src/payment/payment.service.js";
import { PaymentReconciliationService } from "../src/payment/payment-reconciliation.service.js";
import { checkoutStatus } from "../src/payment/payment-checkout.js";
import { signRsaSha256 } from "../src/payment/payment-crypto.js";
import type { PaymentConfigService } from "../src/payment/payment-config.service.js";
import type { WechatPayClient } from "../src/payment/wechat-pay.client.js";

test("支付渠道收到持久化后的协议确认，失败通知保持非成功响应", async () => {
  let accept = true;
  const handle = async () => {
    if (!accept) throw new BadRequestException("付款通知未通过校验");
    return { credited: true };
  };
  @Module({ controllers: [PaymentController], providers: [
    { provide: PaymentService, useValue: { handleAlipayNotify: handle, handleWechatNotify: handle } },
    ...[AuthService, ProfileContextService, WechatOAuthService].map(provide => ({ provide, useValue: {} }))
  ] })
  class NotificationTestModule {}
  const app = await NestFactory.create(NotificationTestModule, { logger: false });
  const port = creatorTestHttpPort(process.env.ABEI_PAYMENT_TEST_PORT ?? "3667");
  try {
    app.setGlobalPrefix("api");
    await app.listen(port, "127.0.0.1");
    const notify = (provider: string) => fetch(`http://127.0.0.1:${port}/api/payment/${provider}/notify`, { method: "POST" });
    const alipay = await notify("alipay");
    assert.equal(alipay.status, 200);
    assert.match(alipay.headers.get("content-type") ?? "", /text\/plain/);
    assert.equal(await alipay.text(), "success");
    const wechat = await notify("wechat");
    assert.equal(wechat.status, 204);
    assert.equal(await wechat.text(), "");
    accept = false;
    assert.equal((await notify("alipay")).status, 400);
    assert.equal((await notify("wechat")).status, 400);
  } finally {
    await app.close();
  }
});

test("支付宝预下单后查无交易保留待付款，其他错误保留渠道错误码", async (t) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const client = new AlipayClient({ getAlipayRuntimeConfig: async () => ({
    appId: "test", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
    gatewayUrl: "https://example.invalid"
  }) } as PaymentConfigService);
  let subCode = "ACQ.TRADE_NOT_EXIST";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    alipay_trade_query_response: { code: "40004", sub_code: subCode, sub_msg: "不要返回渠道原文" }
  }));
  const query = await client.queryOrder("fixture-order");
  assert.equal(query.paid, false);
  assert.equal(query.closed, false);
  assert.equal(query.notFound, true);
  subCode = "ACQ.ACCESS_FORBIDDEN";
  await assert.rejects(client.queryOrder("fixture-order"), (e: Error) =>
    e.message.includes(subCode) && !e.message.includes("不要返回渠道原文"));
});

test("旧版无付款码的真实订单可恢复，隔天查到的支付宝付款保留渠道时间", async (t) => {
  const status = checkoutStatus({ status: "CREATED", product: "WECHAT_NATIVE", createdAt: new Date() });
  assert.equal(status.paymentMode, "REAL");
  assert.equal(status.canRetryPreparation, true);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const client = new AlipayClient({ getAlipayRuntimeConfig: async () => ({
    appId: "test", privateKey: pem, publicKey: publicKey.export({ type: "spki", format: "pem" }), gatewayUrl: "https://example.invalid"
  }) } as PaymentConfigService);
  const raw = JSON.stringify({
    code: "10000", trade_status: "TRADE_SUCCESS", out_trade_no: "fixture", trade_no: "trade", total_amount: "399.00",
    send_pay_date: "2026-11-24 03:32:15"
  }, null, 2);
  let signature = signRsaSha256(raw, pem);
  t.mock.method(globalThis, "fetch", async () => new Response(`{"alipay_trade_query_response":${raw},"sign":"${signature}"}`));
  assert.equal((await client.queryOrder("fixture")).paidAt?.toISOString(), "2026-11-23T19:32:15.000Z");
  signature = "";
  await assert.rejects(client.queryOrder("fixture"), /支付宝应答验签失败/);
  const notice = { app_id: "test", out_trade_no: "fixture", trade_no: "trade", trade_status: "TRADE_SUCCESS",
    total_amount: "399.00", gmt_payment: "2026-11-24 03:32:15" };
  const signed = { ...notice, sign_type: "RSA2", sign: signRsaSha256(buildAlipaySignContent(notice), pem) };
  const verified = await client.verifyNotify(signed);
  assert.equal(verified.orderNo, "fixture");
  assert.equal(verified.paidAt.toISOString(), "2026-11-23T19:32:15.000Z");
});

test("并发确认同一套餐和渠道共用一次下单，重试和结算保持订单一致", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async (t) => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const user = await prisma.user.create({ data: {
    email: `payment-${randomUUID()}@example.invalid`, nickname: "支付测试", passwordHash: "test-unusable"
  } });
  t.after(async () => { await prisma.user.delete({ where: { id: user.id } }); await prisma.$disconnect(); });
  const config = { isProductAvailable: async () => true } as PaymentConfigService;
  let calls = 0;
  let failOnce = false;
  let trades: "paid" | "closed" | "missing" = "missing";
  const ali = {
    createPrecreatePayOrder: async ({ orderNo }: { orderNo: string }) => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 40));
      if (failOnce) { failOnce = false; throw new Error("渠道暂不可用"); }
      return { product: "ALIPAY_PRECREATE", action: "QR_CODE", qrCodeUrl: `https://example.invalid/${orderNo}`, paymentMode: "REAL" };
    },
    queryOrder: async (orderNo: string) => ({
      orderNo, paid: trades === "paid", closed: trades === "closed", notFound: trades === "missing",
      paidAt: new Date(), providerTradeNo: trades === "paid" ? "test-trade" : null,
      amountCny: trades === "paid" ? "19.90" : null,
      raw: { alipay_trade_query_response: trades === "missing" ? { sub_code: "ACQ.TRADE_NOT_EXIST" } : { trade_status: trades } }
    })
  } as unknown as AlipayClient;
  const service = new PaymentService(config, ali, {} as WechatPayClient);
  const buy = (packageCode = "starter") => service.createOrder(user.id, { provider: "ALIPAY", packageCode, scene: "DESKTOP_WEB" });
  const orders = await Promise.all(Array.from({ length: 5 }, () => buy()));
  assert.equal(new Set(orders.map(o => o.id)).size, 1);
  assert.equal(calls, 1);
  const active = await buy();
  const crossChannel = (previousOrderId?: string) => service.createOrder(user.id,
    { provider: "WECHAT_PAY", packageCode: "starter", scene: "DESKTOP_WEB", previousOrderId });
  assert.equal((await crossChannel()).id, active.id);
  await assert.rejects(crossChannel(active.id), /原付款入口仍有效/);
  await assert.rejects(service.createOrder(user.id, {
    provider: "ALIPAY", packageCode: "starter", expectedAmountCny: "10"
  }), /价格或点数已更新/);
  assert.ok(active.qrCodeUrl);
  assert.equal(active.status, "PAYING");
  assert.equal(calls, 1);

  failOnce = true;
  await assert.rejects(buy("growth"), /渠道暂不可用/);
  const other = await buy("growth");
  assert.notEqual(other.id, active.id);
  assert.equal(await prisma.paymentOrder.count({ where: { userId: user.id } }), 2);

  await prisma.paymentOrder.update({ where: { id: active.id }, data: { checkoutExpiresAt: new Date(0) } });
  assert.match((await service.getOrder(user.id, active.id)).statusName, /过期/);
  const missing = await service.syncUserOrder(user.id, active.id);
  assert.equal(missing.credited, false);
  assert.match(missing.order.statusName, /过期/);
  assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.id } }), 0);
  const envBefore = process.env.ENABLE_MOCK_PAYMENT_NOTIFY;
  process.env.ENABLE_MOCK_PAYMENT_NOTIFY = "1";
  try {
    await assert.rejects(service.handleMockNotify("ALIPAY", { orderNo: active.orderNo }), /本地模拟订单/);
  } finally {
    if (envBefore === undefined) delete process.env.ENABLE_MOCK_PAYMENT_NOTIFY;
    else process.env.ENABLE_MOCK_PAYMENT_NOTIFY = envBefore;
  }

  trades = "paid";
  const synced = await Promise.all([service.syncOrder(active.id), service.syncUserOrder(user.id, active.id)]);
  assert.equal(synced.filter(x => x.credited).length, 1);
  trades = "closed";
  assert.equal((await service.syncOrder(active.id)).order.status, "PAID");
  assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.id, type: "TOP_UP" } }), 1);
});

test("换渠道先关闭原订单，旧链接重试和回调并发只入账一次", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async (t) => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const user = await prisma.user.create({ data: { email: `switch-${randomUUID()}@example.invalid`, nickname: "换渠道", passwordHash: "test" } });
  t.after(async () => { await prisma.user.delete({ where: { id: user.id } }); await prisma.$disconnect(); });
  const config = { isProductAvailable: async () => true } as PaymentConfigService;
  const events: string[] = [];
  let paidDuringClose = true;
  const query = (orderNo: string, paid: boolean) => ({
    orderNo, paid, closed: false, amountCny: paid ? "19.90" : null, providerTradeNo: paid ? "test-switch-trade" : null,
    paidAt: new Date(), raw: { paid }
  });
  let wechatPaid = false;
  const wechat = {
    createNativeOrder: async () => { events.push("wechat-create"); return { paymentMode: "REAL", action: "QR_CODE", qrCodeUrl: "weixin://fixture" }; },
    queryOrder: async (n: string) => query(n, wechatPaid),
    closeUnpaidOrder: async () => { events.push("wechat-close"); wechatPaid = paidDuringClose; return !wechatPaid; }
  } as unknown as WechatPayClient;
  let aliPaid = false;
  const ali = {
    createPrecreatePayOrder: async () => { events.push("alipay-create"); return { paymentMode: "REAL", action: "QR_CODE", qrCodeUrl: "https://example.invalid/fixture" }; },
    queryOrder: async (n: string) => query(n, aliPaid),
    verifyNotify: async (body: { out_trade_no: string }) => ({
      orderNo: body.out_trade_no, providerTradeNo: "test-switch-trade", amountCny: "19.90", paidAt: new Date(), raw: {}
    })
  } as unknown as AlipayClient;
  const service = new PaymentService(config, ali, wechat);
  const create = (provider: "WECHAT_PAY" | "ALIPAY", previousOrderId?: string) =>
    service.createOrder(user.id, { provider, packageCode: "starter", scene: "DESKTOP_WEB", previousOrderId });
  const first = await create("WECHAT_PAY");
  const raced = await create("ALIPAY", first.id);
  assert.equal(raced.id, first.id);
  assert.equal(raced.status, "PAID");
  assert.deepEqual(events, ["wechat-create", "wechat-close"]);

  wechatPaid = false;
  paidDuringClose = false;
  const second = await create("WECHAT_PAY");
  const switched = await create("ALIPAY", second.id);
  assert.deepEqual(events.slice(-3), ["wechat-create", "wechat-close", "alipay-create"]);
  assert.equal((await service.getAdminOrder(second.id)).status, "CLOSED");
  assert.equal((await service.getOrder(user.id, second.id)).id, switched.id);
  assert.notEqual(switched.id, second.id);
  assert.equal((await create("ALIPAY", second.id)).id, switched.id);
  aliPaid = true;
  await prisma.paymentOrder.update({ where: { id: switched.id }, data: { nextChannelActionAt: new Date(0) } });
  await Promise.all([new PaymentReconciliationService(service).checkDueOrders(),
    service.handleAlipayNotify({ out_trade_no: switched.orderNo }), service.syncUserOrder(user.id, switched.id)]);
  assert.equal((await create("ALIPAY", second.id)).status, "PAID");
  assert.equal(await prisma.ledgerEntry.count({ where: { relatedOrderId: switched.id } }), 1);
  assert.equal(await prisma.paymentOrder.count({where: {userId:user.id}}), 3);
});

test("调价后屏蔽旧付款码，连续换码后的首个链接可查到最终收款", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async t => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const user = await prisma.user.create({ data: { email: `price-${randomUUID()}@example.invalid`, nickname: "调价", passwordHash: "test" } });
  const pack = await prisma.billingProduct.create({ data: { code: `quote-${randomUUID()}`, name: "测试", amountCny: "399", credits: 50000 } });
  t.after(async () => {
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.billingProduct.delete({ where: { id: pack.id } });
    await prisma.$disconnect();
  });
  let paid = false;
  const ali = {
    createPrecreatePayOrder: async ({orderNo}: {orderNo:string}) => ({ paymentMode:"REAL", action:"QR_CODE", qrCodeUrl:`https://example.invalid/${orderNo}` }),
    closeUnpaidOrder: async () => true,
    queryOrder: async (orderNo:string) => ({ orderNo, paid, closed:false, notFound:false,
      amountCny:paid?"199":null, providerTradeNo:paid?"fixture-final":null, raw:{} })
  } as unknown as AlipayClient;
  const service = new PaymentService({ isProductAvailable: async () => true } as PaymentConfigService, ali, {} as WechatPayClient);
  const buy = (amount:string, previousOrderId?:string) => service.createOrder(user.id, {
    packageCode:pack.code, provider:"ALIPAY", scene:"DESKTOP_WEB", previousOrderId, expectedAmountCny:amount
  });
  const first = await buy("399");
  await prisma.billingProduct.update({ where:{id:pack.id}, data:{amountCny:"199", credits:30000} });
  const review = await buy("199");
  assert.equal(review.id, first.id);
  assert.ok("needsQuoteReview" in review && review.needsQuoteReview);
  assert.equal(review.qrCodeUrl, null);
  const next = await buy("199", first.id);
  assert.notEqual(next.id, first.id);
  assert.equal(next.amountCny,"199");
  assert.equal(next.credits,30000);
  await prisma.paymentOrder.update({ where:{id:next.id}, data:{checkoutExpiresAt:new Date(0)} });
  const last = await buy("199",next.id);
  assert.notEqual(last.id,next.id);
  paid = true;
  const final = await service.syncUserOrder(user.id,first.id);
  assert.equal(final.order.id,last.id);
  assert.equal(final.order.status,"PAID");
  assert.equal((await service.getOrder(user.id,first.id)).id,last.id);
  assert.equal((await service.getAdminOrder(first.id)).status,"CLOSED");
  assert.equal(await prisma.ledgerEntry.count({where:{userId:user.id}}),1);
});

test("本地模拟付款也会复用订单，确认换渠道后可继续付款", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async t => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const user = await prisma.user.create({ data: { email: `simulation-${randomUUID()}@example.invalid`, nickname: "模拟", passwordHash: "test" } });
  const before = process.env.ENABLE_MOCK_PAYMENT_NOTIFY;
  process.env.ENABLE_MOCK_PAYMENT_NOTIFY = "1";
  t.after(async () => {
    if (before === undefined) delete process.env.ENABLE_MOCK_PAYMENT_NOTIFY;
    else process.env.ENABLE_MOCK_PAYMENT_NOTIFY = before;
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });
  const service = new PaymentService({ isProductAvailable: async () => false } as PaymentConfigService, {} as AlipayClient, {} as WechatPayClient);
  const buy = (provider: "ALIPAY" | "WECHAT_PAY", previousOrderId?: string) =>
    service.createOrder(user.id, { provider, packageCode: "starter", scene: "DESKTOP_WEB", previousOrderId });
  const [one, two] = await Promise.all([buy("ALIPAY"), buy("ALIPAY")]);
  assert.equal(one.id, two.id);
  assert.equal(one.mockPaymentAllowed, true);
  const switched = await buy("WECHAT_PAY", one.id);
  assert.notEqual(switched.id, one.id);
  assert.equal(switched.provider, "WECHAT_PAY");
  await service.handleMockNotify("WECHAT_PAY", { orderNo: switched.orderNo });
  assert.equal((await service.getOrder(user.id, one.id)).status, "PAID");
  assert.equal(await prisma.paymentOrder.count({ where: { userId: user.id } }), 2);
});

test("399 元年付会员跨渠道并发确认只发一个付款码和一个 50000 点会员周期", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async t => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const plan = await prisma.membershipPlan.create({ data: {
    name: "测试基础会员", rank: 1, benefits: [],
    prices: [{ period: "YEAR", originalPriceCny: "399.00", salePriceCny: null, discountPercent: 100, credits: 50000, isEnabled: true }]
  } });
  const user = await prisma.user.create({ data: { email: `annual-${randomUUID()}@example.invalid`, nickname: "年付", passwordHash: "test" } });
  t.after(async () => {
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.membershipPlan.delete({ where: { id: plan.id } });
    await prisma.$disconnect();
  });
  let calls = 0;
  const prepare = async () => {
    calls++;
    return { paymentMode: "REAL", action: "QR_CODE", qrCodeUrl: "https://example.invalid/annual" };
  };
  const confirm = async (orderNo: string) => ({
    orderNo, paid: true, closed: false, providerTradeNo: "annual-fixture", amountCny: "399.00", raw: {}
  });
  const service = new PaymentService({ isProductAvailable: async () => true } as PaymentConfigService,
    { createPrecreatePayOrder: prepare, queryOrder: confirm } as unknown as AlipayClient,
    { createNativeOrder: prepare, queryOrder: confirm } as unknown as WechatPayClient);
  const methods = ["WECHAT_PAY", "ALIPAY", "WECHAT_PAY", "ALIPAY", "WECHAT_PAY"] as const;
  const orders = await Promise.all(methods.map(provider => service.createOrder(user.id, {
    provider, scene: "DESKTOP_WEB", packageCode: `membership:${plan.id}:YEAR`, expectedAmountCny: "399", expectedCredits: 50000
  })));
  assert.equal(new Set(orders.map(order => order.id)).size, 1);
  assert.equal(calls, 1);
  assert.ok(orders.some(order => order.qrCodeUrl));
  const id = orders[0].id;
  await Promise.all([service.syncOrder(id), service.syncUserOrder(user.id, id)]);
  const periods = await prisma.membershipPeriod.findMany({ where: { userId: user.id } });
  assert.equal(periods.length, 1);
  assert.equal(periods[0].remainingCredits, 50000);
});

test("后台自动核对历史未付订单，渠道异常重试，查无交易保留人工核对", {
  skip: process.env.RUN_PAYMENT_INTEGRATION !== "1"
}, async (t) => {
  assertCreatorTestDatabase();
  const prisma = getPrismaClient();
  const user = await prisma.user.create({ data: { email: `worker-${randomUUID()}@example.invalid`, nickname: "后台查单", passwordHash: "test" } });
  t.after(async () => { await prisma.user.delete({ where: { id: user.id } }); await prisma.$disconnect(); });
  const old = new Date(Date.now() - 14 * 86400000);
  const [missing, closed, unknown] = await Promise.all(["missing", "closed", "unavailable"].map(kind =>
    prisma.paymentOrder.create({ data: { userId: user.id, orderNo: kind + randomUUID(),
      provider: "ALIPAY", product: "ALIPAY_PRECREATE", scene: "DESKTOP_WEB", action: "QR_CODE",
      amountCny: "399", credits: 50000, status: "PAYING", qrCodeUrl: "https://example.invalid/qr",
      createdAt: old, nextChannelActionAt: new Date(0) } })));
  const ali = { queryOrder: async (orderNo: string) => {
    if (orderNo === unknown.orderNo) throw new Error("local fixture offline");
    return { orderNo, paid: false, closed: orderNo === closed.orderNo, notFound: orderNo === missing.orderNo,
      providerTradeNo: null, amountCny: null, paidAt: null, raw: {} };
  } } as unknown as AlipayClient;
  const service = new PaymentService({} as PaymentConfigService, ali, {} as WechatPayClient);
  await new PaymentReconciliationService(service).checkDueOrders();
  assert.equal((await service.getOrder(user.id, closed.id)).status, "CLOSED");
  const retired = await prisma.paymentOrder.findUniqueOrThrow({ where: { id: missing.id } });
  assert.equal(retired.nextChannelActionAt, null);
  assert.equal(checkoutStatus(retired).statusName, "付款入口已过期");
  assert.equal((await service.syncUserOrder(user.id, retired.id)).credited, false);
  const failedCheck = await prisma.paymentOrder.findUniqueOrThrow({ where: { id: unknown.id } });
  assert.equal(failedCheck.status, "PAYING");
  assert.ok(failedCheck.nextChannelActionAt && failedCheck.nextChannelActionAt.getTime() > Date.now());
  assert.equal(await prisma.ledgerEntry.count({ where: { userId: user.id } }), 0);
});
