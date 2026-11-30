import { Module } from '@nestjs/common';
import { SalesSettingsModule } from '../sales-settings/sales-settings.service';
import { PresalesController } from './presales.controller';
import { ProposalsService } from './proposals.service';
import { RequirementsService } from './requirements.service';

@Module({
  imports: [SalesSettingsModule],
  controllers: [PresalesController],
  providers: [RequirementsService, ProposalsService],
})
export class PresalesModule {}
