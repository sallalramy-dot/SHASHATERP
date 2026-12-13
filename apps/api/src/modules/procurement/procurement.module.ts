import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { QualityModule } from '../quality/quality.module';
import { EngineeringModule } from '../engineering/engineering.module';
import { ProcurementController } from './procurement.controller';
import { ProcurementSettingsService } from './procurement-settings.service';
import { PurchaseOrdersService } from './purchase-orders.service';
import { RequisitionsService } from './requisitions.service';
import { RfqsService } from './rfqs.service';
import { SuppliersService } from './suppliers.service';

@Module({
  imports: [DocumentsModule, EngineeringModule, QualityModule],
  controllers: [ProcurementController],
  providers: [
    SuppliersService,
    RequisitionsService,
    RfqsService,
    PurchaseOrdersService,
    ProcurementSettingsService,
  ],
  exports: [PurchaseOrdersService, SuppliersService, ProcurementSettingsService],
})
export class ProcurementModule {}
