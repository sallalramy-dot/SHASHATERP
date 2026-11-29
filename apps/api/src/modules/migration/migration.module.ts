import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { MigrationController } from './migration.controller';
import { MigrationService } from './migration.service';

/** Staging, review and loading of records extracted from pre-ERP files. */
@Module({
  imports: [CrmModule, ProcurementModule],
  controllers: [MigrationController],
  providers: [MigrationService],
})
export class MigrationModule {}
