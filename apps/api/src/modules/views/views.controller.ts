import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { ViewsService } from './views.service';

const listKey = z.string().regex(/^[a-z0-9-]{1,60}$/);
const state = z
  .record(z.unknown())
  .refine((s) => JSON.stringify(s).length <= 8000, 'View is too large');
const createSchema = z.object({
  list_key: listKey,
  name: z.string().trim().min(1).max(60),
  state,
  shared: z.boolean().optional(),
});
const updateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  state: state.optional(),
  shared: z.boolean().optional(),
});

/** Saved list views (filters, columns, sort, grouping) per person. */
@Controller('views')
export class ViewsController {
  constructor(private readonly views: ViewsService) {}

  @Get()
  list(@Ctx() ctx: RequestContext, @Query('list') list?: string) {
    if (!list || !listKey.safeParse(list).success)
      throw new BadRequestException('list is required');
    return this.views.list(ctx, list);
  }

  @Post()
  create(
    @Ctx() ctx: RequestContext,
    @Body(zbody(createSchema)) body: z.infer<typeof createSchema>,
  ) {
    return this.views.create(ctx, body);
  }

  @Patch(':id')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(updateSchema)) body: z.infer<typeof updateSchema>,
  ) {
    return this.views.update(ctx, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.views.remove(ctx, id);
  }
}
