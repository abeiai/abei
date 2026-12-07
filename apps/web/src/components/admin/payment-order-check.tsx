"use client";

import { useActionState } from "react";
import { RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { syncPaymentOrderAction } from "@/lib/payment-admin-api";

export function PaymentOrderCheck({ id }: { id: string }) {
  const [message, action, pending] = useActionState(syncPaymentOrderAction, "");
  return <form action={action} className="flex flex-col items-start gap-1">
    <input name="id" type="hidden" value={id} />
    <Button disabled={pending} type="submit" size="sm" variant="outline">
      <RefreshCcw data-icon="inline-start" />{pending ? "正在核对…" : "核对支付状态"}
    </Button>
    <span role="status" className="max-w-52 text-xs text-muted-foreground">{message}</span>
  </form>;
}
