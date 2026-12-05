import { Module } from '@nestjs/common';
import { QualityController } from './quality.controller';
import { QualityRegisterService } from './quality-register.service';
import { QualityService } from './quality.service';

@Module({
  controllers: [QualityController],
  providers: [QualityService, QualityRegisterService],
  exports: [QualityService, QualityRegisterService],
})
export class QualityModule {}
