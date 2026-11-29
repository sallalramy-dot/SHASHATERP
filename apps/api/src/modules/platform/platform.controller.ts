import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { CatalogueService } from './catalogue.service';
import { EVENT_CATALOGUE, EventsService } from './events.service';

/**
 * Integration surface: what the API can do, and what has happened.
 * This is the door MES, integrations and any future assistant use.
 */
@Controller('platform')
export class PlatformController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly events: EventsService,
  ) {}

  @Get('catalogue')
  @RequirePermissions('platform.integrations.read')
  list() {
    return this.catalogue.list();
  }

  @Get('openapi.json')
  @RequirePermissions('platform.integrations.read')
  openApi() {
    return this.catalogue.openApi();
  }

  @Get('event-types')
  @RequirePermissions('platform.integrations.read')
  eventTypes() {
    return Object.entries(EVENT_CATALOGUE).map(([type, description]) => ({ type, description }));
  }

  @Get('events')
  @RequirePermissions('platform.integrations.read')
  feed(
    @Ctx() ctx: RequestContext,
    @Query('after') after?: string,
    @Query('types') types?: string,
    @Query('limit') limit?: string,
  ) {
    if (after !== undefined && !/^\d{1,18}$/.test(after))
      throw new BadRequestException('after must be an event sequence number');
    const n = limit === undefined ? 100 : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 500)
      throw new BadRequestException('limit must be 1 to 500');
    return this.events.feed(ctx.companyId!, {
      after,
      types: types
        ? types
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 50)
        : undefined,
      limit: n,
    });
  }
}
