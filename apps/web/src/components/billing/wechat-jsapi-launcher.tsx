"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

export interface JsapiParams {
  appId: string;
  timeStamp: string;
  nonceStr: string;
  package: string;
  signType: string;
  paySign: string;
}

declare global {
  interface Window {
    WeixinJSBridge?: {
      invoke(
        method: "getBrandWCPayRequest",
        params: JsapiParams,
        callback: (result: { err_msg?: string }) => void
      ): void;
    };
  }
}

export function WechatJsapiLauncher({ params }: { params: JsapiParams }) {
  const opened = useRef<string | null>(null);
  const invoking = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const [message, setMessage] = useState("正在准备拉起微信支付...");

  const launch = useCallback(() => {
    if (!window.WeixinJSBridge) {
      setMessage("请在微信内打开付款页。");
      return;
    }
    if (invoking.current) return;
    invoking.current = true;
    opened.current = params.package;
    setWaiting(true);

    window.WeixinJSBridge.invoke("getBrandWCPayRequest", params, (result) => {
      if (result.err_msg === "get_brand_wcpay_request:ok") {
        setMessage("支付已提交，正在核对付款结果。");
        return;
      }
      invoking.current = false;
      setWaiting(false);
      setMessage("支付未完成，可重新发起。");
    });
  }, [params]);

  useEffect(() => {
    if (opened.current === params.package) return;
    if (window.WeixinJSBridge) { launch(); return; }
    document.addEventListener("WeixinJSBridgeReady", launch, { once: true });
    return () => document.removeEventListener("WeixinJSBridgeReady", launch);
  }, [launch, params.package]);

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4 text-sm">
      <p className="text-muted-foreground">{message}</p>
      <Button className="w-fit" disabled={waiting} onClick={launch} type="button">
        重新拉起微信支付
      </Button>
    </div>
  );
}
