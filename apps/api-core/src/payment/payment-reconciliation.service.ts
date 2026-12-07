import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { getPrismaClient } from "@xueleai/database";
import { PaymentService } from "./payment.service.js";

@Injectable()
export class PaymentReconciliationService implements OnModuleInit, OnModuleDestroy {
  private readonly prisma = getPrismaClient();
  private readonly logger = new Logger(PaymentReconciliationService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(PaymentService) private readonly payments: PaymentService) {}

  onModuleInit() {
    if (process.env.NODE_ENV === "test" || process.env.PAYMENT_RECONCILIATION_ENABLED === "0") return;
    this.timer = setInterval(() => void this.checkDueOrders().catch(() => {
      this.logger.warn("读取待核对支付订单失败，将在下一轮重试");
    }), 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async checkDueOrders() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.prisma.paymentOrder.findMany({
        where: { status: "PAYING", nextChannelActionAt: { lte: new Date() } },
        select: { id: true, nextChannelActionAt: true },
        orderBy: { nextChannelActionAt: "asc" }, take: 12
      });
      for (const order of due) {
        // Claim immediately before each lookup. An interrupted lookup becomes eligible again.
        const claimed = await this.prisma.paymentOrder.updateMany({
          where: { ...order, status: "PAYING" },
          data: { nextChannelActionAt: new Date(Date.now() + 15 * 60_000) }
        });
        if (!claimed.count) continue;
        try {
          await this.payments.syncOrder(order.id);
        } catch {
          this.logger.warn(`支付订单 ${order.id} 暂未核实，将自动重试`);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
