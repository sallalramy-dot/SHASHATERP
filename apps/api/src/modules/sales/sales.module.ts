import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module';
import { DocumentsModule } from '../documents/documents.module';
import { TendersModule } from '../tenders/tenders.module';
import { QuotationsService } from './quotations.service';
import { SalesController } from './sales.controller';
import { SalesOrdersService } from './sales-orders.service';
import { LiveDealsService } from './live-deals.service';
import { CleanupService } from './cleanup.service';

@Module({
  imports: [CrmModule, DocumentsModule, TendersModule],
  controllers: [SalesController],
  providers: [QuotationsService, SalesOrdersService, LiveDealsService, CleanupService],
  exports: [QuotationsService, SalesOrdersService],
})
export class SalesModule {}
