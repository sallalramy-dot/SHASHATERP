import { Module } from '@nestjs/common';
import { GovernanceModule } from '../governance/governance.module';
import { HomeController } from './home.controller';
import { HomeService } from './home.service';

@Module({
  imports: [GovernanceModule],
  controllers: [HomeController],
  providers: [HomeService],
})
export class HomeModule {}
