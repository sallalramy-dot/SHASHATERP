import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { CatalogueService } from './catalogue.service';
import { EventsService } from './events.service';
import { PlatformController } from './platform.controller';

@Global()
@Module({
  imports: [DiscoveryModule],
  controllers: [PlatformController],
  providers: [CatalogueService, EventsService],
  exports: [EventsService],
})
export class PlatformModule {}
