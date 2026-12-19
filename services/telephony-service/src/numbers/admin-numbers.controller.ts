import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { timingSafeEqual } from "crypto";
import { AdminNumbersService } from "./admin-numbers.service";

/**
 * Operator routes for numbers (Dec 19 2026), behind X-Admin-Token like the
 * admin routes of user-service, payment-service and content-service. Kong
 * forwards /api/v1/telephony/* here with no JWT check of its own, so this
 * header is the only gate: 503 while ADMIN_API_SECRET is unset, 401 when the
 * header does not match it.
 */
@Controller("telephony/admin/numbers")
export class AdminNumbersController {
  constructor(private readonly admin: AdminNumbersService) {}

  @Get()
  async overview(@Headers("x-admin-token") token: string) {
    requireAdmin(token);
    return { success: true, data: await this.admin.overview() };
  }

  @Post("assign")
  async assign(
    @Headers("x-admin-token") token: string,
    @Body() body: { userId?: string | number; phoneNumberSid?: string; creatorName?: string },
  ) {
    requireAdmin(token);
    const data = await this.admin.assign(
      String(body?.userId ?? ""),
      String(body?.phoneNumberSid ?? ""),
      body?.creatorName ?? null,
    );
    return { success: true, data };
  }

  /** Balance, price and numbers to buy; nothing is bought here. */
  @Get("shop")
  async shop(@Headers("x-admin-token") token: string, @Query("areaCode") areaCode?: string) {
    requireAdmin(token);
    return { success: true, data: await this.admin.shop(areaCode) };
  }

  /** Buys one exact number on Twilio (real money) and gives it to the creator. */
  @Post("buy")
  async buy(
    @Headers("x-admin-token") token: string,
    @Body() body: { userId?: string | number; phoneNumber?: string; creatorName?: string },
  ) {
    requireAdmin(token);
    const data = await this.admin.buyAndAssign(
      String(body?.userId ?? ""),
      String(body?.phoneNumber ?? ""),
      body?.creatorName ?? null,
    );
    return { success: true, data };
  }

  /** Deletes a free number from Twilio so it stops being billed. Irreversible. */
  @Post("release")
  async release(
    @Headers("x-admin-token") token: string,
    @Body() body: { phoneNumberSid?: string },
  ) {
    requireAdmin(token);
    return { success: true, data: await this.admin.releaseFromTwilio(String(body?.phoneNumberSid ?? "")) };
  }

  @Post("unassign")
  async unassign(
    @Headers("x-admin-token") token: string,
    @Body() body: { userId?: string | number },
  ) {
    requireAdmin(token);
    return { success: true, data: await this.admin.unassign(String(body?.userId ?? "")) };
  }
}

/** Constant time comparison of the admin header with ADMIN_API_SECRET. */
export function requireAdmin(token: string | undefined, secret = process.env.ADMIN_API_SECRET): void {
  if (!secret) {
    throw new ServiceUnavailableException("Admin API is not configured");
  }
  const given = Buffer.from(String(token ?? ""), "utf8");
  const expected = Buffer.from(secret, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new UnauthorizedException("Invalid admin token");
  }
}
