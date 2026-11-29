import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { Ctx, RequestContext } from '../../common/auth-context';
import { HomeService } from './home.service';

/**
 * Home dashboard and global search. Both need only a signed-in user in a
 * company: each figure and each search area checks its own permission.
 */
@Controller('home')
export class HomeController {
  constructor(private readonly home: HomeService) {}

  @Get('summary')
  summary(@Ctx() ctx: RequestContext) {
    return this.home.summary(ctx);
  }

  @Get('search')
  search(@Ctx() ctx: RequestContext, @Query('q') q?: string) {
    const term = (q ?? '').trim();
    if (term.length < 2) throw new BadRequestException('Type at least 2 characters');
    return this.home.search(ctx, term.slice(0, 100));
  }
}
