"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PaymentProviderLabel } from "./payment-provider-label";
import { PaymentPoller } from "./payment-poller";
import { WechatJsapiLauncher } from "./wechat-jsapi-launcher";
import { detectPaymentScene } from "@/lib/payment-scene";
import type { AvailablePaymentProduct, PaymentOrder, PaymentScene } from "@/lib/billing-api";
import { isPendingPaymentStatus } from "@/lib/payment-polling";

type CheckoutOrder = Pick<PaymentOrder, "id" | "amountCny" | "provider" | "providerName" | "status" | "action" | "scene" |
  "paymentMode" | "paymentUrl" | "launchParams" | "checkoutExpiresAt" | "checkoutExpired" | "canRetryPreparation">;

interface CheckoutProps {
  action: (data: FormData) => void;
  packageCode: string;
  amount: string;
  credits: number;
  quoteChanged: boolean;
  products: AvailablePaymentProduct[];
  initialScene: PaymentScene;
  authorizeUrl: string;
  order: CheckoutOrder | null;
  qrCodeDataUrl: string | null;
  error?: string;
  mockForm?: ReactNode;
}

function PaymentChoices({ products, selected, select, authorizeUrl, submitLabel }: {
  products: AvailablePaymentProduct[];
  selected: AvailablePaymentProduct;
  select: (product: AvailablePaymentProduct) => void;
  authorizeUrl: string;
  submitLabel: string | null;
}) {
  const { pending } = useFormStatus();
  return (
    <fieldset className="space-y-4" disabled={pending} aria-busy={pending}>
      <legend className="sr-only">支付方式</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {products.map(item => (
          <label key={item.product} className="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-4 has-checked:border-primary has-checked:bg-primary/5 focus-within:ring-2 focus-within:ring-ring">
            <input type="radio" name="provider" className="accent-primary" value={item.provider}
              checked={item.product === selected.product} onChange={() => select(item)} />
            <PaymentProviderLabel provider={item.provider} providerName={item.providerName} />
          </label>
        ))}
      </div>
      {selected.requiresAuthorization
        ? <Button asChild><a href={authorizeUrl}>授权微信支付</a></Button>
        : submitLabel && <Button className="w-full" type="submit" disabled={pending}>
            {pending ? "正在获取付款信息…" : submitLabel}
          </Button>}
    </fieldset>
  );
}

export function PaymentOrderForm({ action, packageCode, amount, credits, quoteChanged, products, initialScene, authorizeUrl,
  order, qrCodeDataUrl, error, mockForm }: CheckoutProps) {
  const [scene, setScene] = useState(initialScene);
  const [provider, setProvider] = useState(order?.provider);
  const [expiredDeadline, setExpiredDeadline] = useState<string>();
  useEffect(() => { setScene(detectPaymentScene(navigator.userAgent)); }, []);
  useEffect(() => {
    if (!order?.checkoutExpiresAt) return;
    const deadline = order.checkoutExpiresAt;
    const remaining = Date.parse(deadline) - Date.now();
    const timer = window.setTimeout(() => setExpiredDeadline(deadline), Math.max(remaining, 0));
    return () => window.clearTimeout(timer);
  }, [order?.checkoutExpiresAt]);
  const choices = products.filter(item => item.scene === scene);
  const selected = choices.find(item => item.provider === provider) ?? choices[0];
  const pending = isPendingPaymentStatus(order?.status);
  const expired = order?.checkoutExpired || Boolean(expiredDeadline && expiredDeadline === order?.checkoutExpiresAt);
  const sameMethod = order && order.scene === scene && (!selected || order.provider === selected.provider);
  const showCurrent = order && sameMethod && pending && !expired && !quoteChanged && !order.canRetryPreparation;
  const switching = selected && order && pending && !sameMethod && !expired;
  const submitLabel = showCurrent ? null
    : quoteChanged ? `按当前套餐确认 ¥${amount}`
    : switching ? `关闭原付款入口，换用${selected.providerName} ¥${amount}`
    : sameMethod && (expired || order.canRetryPreparation) ? `重新获取付款信息 ¥${amount}`
    : `确认支付 ¥${amount}`;

  if (order?.status === "PAID") {
    return <p role="status" className="flex items-center gap-2 text-sm font-medium">
      <CheckCircle2 className="size-5 text-primary" />支付成功，权益已到账
    </p>;
  }
  return <div className="space-y-5">
    {selected ? <form action={action}>
      <input name="packageCode" type="hidden" value={packageCode} />
      <input name="expectedAmountCny" type="hidden" value={amount} />
      <input name="expectedCredits" type="hidden" value={credits} />
      <input name="scene" type="hidden" value={scene} />
      <input name="returnPath" type="hidden" value="/pricing" />
      {order && <input name="previousOrderId" type="hidden" value={order.id} />}
      <PaymentChoices products={choices} selected={selected} select={item => setProvider(item.provider)}
        authorizeUrl={authorizeUrl} submitLabel={submitLabel} />
    </form> : !showCurrent && <p className="text-sm text-muted-foreground">当前暂无可用的新付款入口。</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {quoteChanged && pending && <p role="status" className="text-sm text-muted-foreground">
      套餐已更新。原订单金额为 ¥{order?.amountCny}。{selected && `当前套餐为 ¥${amount}、${credits.toLocaleString("zh-CN")} 点。`}
    </p>}
    {switching && <p className="text-sm text-muted-foreground">已扫码付款请先查询原订单的付款结果。</p>}
    {sameMethod && pending && !expired && order.canRetryPreparation && <p role="status" className="text-sm text-muted-foreground">付款信息尚未就绪，可以重试。</p>}
    {order?.status === "CLOSED" || order?.status === "FAILED"
      ? <p role="status" className="text-sm text-muted-foreground">{order.status === "CLOSED" ? "原订单已关闭" : "原订单支付失败"}，可重新选择支付方式。</p>
      : pending && expired && <p role="status" className="text-sm text-muted-foreground">原付款入口已过期。如已付款，请先查询结果。</p>}
    {showCurrent && <div className="flex flex-col items-center gap-3 rounded-xl border bg-muted/20 p-5 text-center">
      {order.paymentMode === "UNCONFIGURED" ? mockForm
        : order.status === "CREATED" ? <p role="status">正在准备付款信息…</p>
        : order.action === "QR_CODE" && qrCodeDataUrl ? <>
          <img alt={`${order.providerName}付款二维码`} width="180" height="180" src={qrCodeDataUrl} />
          <p className="text-sm">请使用{order.provider === "ALIPAY" ? "支付宝" : "微信"}扫一扫，支付 ¥{order.amountCny}</p>
        </> : order.action === "REDIRECT" && order.paymentUrl
          ? <Button asChild><a href={order.paymentUrl} target="_blank" rel="noopener"
              referrerPolicy={order.provider === "WECHAT_PAY" ? "origin" : "no-referrer"}>打开{order.providerName}付款页</a></Button>
          : order.action === "WECHAT_JSAPI" && order.launchParams && <WechatJsapiLauncher params={order.launchParams} />}
    </div>}
    {pending && !expired && order?.checkoutExpiresAt && <p className="text-sm text-muted-foreground">
      付款入口有效至 {new Date(order.checkoutExpiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai" })}（北京时间）
    </p>}
    {pending && order && order.paymentMode === "REAL" && <PaymentPoller orderId={order.id}
      status={order.status} expired={Boolean(expired)} retryPreparation={order.canRetryPreparation} />}
  </div>;
}
