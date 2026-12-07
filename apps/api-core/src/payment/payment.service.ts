import { MembershipService, type MembershipSnapshot } from "../membership/membership.service.js";
import { membershipPeriodEnd } from "../membership/membership-rules.js";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import { getPrismaClient, type Prisma } from "@xueleai/database";
import { AppException } from "../common/app-exception.js";
import { CreatePaymentOrderDto } from "./dto/create-payment-order.dto.js";
import { UpsertBillingProductDto } from "./dto/billing-product.dto.js";
import { checkoutDeadline, checkoutStatus, firstCheckDelayMs, nextUnpaidCheck, reserveCheckout } from "./payment-checkout.js";
import { AlipayClient } from "./alipay.client.js";
import { amountToCents, WechatPayClient } from "./wechat-pay.client.js";
import { PaymentConfigService } from "./payment-config.service.js";
import { detectPaymentScene, paymentProductName, paymentSceneName, resolvePaymentProduct } from "./payment-scene.js";
import { toInputJson } from "./payment-crypto.js";
import { getClientIp, getHeaderValue, getUserAgent, type HeaderRequestLike } from "../security/request-types.js";
import type {
  ChannelQueryResult,
  PaymentProduct,
  PaymentProvider,
  PaymentScene,
  VerifiedPaymentResult
} from "./payment-channel.types.js";

export { type PaymentProvider } from "./payment-channel.types.js";

const defaultBillingProducts = [
  {
    code: "starter",
    name: "入门充值包",
    amountCny: "19.90",
    credits: 1990,
    description: "适合体验基础内容生成流程。",
    benefitsMarkdown: "- 适合体验基础内容生成流程\n- 支持基础 AI 对话、文章生成和工具体验\n- 充值点数长期有效，可在用户中心查看流水",
    sortOrder: 10
  },
  {
    code: "growth",
    name: "增长充值包",
    amountCny: "49.90",
    credits: 5990,
    description: "适合连续使用和小规模内容运营。",
    benefitsMarkdown: "- 适合连续使用和小规模内容运营\n- 支持更高频的文本、图片、语音等体验区任务\n- 推荐给正在验证工具站内容生产流程的用户",
    sortOrder: 20
  },
  {
    code: "pro",
    name: "专业充值包",
    amountCny: "99.00",
    credits: 12900,
    description: "适合高频任务和团队试运行。",
    benefitsMarkdown: "- 适合高频任务和团队试运行\n- 支持多场景 AI 任务消耗与钱包流水追踪\n- 推荐给内容运营、产品验证和团队内部测试使用",
    sortOrder: 30
  }
] as const;

type RechargeProduct = {
  id: string;
  code: string;
  name: string;
  billingMode: string;
  amountCny: { toString(): string };
  credits: number;
  description: string | null;
  benefitsMarkdown: string | null;
  sortOrder: number;
  isEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};
type AvailablePaymentProduct = Awaited<ReturnType<PaymentConfigService["listAvailableProducts"]>>[number];

interface NotifyInput {
  provider: PaymentProvider;
  body: Record<string, unknown>;
  headers?: Record<string, unknown>;
  verified: VerifiedPaymentResult;
}

@Injectable()
export class PaymentService {
  private readonly prisma = getPrismaClient();

  constructor(
    @Inject(PaymentConfigService)
    private readonly paymentConfigService: PaymentConfigService,
    @Inject(AlipayClient)
    private readonly alipayClient: AlipayClient,
    @Inject(WechatPayClient)
    private readonly wechatPayClient: WechatPayClient,
    @Inject(MembershipService) private readonly membershipService: MembershipService = new MembershipService()
  ) {}

  async createOrder(userId: string, dto: CreatePaymentOrderDto, request?: HeaderRequestLike) {
    const userAgent = this.clientUserAgent(request);
    const clientIp = this.clientIp(request);
    const scene = dto.scene ?? detectPaymentScene(userAgent);
    const product = resolvePaymentProduct(dto.provider, scene);

    if (!product) {
      throw new AppException(40004, "当前环境不支持所选支付方式", HttpStatus.BAD_REQUEST);
    }

    const productAvailable = await this.paymentConfigService.isProductAvailable(product);

    if (!productAvailable && !this.isMockPaymentAllowed()) {
      throw new AppException(40004, "支付方式未启用或配置不完整", HttpStatus.BAD_REQUEST);
    }

    const membershipSnapshot = dto.packageCode.startsWith("membership:") ? await this.membershipService.snapshot(dto.packageCode) : null;
    const selectedPackage = membershipSnapshot
      ? { id: null, amountCny: membershipSnapshot.amountCny, credits: membershipSnapshot.credits }
      : await this.getPackage(dto.packageCode);
    const terms = {
      userId, provider: dto.provider, scene, product, clientIp, userAgent,
      rechargeProductId: selectedPackage.id,
      membershipSnapshot: membershipSnapshot ? { ...membershipSnapshot } : undefined,
      amountCny: selectedPackage.amountCny.toString(),
      credits: selectedPackage.credits,
      action: this.paymentAction(product),
      orderNo: this.createOrderNo()
    };
    if ((dto.expectedAmountCny !== undefined && amountToCents(dto.expectedAmountCny) !== amountToCents(terms.amountCny)) ||
        (dto.expectedCredits !== undefined && dto.expectedCredits !== terms.credits)) {
      throw new AppException(40004, "套餐价格或点数已更新，请核对后再次确认", HttpStatus.CONFLICT);
    }
    const matchesQuote = (record: Prisma.PaymentOrderGetPayload<object>) =>
      amountToCents(terms.amountCny) === amountToCents(record.amountCny.toString()) && record.credits === terms.credits &&
      isDeepStrictEqual(record.membershipSnapshot, terms.membershipSnapshot ?? null);
    const offerOrder = (record: Prisma.PaymentOrderGetPayload<object>) => {
      const result = this.toPaymentOrder(record);
      return matchesQuote(record) || record.status === "PAID" ? result :
        { ...result, needsQuoteReview: true, paymentUrl: null, qrCodeUrl: null, launchParams: null };
    };
    if (dto.previousOrderId) {
      const previous = await this.prisma.paymentOrder.findFirst({
        where: {
          userId, id: dto.previousOrderId, rechargeProductId: selectedPackage.id,
          ...(membershipSnapshot ? {
            AND: [
              { membershipSnapshot: { path: ["planId"], equals: membershipSnapshot.planId } },
              { membershipSnapshot: { path: ["period"], equals: membershipSnapshot.period } }
            ]
          } : {})
        }
      });
      if (!previous) throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
      if (previous.status === "PAID") return this.toPaymentOrder(previous);
      if (previous.replacementOrderId) return offerOrder(await this.findUserCheckout(userId, previous.replacementOrderId));
      const replacing = !matchesQuote(previous) || previous.product !== product || previous.scene !== scene ||
        (product === "WECHAT_H5" && previous.clientIp !== clientIp);
      const resume = await this.checkBeforeReplacement(previous, replacing);
      if (resume) return resume;
    }
    const { order, prepare } = await reserveCheckout(this.prisma, terms, dto.previousOrderId, !productAvailable);
    if (!matchesQuote(order) && (order.status === "CREATED" || order.status === "PAYING")) {
      if (prepare) await this.prisma.paymentOrder.updateMany({ where: { id: order.id, status: "CREATED", nextChannelActionAt: order.nextChannelActionAt },
        data: { nextChannelActionAt: null } });
      return offerOrder(order);
    }
    if (!prepare) return this.toPaymentOrder(order);
    const claim = { id: order.id, status: "CREATED" as const, nextChannelActionAt: order.nextChannelActionAt };

    try {
      const channel = await this.createChannelOrder(product, userId, {
        orderNo: order.orderNo, amountCny: order.amountCny.toString(), credits: order.credits,
        clientIp, expiresAt: checkoutDeadline(order)
      });
      if (channel.paymentMode !== "REAL") {
        throw new AppException(40004, "支付渠道暂不可用，请稍后重试", HttpStatus.BAD_REQUEST);
      }
      await this.prisma.paymentOrder.updateMany({
        where: claim,
        data: {
          status: "PAYING", action: channel.action, paymentUrl: channel.paymentUrl, qrCodeUrl: channel.qrCodeUrl,
          launchParams: channel.launchParams ?? undefined, providerPayload: channel.providerPayload ?? undefined,
          nextChannelActionAt: new Date(Date.now() + firstCheckDelayMs)
        }
      });
    } catch (error) {
      // A lost gateway response may already have created the remote order. Retry its merchant order number.
      await this.prisma.paymentOrder.updateMany({ where: claim, data: { nextChannelActionAt: null } });
      throw error;
    }
    return this.toPaymentOrder(await this.prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } }));
  }

  private async checkBeforeReplacement(previous: Prisma.PaymentOrderGetPayload<object>, replacing: boolean) {
    const { checkoutExpired: expired, paymentMode } = checkoutStatus(previous);
    if (paymentMode === "UNCONFIGURED") return null;
    if (previous.status === "CREATED" && replacing && !expired) {
      throw new AppException(40004, "原付款入口正在准备，请稍后再更换", HttpStatus.CONFLICT);
    }
    if (previous.status !== "PAYING" && !(previous.status === "CREATED" && previous.checkoutExpiresAt && expired)) return null;

    const checked = await this.syncStoredOrder(previous);
    if (checked.order.status === "PAID") return checked.order;
    if (checked.order.status === "PAYING" && !replacing && !checked.order.checkoutExpired) return checked.order;
    if (checked.channelStatus !== "UNPAID") return null;
    if (checked.notFound) {
      if (expired) return null;
      throw new AppException(40004, "原付款入口仍有效，请查询付款结果或在到期后更换", HttpStatus.CONFLICT);
    }
    const client = previous.provider === "ALIPAY" ? this.alipayClient : this.wechatPayClient;
    const closed = await client.closeUnpaidOrder(previous.orderNo).catch(() => false);
    if (closed) {
      await this.prisma.paymentOrder.updateMany({ where: { id: previous.id, status: { in: ["CREATED", "PAYING"] } },
        data: { status: "CLOSED", nextChannelActionAt: null } });
      return null;
    }
    // A payment can win the race with a request to close its order.
    const latest = await this.syncOrder(previous.id);
    if (latest.order.status === "PAID") return latest.order;
    if (latest.order.status === "CLOSED") return null;
    throw new AppException(40004, "渠道正在核对原订单，请稍后查询付款结果", HttpStatus.CONFLICT);
  }

  async getOrder(userId: string, id: string) {
    return this.toPaymentOrder(await this.findUserCheckout(userId, id));
  }

  private async findUserCheckout(userId: string, id: string) {
    const visited = new Set<string>();
    while (!visited.has(id)) {
      visited.add(id);
      const order = await this.prisma.paymentOrder.findFirst({ where: { id, userId } });
      if (!order) throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
      if (order.status === "PAID" || !order.replacementOrderId) return order;
      id = order.replacementOrderId;
    }
    throw new AppException(50002, "订单关联异常，请联系管理员核对", HttpStatus.CONFLICT);
  }

  async syncUserOrder(userId: string, id: string) {
    return this.syncStoredOrder(await this.findUserCheckout(userId, id));
  }

  async listAdminOrders() {
    const orders = await this.prisma.paymentOrder.findMany({
      include: {
        user: {
          select: {
            id: true,
            email: true,
            nickname: true
          }
        }
      },
      orderBy: {
        createdAt: "desc"
      },
      take: 100
    });

    return orders.map((order) => this.toPaymentOrder(order));
  }

  async getAdminOrder(id: string) {
    const order = await this.prisma.paymentOrder.findUnique({
      where: {
        id
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            nickname: true
          }
        }
      }
    });

    if (!order) {
      throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
    }

    return this.toPaymentOrder(order);
  }

  async listNotifyLogs(orderNo?: string) {
    const logs = await this.prisma.paymentNotifyLog.findMany({
      where: orderNo
        ? {
            orderNo
          }
        : undefined,
      orderBy: {
        createdAt: "desc"
      },
      take: 100
    });

    return logs.map((log) => ({
      id: log.id,
      provider: log.provider,
      providerName: this.providerName(log.provider),
      orderNo: log.orderNo,
      headers: log.headers,
      body: log.body,
      verifyResult: log.verifyResult,
      processResult: log.processResult,
      errorMessage: log.errorMessage,
      createdAt: log.createdAt
    }));
  }

  async handleAlipayNotify(body: Record<string, unknown>, headers: Record<string, unknown> = {}) {
    let verified: VerifiedPaymentResult;

    try {
      verified = await this.alipayClient.verifyNotify(body);
    } catch (error) {
      await this.logFailedNotify("ALIPAY", body, headers, error);
      throw error;
    }

    return this.handleVerifiedNotify({
      provider: "ALIPAY",
      body,
      headers,
      verified
    });
  }

  async handleWechatNotify(
    body: Record<string, unknown>,
    request: {
      rawBody?: Buffer;
      headers: Record<string, string | string[] | undefined>;
    }
  ) {
    const headers = sanitizeHeaders(request.headers);
    let verified: VerifiedPaymentResult;

    try {
      verified = await this.wechatPayClient.verifyNotify(body, request);
    } catch (error) {
      await this.logFailedNotify("WECHAT_PAY", body, headers, error);
      throw error;
    }

    return this.handleVerifiedNotify({
      provider: "WECHAT_PAY",
      body,
      headers,
      verified
    });
  }

  async handleMockNotify(provider: PaymentProvider, body: Record<string, unknown>) {
    if (provider !== "ALIPAY" && provider !== "WECHAT_PAY") {
      throw new AppException(40001, "支付渠道不支持", HttpStatus.BAD_REQUEST);
    }

    if (!this.isMockPaymentAllowed()) {
      throw new AppException(40301, "当前环境未启用模拟支付", HttpStatus.FORBIDDEN);
    }

    const orderNo = this.extractString(body.orderNo ?? body.out_trade_no);
    const providerTradeNo = this.extractString(
      body.providerTradeNo ?? body.trade_no ?? body.transaction_id
    );
    const amountCny = this.extractString(body.amountCny ?? body.total_amount);

    if (!orderNo) {
      throw new AppException(40001, "支付通知缺少订单号", HttpStatus.BAD_REQUEST);
    }

    const order = await this.prisma.paymentOrder.findUnique({
      where: {
        orderNo
      }
    });

    if (!order) {
      throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
    }

    if (checkoutStatus(order).paymentMode !== "UNCONFIGURED") {
      throw new AppException(40301, "仅支持本地模拟订单", HttpStatus.FORBIDDEN);
    }
    return this.handleVerifiedNotify({
      provider, body, headers: {},
      verified: {
        orderNo,
        providerTradeNo: providerTradeNo || `MOCK${Date.now()}`,
        paidAt: new Date(),
        amountCny: amountCny || order.amountCny.toString(),
        raw: toInputJson(body) as Prisma.InputJsonValue
      }
    });
  }

  async syncOrder(id: string) {
    const order = await this.prisma.paymentOrder.findFirst({ where: { id } });
    if (!order) {
      throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
    }
    return this.syncStoredOrder(order);
  }

  private async syncStoredOrder(order: Prisma.PaymentOrderGetPayload<object>) {
    if (order.status === "PAID" || order.status === "CLOSED" || order.status === "FAILED") {
      return { synced: false, credited: false, order: this.toPaymentOrder(order), wallet: null,
        channelStatus: order.status === "PAID" ? "PAID" : "CLOSED" };
    }
    if (checkoutStatus(order).paymentMode === "UNCONFIGURED") {
      return { synced: false, credited: false, order: this.toPaymentOrder(order), wallet: null, channelStatus: "UNPAID" };
    }
    const queryResult = await this.queryChannelOrder(order.provider, order.orderNo);
    this.assertOrderMatches(order, queryResult);

    if (queryResult.paid) {
      if (!queryResult.providerTradeNo || !queryResult.amountCny) {
        throw new AppException(40004, "渠道未返回完整的付款金额和流水号，请稍后核对", HttpStatus.BAD_REQUEST);
      }
      const settled = await this.settlePaidOrder(order.provider, {
        orderNo: order.orderNo,
        providerTradeNo: queryResult.providerTradeNo,
        amountCny: queryResult.amountCny,
        paidAt: queryResult.paidAt ?? new Date(),
        raw: queryResult.raw
      });
      return { synced: true, credited: settled.credited, order: settled.order, wallet: settled.wallet, channelStatus: "PAID" };
    }

    // A callback can settle between the network request and this write.
    await this.prisma.paymentOrder.updateMany({
      where: { id: order.id, status: queryResult.closed ? { in: ["CREATED", "PAYING"] } : "PAYING" },
      data: {
        ...(queryResult.closed ? { status: "CLOSED" as const } : {}),
        providerPayload: queryResult.raw,
        nextChannelActionAt: queryResult.closed ? null : nextUnpaidCheck(order.createdAt, Boolean(queryResult.notFound))
      }
    });
    const current = await this.prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } });
    const channelStatus = current.status === "PAID" ? "PAID" : current.status === "CLOSED" ? "CLOSED" : "UNPAID";
    return { synced: true, credited: false, order: this.toPaymentOrder(current), wallet: null, channelStatus, notFound: Boolean(queryResult.notFound) };
  }

  async supplementOrder(id: string) {
    const result = await this.syncOrder(id);

    if (result.channelStatus !== "PAID") {
      throw new AppException(40004, "支付渠道未确认成功，不能手动补单", HttpStatus.BAD_REQUEST);
    }

    return result;
  }

  private async handleVerifiedNotify(input: NotifyInput) {
    const orderNo = input.verified.orderNo;
    const log = await this.prisma.paymentNotifyLog.create({
      data: {
        provider: input.provider,
        orderNo,
        headers: this.toJson(input.headers ?? {}),
        body: this.toJson(input.body),
        verifyResult: "SUCCESS",
        processResult: "PENDING"
      }
    });

    try {
      const result = await this.settlePaidOrder(input.provider, input.verified);

      await this.prisma.paymentNotifyLog.update({
        where: {
          id: log.id
        },
        data: {
          processResult: result.credited ? "CREDITED" : "DUPLICATE"
        }
      });

      return result;
    } catch (error) {
      await this.prisma.paymentNotifyLog.update({
        where: {
          id: log.id
        },
        data: {
          processResult: "FAILED",
          errorMessage: error instanceof Error ? error.message : "支付通知处理失败"
        }
      });

      throw error;
    }
  }

  private async logFailedNotify(
    provider: PaymentProvider,
    body: Record<string, unknown>,
    headers: Record<string, unknown>,
    error: unknown
  ) {
    const orderNo = this.extractString(body.orderNo ?? body.out_trade_no);

    await this.prisma.paymentNotifyLog.create({
      data: {
        provider,
        orderNo: orderNo || null,
        headers: this.toJson(headers),
        body: this.toJson(body),
        verifyResult: "FAILED",
        processResult: "FAILED",
        errorMessage: error instanceof Error ? error.message : "支付通知验签失败"
      }
    });
  }

  private async settlePaidOrder(expectedProvider: PaymentProvider, verified: VerifiedPaymentResult) {
    const result = await this.prisma.$transaction(async (transaction) => {
      const order = await transaction.paymentOrder.findUnique({
        where: {
          orderNo: verified.orderNo
        }
      });

      if (!order) {
        throw new AppException(40401, "支付订单不存在", HttpStatus.NOT_FOUND);
      }

      if (order.provider !== expectedProvider) {
        throw new AppException(40001, "支付渠道与订单不匹配", HttpStatus.BAD_REQUEST);
      }

      this.assertAmountMatches(order.amountCny.toString(), verified.amountCny);

      if (order.status === "PAID") {
        const updatedOrder = await transaction.paymentOrder.update({
          where: {
            id: order.id
          },
          data: {
            providerTradeNo: verified.providerTradeNo || order.providerTradeNo,
            notifyRaw: verified.raw
          }
        });
        const wallet = await this.ensureWallet(transaction, order.userId);

        return {
          credited: false,
          order: updatedOrder,
          wallet
        };
      }

      if (order.status === "CLOSED" || order.status === "FAILED") {
        throw new AppException(40004, "订单已关闭，不能入账", HttpStatus.BAD_REQUEST);
      }

      const statusChanged = await transaction.paymentOrder.updateMany({
        where: {
          id: order.id,
          status: {
            in: ["CREATED", "PAYING"]
          }
        },
        data: {
          status: "PAID",
          nextChannelActionAt: null,
          providerTradeNo: verified.providerTradeNo || undefined,
          notifyRaw: verified.raw,
          paidAt: verified.paidAt
        }
      });

      if (statusChanged.count === 0) {
        const currentOrder = await transaction.paymentOrder.findUniqueOrThrow({
          where: {
            id: order.id
          }
        });
        if (currentOrder.status !== "PAID") {
          throw new AppException(40004, "渠道已收款，订单状态冲突，请核对渠道流水", HttpStatus.CONFLICT);
        }
        const wallet = await this.ensureWallet(transaction, order.userId);

        return {
          credited: false,
          order: currentOrder,
          wallet
        };
      }

      await this.ensureWallet(transaction, order.userId);
      if (order.membershipSnapshot) {
        // All membership settlements for this account serialize on the wallet row.
        await transaction.$queryRaw`SELECT "id" FROM "wallets" WHERE "userId" = ${order.userId} FOR UPDATE`;
        const snapshot = order.membershipSnapshot as unknown as MembershipSnapshot;
        const now = new Date();
        const latest = await transaction.membershipPeriod.findFirst({where:{userId:order.userId,endsAt:{gt:now}},orderBy:{endsAt:"desc"}});
        const startsAt = latest?.endsAt ?? now;
        await transaction.membershipPeriod.create({data:{
          userId:order.userId, orderId:order.id, planId:snapshot.planId, name:snapshot.name,
          rank:snapshot.rank, storageGb:snapshot.storageGb, learnerLimit:snapshot.learnerLimit,
          benefits:snapshot.benefits, credits:order.credits, remainingCredits:order.credits,
          startsAt, endsAt:membershipPeriodEnd(startsAt,snapshot.period)
        }});
        const wallet = await this.ensureWallet(transaction, order.userId);
        const updatedOrder = await transaction.paymentOrder.findUniqueOrThrow({where:{id:order.id}});
        return {credited:true,order:updatedOrder,wallet};
      }
      const wallet = await transaction.wallet.update({
        where: {
          userId: order.userId
        },
        data: {
          availableCredits: {
            increment: order.credits
          },
          totalTopUpCredits: {
            increment: order.credits
          }
        }
      });

      await transaction.ledgerEntry.create({
        data: {
          userId: order.userId,
          type: "TOP_UP",
          amount: order.credits,
          balanceAfter: wallet.availableCredits,
          relatedOrderId: order.id,
          idempotencyKey: `payment:${order.id}:top-up`,
          note: `${this.providerName(order.provider)}充值 ${order.credits} 点`
        }
      });

      const updatedOrder = await transaction.paymentOrder.findUniqueOrThrow({
        where: {
          id: order.id
        }
      });

      return {
        credited: true,
        order: updatedOrder,
        wallet
      };
    });

    return {
      credited: result.credited,
      order: this.toPaymentOrder(result.order),
      wallet: result.wallet
    };
  }

  private async createChannelOrder(
    product: PaymentProduct,
    userId: string,
    order: {
      orderNo: string;
      amountCny: string;
      credits: number;
      clientIp: string | null;
      expiresAt: Date;
    }
  ) {
    if (product === "ALIPAY_PRECREATE") {
      return this.alipayClient.createPrecreatePayOrder(order);
    }

    if (product === "ALIPAY_PAGE") {
      return this.alipayClient.createPagePayOrder(order);
    }

    if (product === "ALIPAY_WAP") {
      return this.alipayClient.createWapPayOrder(order);
    }

    if (product === "WECHAT_NATIVE") {
      return this.wechatPayClient.createNativeOrder(order);
    }

    if (product === "WECHAT_H5") {
      if (!order.clientIp) {
        throw new AppException(40001, "微信 H5 支付缺少客户端 IP", HttpStatus.BAD_REQUEST);
      }

      return this.wechatPayClient.createH5Order({
        ...order,
        clientIp: order.clientIp
      });
    }

    const user = await this.prisma.user.findUnique({
      where: {
        id: userId
      },
      select: {
        wechatOpenId: true
      }
    });

    if (!user?.wechatOpenId) {
      throw new AppException(40004, "请先完成微信授权后再发起支付", HttpStatus.BAD_REQUEST);
    }

    return this.wechatPayClient.createJsapiOrder({
      ...order,
      openId: user.wechatOpenId
    });
  }

  private async queryChannelOrder(provider: PaymentProvider, orderNo: string) {
    if (provider === "ALIPAY") {
      return this.alipayClient.queryOrder(orderNo);
    }

    return this.wechatPayClient.queryOrder(orderNo);
  }

  private assertOrderMatches(
    order: {
      orderNo: string;
      amountCny: { toString(): string };
    },
    queryResult: ChannelQueryResult
  ) {
    if (queryResult.orderNo !== order.orderNo) {
      throw new AppException(40001, "支付渠道订单号不匹配", HttpStatus.BAD_REQUEST);
    }

    if (queryResult.amountCny) {
      this.assertAmountMatches(order.amountCny.toString(), queryResult.amountCny);
    }
  }

  private assertAmountMatches(expected: string, actual: string) {
    if (amountToCents(expected) !== amountToCents(actual)) {
      throw new AppException(40001, "支付金额与本地订单不匹配", HttpStatus.BAD_REQUEST);
    }
  }

  private async ensureWallet(transaction: Prisma.TransactionClient, userId: string) {
    return transaction.wallet.upsert({
      where: {
        userId
      },
      update: {},
      create: {
        userId
      }
    });
  }

  async listRechargeProducts() {
    await this.ensureDefaultBillingProducts();

    const products = await this.prisma.billingProduct.findMany({
      where: {
        billingMode: "RECHARGE",
        isEnabled: true
      },
      orderBy: [
        {
          sortOrder: "asc"
        },
        {
          createdAt: "asc"
        }
      ]
    });

    return products.map((product) => this.toBillingProduct(product));
  }

  async listAdminBillingProducts() {
    await this.ensureDefaultBillingProducts();

    const products = await this.prisma.billingProduct.findMany({
      orderBy: [
        {
          sortOrder: "asc"
        },
        {
          createdAt: "asc"
        }
      ]
    });

    return products.map((product) => this.toBillingProduct(product));
  }

  async createAdminBillingProduct(dto: UpsertBillingProductDto) {
    const billingMode = dto.billingMode ?? "RECHARGE";

    if (billingMode !== "RECHARGE") {
      throw new AppException(40001, "订阅模式和混合模式暂未开放", HttpStatus.BAD_REQUEST);
    }

    const product = await this.prisma.billingProduct.create({
      data: {
        code: await this.resolveBillingProductCode(dto.code),
        name: dto.name.trim(),
        billingMode,
        amountCny: this.normalizeAmountCny(dto.amountCny),
        credits: dto.credits,
        description: this.normalizeOptionalText(dto.description),
        benefitsMarkdown: this.normalizeOptionalText(dto.benefitsMarkdown),
        sortOrder: dto.sortOrder ?? 100,
        isEnabled: dto.isEnabled ?? true
      }
    });

    return this.toBillingProduct(product);
  }

  async updateAdminBillingProduct(id: string, dto: UpsertBillingProductDto) {
    const existing = await this.prisma.billingProduct.findUnique({
      where: {
        id
      }
    });

    if (!existing) {
      throw new AppException(40401, "产品不存在", HttpStatus.NOT_FOUND);
    }

    const billingMode = dto.billingMode ?? existing.billingMode;

    if (billingMode !== "RECHARGE") {
      throw new AppException(40001, "订阅模式和混合模式暂未开放", HttpStatus.BAD_REQUEST);
    }

    const product = await this.prisma.billingProduct.update({
      where: {
        id
      },
      data: {
        code: await this.resolveBillingProductCode(dto.code ?? existing.code, existing.id),
        name: dto.name.trim(),
        billingMode,
        amountCny: this.normalizeAmountCny(dto.amountCny),
        credits: dto.credits,
        description: this.normalizeOptionalText(dto.description),
        benefitsMarkdown: this.normalizeOptionalText(dto.benefitsMarkdown),
        sortOrder: dto.sortOrder ?? existing.sortOrder,
        isEnabled: dto.isEnabled ?? false
      }
    });

    return this.toBillingProduct(product);
  }

  async deleteAdminBillingProduct(id: string) {
    const relatedOrderCount = await this.prisma.paymentOrder.count({
      where: {
        rechargeProductId: id
      }
    });

    if (relatedOrderCount > 0) {
      throw new AppException(40004, "该产品已有支付订单，不能删除，可改为停用", HttpStatus.BAD_REQUEST);
    }

    await this.prisma.billingProduct.delete({
      where: {
        id
      }
    });

    return {};
  }

  private async getPackage(packageCode: string): Promise<RechargeProduct> {
    await this.ensureDefaultBillingProducts();
    const selectedPackage = await this.prisma.billingProduct.findFirst({
      where: {
        code: packageCode,
        billingMode: "RECHARGE",
        isEnabled: true
      }
    });

    if (!selectedPackage) {
      throw new AppException(40001, "充值套餐不存在", HttpStatus.BAD_REQUEST);
    }

    return selectedPackage;
  }

  private async ensureDefaultBillingProducts() {
    for (const product of defaultBillingProducts) {
      await this.prisma.billingProduct.upsert({
        where: {
          code: product.code
        },
        update: {},
        create: {
          code: product.code,
          name: product.name,
          billingMode: "RECHARGE",
          amountCny: product.amountCny,
          credits: product.credits,
          description: product.description,
          benefitsMarkdown: product.benefitsMarkdown,
          sortOrder: product.sortOrder,
          isEnabled: true
        }
      });
    }
  }

  private async createBillingProductCode() {
    for (let index = 0; index < 5; index += 1) {
      const code = `recharge-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
      const existing = await this.prisma.billingProduct.findUnique({
        where: {
          code
        },
        select: {
          id: true
        }
      });

      if (!existing) {
        return code;
      }
    }

    throw new AppException(50001, "产品编码生成失败", HttpStatus.INTERNAL_SERVER_ERROR);
  }

  private async resolveBillingProductCode(value?: string, existingId?: string) {
    const code = value?.trim() || (existingId ? "" : await this.createBillingProductCode());

    if (!code) {
      throw new AppException(40001, "产品编码不能为空", HttpStatus.BAD_REQUEST);
    }

    if (code.length > 64 || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(code)) {
      throw new AppException(
        40001,
        "产品编码只能使用小写字母、数字和短横线，且不能以短横线开头或结尾",
        HttpStatus.BAD_REQUEST
      );
    }

    const existing = await this.prisma.billingProduct.findUnique({
      where: {
        code
      },
      select: {
        id: true
      }
    });

    if (existing && existing.id !== existingId) {
      throw new AppException(40001, "产品编码已存在", HttpStatus.BAD_REQUEST);
    }

    return code;
  }

  private normalizeAmountCny(value: string) {
    const amount = Number(value);

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppException(40001, "价格必须大于 0", HttpStatus.BAD_REQUEST);
    }

    return amount.toFixed(2);
  }

  private normalizeOptionalText(value: string | undefined) {
    const text = value?.trim();

    return text || null;
  }

  private toBillingProduct(product: RechargeProduct) {
    return {
      id: product.id,
      code: product.code,
      name: product.name,
      billingMode: product.billingMode,
      billingModeName: this.billingModeName(product.billingMode),
      amountCny: product.amountCny.toString(),
      credits: product.credits,
      description: product.description ?? "",
      benefitsMarkdown: product.benefitsMarkdown ?? "",
      sortOrder: product.sortOrder,
      isEnabled: product.isEnabled,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt
    };
  }

  private billingModeName(mode: string) {
    const names: Record<string, string> = {
      RECHARGE: "充值模式",
      SUBSCRIPTION: "订阅模式",
      MIXED: "混合模式"
    };

    return names[mode] ?? mode;
  }

  private createOrderNo() {
    const timestamp = new Date()
      .toISOString()
      .replace(/\D/g, "")
      .slice(0, 14);
    const suffix = randomBytes(4).toString("hex").toUpperCase();

    return `PAY${timestamp}${suffix}`;
  }

  private toPaymentOrder(order: {
    id: string;
    userId: string;
    provider: PaymentProvider;
    scene: PaymentScene;
    product: PaymentProduct;
    action: "REDIRECT" | "QR_CODE" | "WECHAT_JSAPI";
    orderNo: string;
    amountCny: { toString(): string };
    credits: number;
    status: string;
    providerTradeNo: string | null;
    paymentUrl?: string | null;
    qrCodeUrl?: string | null;
    launchParams?: Prisma.JsonValue | null;
    providerPayload?: Prisma.JsonValue | null;
    notifyRaw?: Prisma.JsonValue | null;
    membershipSnapshot?: Prisma.JsonValue | null;
    rechargeProductId?: string | null;
    paidAt: Date | null;
    checkoutExpiresAt?: Date | null;
    nextChannelActionAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
    user?: {
      id: string;
      email: string;
      nickname: string;
    };
  }) {
    const checkout = checkoutStatus(order);

    return {
      id: order.id,
      userId: order.userId,
      user: order.user ?? null,
      provider: order.provider,
      providerName: this.providerName(order.provider),
      scene: order.scene,
      product: order.product,
      action: order.action,
      orderNo: order.orderNo,
      amountCny: order.amountCny.toString(),
      credits: order.credits,
      membershipSnapshot: order.membershipSnapshot ?? null,
      rechargeProductId: order.rechargeProductId ?? null,
      status: order.status,
      ...checkout,
      providerTradeNo: order.providerTradeNo,
      paymentUrl: order.paymentUrl ?? null,
      qrCodeUrl: order.qrCodeUrl ?? null,
      launchParams: order.launchParams ?? null,
      providerPayload: order.providerPayload ?? null,
      notifyRaw: order.notifyRaw ?? null,
      paidAt: order.paidAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      mockPaymentAllowed: checkout.paymentMode === "UNCONFIGURED" && this.isMockPaymentAllowed(),
      mockPaymentUrl: `https://mock-pay.local/${order.provider.toLowerCase()}/${order.orderNo}`,
      mockQrCodeUrl: `mock://payment/${order.provider.toLowerCase()}/${order.orderNo}`
    };
  }

  private providerName(provider: PaymentProvider) {
    return provider === "ALIPAY" ? "支付宝" : "微信支付";
  }

  async listAvailableProducts(userId: string) {
    const [configuredProducts, user] = await Promise.all([
      this.paymentConfigService.listAvailableProducts(),
      this.prisma.user.findUnique({
        where: {
          id: userId
        },
        select: {
          wechatOpenId: true
        }
      })
    ]);
    const products = this.isMockPaymentAllowed()
      ? this.withMockPaymentProducts(configuredProducts)
      : configuredProducts;
    const configuredProductNames = new Set(configuredProducts.map((product) => product.product));

    return products.map((product) => ({
      ...product,
      requiresAuthorization: configuredProductNames.has(product.product) && product.product === "WECHAT_JSAPI" && !user?.wechatOpenId
    }));
  }

  private withMockPaymentProducts(products: AvailablePaymentProduct[]) {
    const existingProducts = new Set(products.map((product) => product.product));
    const mockProducts: AvailablePaymentProduct[] = [
      {
        provider: "ALIPAY",
        providerName: "支付宝",
        scene: "DESKTOP_WEB",
        sceneName: paymentSceneName("DESKTOP_WEB"),
        product: "ALIPAY_PRECREATE",
        productName: paymentProductName("ALIPAY_PRECREATE"),
        description: "本地模拟支付宝扫码支付"
      },
      {
        provider: "ALIPAY",
        providerName: "支付宝",
        scene: "MOBILE_WEB",
        sceneName: paymentSceneName("MOBILE_WEB"),
        product: "ALIPAY_WAP",
        productName: paymentProductName("ALIPAY_WAP"),
        description: "本地模拟支付宝手机网站支付"
      },
      {
        provider: "WECHAT_PAY",
        providerName: "微信支付",
        scene: "DESKTOP_WEB",
        sceneName: paymentSceneName("DESKTOP_WEB"),
        product: "WECHAT_NATIVE",
        productName: paymentProductName("WECHAT_NATIVE"),
        description: "本地模拟微信 Native 扫码支付"
      },
      {
        provider: "WECHAT_PAY",
        providerName: "微信支付",
        scene: "MOBILE_WEB",
        sceneName: paymentSceneName("MOBILE_WEB"),
        product: "WECHAT_H5",
        productName: paymentProductName("WECHAT_H5"),
        description: "本地模拟微信 H5 支付"
      },
      {
        provider: "WECHAT_PAY",
        providerName: "微信支付",
        scene: "WECHAT_BROWSER",
        sceneName: paymentSceneName("WECHAT_BROWSER"),
        product: "WECHAT_JSAPI",
        productName: paymentProductName("WECHAT_JSAPI"),
        description: "本地模拟微信 JSAPI 支付"
      }
    ];

    return [
      ...products,
      ...mockProducts.filter((product) => !existingProducts.has(product.product))
    ];
  }

  private isMockPaymentAllowed() {
    return process.env.ENABLE_MOCK_PAYMENT_NOTIFY === "1" && process.env.NODE_ENV !== "production";
  }

  private paymentAction(product: PaymentProduct) {
    if (product === "ALIPAY_PRECREATE" || product === "WECHAT_NATIVE") {
      return "QR_CODE" as const;
    }

    if (product === "WECHAT_JSAPI") {
      return "WECHAT_JSAPI" as const;
    }

    return "REDIRECT" as const;
  }

  private clientIp(request?: HeaderRequestLike) {
    if (!request) {
      return null;
    }

    const forwarded = getHeaderValue(request.headers["x-client-ip"])?.trim();

    return forwarded || getClientIp(request);
  }

  private clientUserAgent(request?: HeaderRequestLike) {
    if (!request) {
      return null;
    }

    const forwarded = getHeaderValue(request.headers["x-client-user-agent"])?.trim();

    return forwarded || getUserAgent(request);
  }

  private extractString(value: unknown) {
    return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  }

  private toJson(value: Record<string, unknown>): Prisma.InputJsonValue {
    return toInputJson(value) as Prisma.InputJsonValue;
  }
}

function sanitizeHeaders(headers: Record<string, unknown>) {
  const allowed = [
    "wechatpay-signature",
    "wechatpay-timestamp",
    "wechatpay-nonce",
    "wechatpay-serial",
    "content-type",
    "user-agent"
  ];
  const result: Record<string, unknown> = {};

  for (const key of allowed) {
    const value = headers[key];

    if (value) {
      result[key] = value;
    }
  }

  return result;
}
