import { Global, Module } from '@nestjs/common';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';
import { DelegationsService } from './delegations.service';
import { PoliciesService } from './policies.service';

@Global()
@Module({
  controllers: [ApprovalsController],
  providers: [ApprovalsService, PoliciesService, DelegationsService],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}
