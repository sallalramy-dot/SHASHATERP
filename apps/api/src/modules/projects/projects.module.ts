import { Module } from '@nestjs/common';
import { ProcurementModule } from '../procurement/procurement.module';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { VariationsService } from './variations.service';

@Module({
  imports: [ProcurementModule],
  controllers: [ProjectsController],
  providers: [ProjectsService, VariationsService],
  exports: [ProjectsService, VariationsService],
})
export class ProjectsModule {}
