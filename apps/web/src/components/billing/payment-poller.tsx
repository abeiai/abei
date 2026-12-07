"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { paymentPollNeedsRefresh, paymentSyncPath } from "@/lib/payment-polling";
import type { PaymentOrderStatus } from "@/lib/billing-api";

export function PaymentPoller({ orderId, status, expired, retryPreparation }: {
  orderId: string; status: PaymentOrderStatus; expired: boolean; retryPreparation: boolean;
}) {
  const router = useRouter();
  const check = useRef<() => void>(() => {});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    async function query(manual = false) {
      if (stopped || controller || document.hidden) return;
      window.clearTimeout(timer);
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 15_000);
      setBusy(true);
      let delay = 5000;
      try {
        const preparing = status === "CREATED" && !manual;
        const path = preparing ? `/api/payment/orders/${encodeURIComponent(orderId)}` : paymentSyncPath(orderId);
        const response = await fetch(path, { method: preparing ? "GET" : "POST", cache: "no-store",
          credentials: "same-origin", signal: controller.signal });
        const result = await response.json();
        if (stopped) return;
        if (!response.ok || result.code !== 0 || !result.data) throw new Error();
        const current = preparing ? result.data : result.data.order;
        if (paymentPollNeedsRefresh({ id: orderId, status, canRetryPreparation: retryPreparation, checkoutExpired: expired }, current)) {
          router.refresh();
          delay = 15_000;
        } else {
          setMessage(manual ? (preparing ? "付款信息正在准备中" : "渠道暂未确认收到付款") : "");
        }
      } catch {
        if (!stopped) setMessage("暂时无法核对付款结果，请稍后查询。");
        delay = 15_000;
      } finally {
        window.clearTimeout(timeout);
        controller = undefined;
        if (!stopped) {
          setBusy(false);
          if (!expired && !retryPreparation) timer = window.setTimeout(() => void query(), delay);
        }
      }
    }
    const onVisible = () => { if (!document.hidden) void query(); };
    check.current = () => void query(true);
    document.addEventListener("visibilitychange", onVisible);
    void query();
    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [orderId, status, expired, retryPreparation, router]);

  return <div className="flex flex-wrap items-center gap-3">
    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => check.current()}>
      {busy ? "正在查询…" : "查询付款结果"}
    </Button>
    <span role="status" className="text-sm text-muted-foreground">{message}</span>
  </div>;
}
