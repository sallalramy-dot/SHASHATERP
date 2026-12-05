import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module';
import { HrModule } from '../hr/hr.module';
import { MaintenanceModule } from '../maintenance/maintenance.module';
import { ProjectsModule } from '../projects/projects.module';
import { ServiceController } from './service.controller';
import { ServiceService } from './service.service';

@Module({
  imports: [FinanceModule, HrModule, MaintenanceModule, ProjectsModule],
  controllers: [ServiceController],
  providers: [ServiceService],
  exports: [ServiceService],
})
export class ServiceModule {}
