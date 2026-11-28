import { Global, Module } from '@nestjs/common';
import { OrganizationController } from './organization.controller';
import { OrganizationService } from './organization.service';
import { SequencesService } from './sequences.service';

@Global()
@Module({
  controllers: [OrganizationController],
  providers: [OrganizationService, SequencesService],
  exports: [OrganizationService, SequencesService],
})
export class OrganizationModule {}
