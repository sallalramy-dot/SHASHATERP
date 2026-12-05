import { Module } from '@nestjs/common';
import { TendersController } from './tenders.controller';
import { TendersService } from './tenders.service';
import { GoLiveService } from './go-live.service';

@Module({
  controllers: [TendersController],
  providers: [TendersService, GoLiveService],
  exports: [TendersService, GoLiveService],
})
export class TendersModule {}
