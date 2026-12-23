import { Module } from "@nestjs/common";
import { NumbersModule } from "../numbers/numbers.module";
import { BalanceWatchService } from "./balance-watch.service";

/** Hourly Twilio balance and account status watch (see balance-watch.ts). */
@Module({
  imports: [NumbersModule],
  providers: [BalanceWatchService],
})
export class BillingModule {}
