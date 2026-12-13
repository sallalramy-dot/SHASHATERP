import { Module } from '@nestjs/common';
import { EngineeringModule } from '../engineering/engineering.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { SubmittalsService } from './submittals.service';
import { VariationsService } from './variations.service';

@Module({
  imports: [ProcurementModule, EngineeringModule],
  controllers: [ProjectsController],
  providers: [ProjectsService, VariationsService, SubmittalsService],
  exports: [ProjectsService, VariationsService, SubmittalsService],
})
export class ProjectsModule {}
