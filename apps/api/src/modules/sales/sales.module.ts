import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module';
import { DocumentsModule } from '../documents/documents.module';
import { TendersModule } from '../tenders/tenders.module';
import { QuotationsService } from './quotations.service';
import { SalesController } from './sales.controller';
import { SalesOrdersService } from './sales-orders.service';

@Module({
  imports: [CrmModule, DocumentsModule, TendersModule],
  controllers: [SalesController],
  providers: [QuotationsService, SalesOrdersService],
  exports: [QuotationsService, SalesOrdersService],
})
export class SalesModule {}
