import type { Prisma, PrismaClient } from "@xueleai/database";
import type { PaymentAction, PaymentProduct, PaymentProvider, PaymentScene } from "./payment-channel.types.js";

const minute = 60_000;
const checkoutMinutes = 15;
const preparationLeaseMs = 30_000;
export const firstCheckDelayMs = minute;

const legacyValidity = [
  { products: ["WECHAT_H5"], minutes: 5 },
  { products: ["WECHAT_NATIVE", "WECHAT_JSAPI", "ALIPAY_PRECREATE"], minutes: 120 },
  { products: ["ALIPAY_PAGE", "ALIPAY_WAP"], minutes: 15 * 24 * 60 }
] satisfies Array<{ products: PaymentProduct[]; minutes: number }>;

export function checkoutLifetimeMs(product: PaymentProduct) {
  // The WeChat H5 redirect link itself is usable for only five minutes.
  return (product === "WECHAT_H5" ? 5 : checkoutMinutes) * minute;
}

export function checkoutDeadline(order: {
  product: PaymentProduct;
  checkoutExpiresAt?: Date | null;
  createdAt: Date;
}) {
  if (order.checkoutExpiresAt) return order.checkoutExpiresAt;
  // Orders created before merchant deadlines were sent to the gateways.
  const legacyMinutes = legacyValidity.find(rule => rule.products.some(product => product === order.product))!.minutes;
  return new Date(order.createdAt.getTime() + legacyMinutes * minute);
}

type CheckoutStatusInput = Parameters<typeof checkoutDeadline>[0] & {
  status: string;
  nextChannelActionAt?: Date | null;
  paymentUrl?: string | null;
  qrCodeUrl?: string | null;
  launchParams?: Prisma.JsonValue | null;
  providerPayload?: Prisma.JsonValue | null;
};

export function checkoutStatus(order: CheckoutStatusInput) {
  const raw = order.providerPayload;
  const mock = raw && typeof raw === "object" && !Array.isArray(raw) && raw.mode === "LOCAL_MOCK";
  const real = !mock;
  const pending = order.status === "CREATED" || order.status === "PAYING";
  const expiresAt = real && pending ? checkoutDeadline(order) : null;
  const now = Date.now();
  const expired = expiresAt !== null && expiresAt.getTime() <= now;
  const preparing = real && order.status === "CREATED";
  const canRetryPreparation = preparing && (order.nextChannelActionAt?.getTime() ?? 0) <= now;
  const names: Record<string, string> = { CREATED: "已创建", PAYING: "待付款", PAID: "已支付", CLOSED: "已关闭", FAILED: "支付失败" };
  let statusName = names[order.status] ?? order.status;
  if (expired) statusName = "付款入口已过期";
  else if (preparing) statusName = canRetryPreparation ? "待重试" : "正在准备付款";

  const response = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.alipay_trade_query_response : null;
  const notFound = response && typeof response === "object" && !Array.isArray(response)
    && response.sub_code === "ACQ.TRADE_NOT_EXIST";
  const channelMessage = pending && notFound ? "支付宝尚未查到交易（ACQ.TRADE_NOT_EXIST）" : null;
  return { statusName, checkoutExpiresAt: expiresAt, checkoutExpired: expired, canRetryPreparation, channelMessage,
    paymentMode: real ? "REAL" as const : "UNCONFIGURED" as const };
}

export function nextUnpaidCheck(createdAt: Date, notFound: boolean, now = Date.now()) {
  const age = now - createdAt.getTime();
  // Keep accepting callbacks and manual checks even after automatic lookups finish.
  if (notFound && age >= 7 * 24 * 60 * minute) return null;
  return new Date(now + (age < 30 * minute ? 2 : age < 24 * 60 * minute ? 60 : 360) * minute);
}

interface CheckoutTerms {
  userId: string;
  provider: PaymentProvider;
  product: PaymentProduct;
  scene: PaymentScene;
  action: PaymentAction;
  orderNo: string;
  rechargeProductId: string | null;
  membershipSnapshot?: Prisma.InputJsonObject & { planId: string; period: string };
  amountCny: string;
  credits: number;
  clientIp: string | null;
  userAgent: string | null;
}

export function reserveCheckout(prisma: PrismaClient, terms: CheckoutTerms, previousOrderId?: string, simulate = false) {
  return prisma.$transaction(async tx => {
    // Serialize the local reservation only. Gateway I/O runs after commit.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"checkout:" + terms.userId}, 0))`;
    if (previousOrderId) {
      const previous = await tx.paymentOrder.findFirstOrThrow({ where: { id: previousOrderId, userId: terms.userId },
        include: { replacementOrder: true } });
      if (previous.status === "PAID") return { order: previous, prepare: false };
      if (previous.replacementOrder) return { order: previous.replacementOrder, prepare: false };
      if (previous.status === "CREATED" && checkoutStatus(previous).paymentMode === "UNCONFIGURED" &&
          (!simulate || previous.product !== terms.product || !previous.amountCny.equals(terms.amountCny) || previous.credits !== terms.credits)) {
        const closed = await tx.paymentOrder.updateMany({ where:{id:previous.id, status:"CREATED"}, data:{status:"CLOSED"} });
        if (!closed.count) return { order: await tx.paymentOrder.findUniqueOrThrow({ where: {id:previous.id} }), prepare: false };
      }
    }
    const now = Date.now();
    const lease = new Date(now + preparationLeaseMs);
    const lifetime = checkoutLifetimeMs(terms.product);
    const samePackage: Prisma.PaymentOrderWhereInput = {
      userId: terms.userId, rechargeProductId: terms.rechargeProductId, replacementOrderId: null,
      ...(terms.membershipSnapshot ? { AND: [
        { membershipSnapshot: { path: ["planId"], equals: terms.membershipSnapshot.planId } },
        { membershipSnapshot: { path: ["period"], equals: terms.membershipSnapshot.period } }
      ] } : {})
    };
    const existing = await tx.paymentOrder.findFirst({
      where: simulate ? { ...samePackage, status: "CREATED", providerPayload: { equals: { mode: "LOCAL_MOCK" } } } :
      { ...samePackage,
        OR: [
          { status: { in: ["CREATED", "PAYING"] }, checkoutExpiresAt: { gt: new Date(now) } },
          ...legacyValidity.map(rule => ({ status: "PAYING" as const, product: { in: rule.products }, checkoutExpiresAt: null,
            createdAt: { gt: new Date(now - rule.minutes * minute) } })),
          ...(previousOrderId ? [{ id: previousOrderId, product: terms.product, status: "CREATED" as const, checkoutExpiresAt: null,
            createdAt: { gt: new Date(now - lifetime) } }] : [])
        ]
      },
      orderBy: { createdAt: "desc" }
    });
    if (!existing) {
      if (!previousOrderId && !simulate) {
        const last = await tx.paymentOrder.findFirst({ where: samePackage, orderBy: { createdAt: "desc" } });
        if (last?.checkoutExpiresAt && (last.status === "PAYING" || last.status === "CREATED")) return { order: last, prepare: false };
      }
      const order = await tx.paymentOrder.create({
        data: { ...terms, ...(simulate ? { providerPayload: { mode: "LOCAL_MOCK" } }
          : { checkoutExpiresAt: new Date(now + lifetime), nextChannelActionAt: lease }) }
      });
      if (previousOrderId) {
        await tx.paymentOrder.update({ where: { id: previousOrderId }, data: { replacementOrderId: order.id } });
      }
      return { order, prepare: !simulate };
    }
    if (previousOrderId && existing.id !== previousOrderId) {
      await tx.paymentOrder.update({ where: { id: previousOrderId }, data: { replacementOrderId: existing.id } });
    }
    if (!simulate && existing.status === "CREATED" && existing.product === terms.product && existing.scene === terms.scene &&
        (existing.nextChannelActionAt?.getTime() ?? 0) <= now) {
      const claimed = await tx.paymentOrder.updateMany({
        where: { id: existing.id, status: "CREATED", nextChannelActionAt: existing.nextChannelActionAt },
        data: { nextChannelActionAt: lease, checkoutExpiresAt: existing.checkoutExpiresAt ?? new Date(now + lifetime) }
      });
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id: existing.id } });
      return { order, prepare: claimed.count === 1 };
    }
    return { order: existing, prepare: false };
  });
}
