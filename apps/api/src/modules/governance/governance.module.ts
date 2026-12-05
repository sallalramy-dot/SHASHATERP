import { Module } from '@nestjs/common';
import { HrModule } from '../hr/hr.module';
import { MaintenanceModule } from '../maintenance/maintenance.module';
import { QualityModule } from '../quality/quality.module';
import { ServiceModule } from '../service/service.module';
import { GovernanceController } from './governance.controller';
import { GovernanceService } from './governance.service';
import { JobsService } from './jobs.service';

@Module({
  imports: [HrModule, MaintenanceModule, ServiceModule, QualityModule],
  controllers: [GovernanceController],
  providers: [GovernanceService, JobsService],
  exports: [JobsService, GovernanceService],
})
export class GovernanceModule {}
