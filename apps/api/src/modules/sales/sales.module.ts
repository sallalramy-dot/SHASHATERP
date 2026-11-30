import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module';
import { DocumentsModule } from '../documents/documents.module';
import { QuotationsService } from './quotations.service';
import { SalesController } from './sales.controller';
import { SalesOrdersService } from './sales-orders.service';

@Module({
  imports: [CrmModule, DocumentsModule],
  controllers: [SalesController],
  providers: [QuotationsService, SalesOrdersService],
  exports: [QuotationsService, SalesOrdersService],
})
export class SalesModule {}
