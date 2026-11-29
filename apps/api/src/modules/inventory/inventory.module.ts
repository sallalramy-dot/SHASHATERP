import { Module } from '@nestjs/common';
import { ProcurementModule } from '../procurement/procurement.module';
import { AdjustmentsService } from './adjustments.service';
import { InventoryController } from './inventory.controller';
import { ReceiptsService } from './receipts.service';
import { StockService } from './stock.service';

@Module({
  imports: [ProcurementModule],
  controllers: [InventoryController],
  providers: [StockService, ReceiptsService, AdjustmentsService],
})
export class InventoryModule {}
