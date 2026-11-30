import { Module } from '@nestjs/common';
import { ExceptionsService } from './exceptions.service';
import { TimelineController } from './timeline.controller';
import { TimelineService } from './timeline.service';

@Module({
  controllers: [TimelineController],
  providers: [TimelineService, ExceptionsService],
})
export class TimelineModule {}
