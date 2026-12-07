import { IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from "class-validator";

export class CreatePaymentOrderDto {
  @IsIn(["ALIPAY", "WECHAT_PAY"])
  provider!: "ALIPAY" | "WECHAT_PAY";

  @IsString()
  packageCode!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  previousOrderId?: string;

  @IsOptional()
  @Matches(/^\d{1,8}(?:\.\d{1,2})?$/)
  expectedAmountCny?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expectedCredits?: number;

  @IsOptional()
  @IsIn(["DESKTOP_WEB", "MOBILE_WEB", "WECHAT_BROWSER"])
  scene?: "DESKTOP_WEB" | "MOBILE_WEB" | "WECHAT_BROWSER";
}
