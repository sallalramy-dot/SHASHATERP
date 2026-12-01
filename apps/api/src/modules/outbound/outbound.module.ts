import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { FinanceModule } from '../finance/finance.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { SalesModule } from '../sales/sales.module';
import { OutboundController } from './outbound.controller';
import { OutboundService } from './outbound.service';

@Module({
  imports: [DocumentsModule, SalesModule, InventoryModule, FinanceModule, ProcurementModule],
  controllers: [OutboundController],
  providers: [OutboundService],
})
export class OutboundModule {}
