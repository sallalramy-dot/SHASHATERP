import { Module } from '@nestjs/common';
import { EngineeringController } from './engineering.controller';
import { EngineeringService } from './engineering.service';
import { ItemMasterService } from './item-master.service';

@Module({
  controllers: [EngineeringController],
  providers: [EngineeringService, ItemMasterService],
  exports: [EngineeringService, ItemMasterService],
})
export class EngineeringModule {}
