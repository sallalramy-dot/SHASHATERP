import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { QualityModule } from '../quality/quality.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { AdjustmentsService } from './adjustments.service';
import { InventoryController } from './inventory.controller';
import { ReceiptsService } from './receipts.service';
import { StockService } from './stock.service';

@Module({
  imports: [ProcurementModule, DocumentsModule, QualityModule],
  controllers: [InventoryController],
  providers: [StockService, ReceiptsService, AdjustmentsService],
  exports: [StockService],
})
export class InventoryModule {}
