import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { ExceptionsService } from './exceptions.service';
import { TIMELINE_ENTITIES, TimelineEntity, TimelineService } from './timeline.service';

const entity = z.enum(Object.keys(TIMELINE_ENTITIES) as [TimelineEntity, ...TimelineEntity[]]);
const listQuery = z.object({ entityType: entity, entityId: z.string().uuid() });
const commentSchema = z.object({
  entity_type: entity,
  entity_id: z.string().uuid(),
  body: z.string().trim().min(1).max(4000),
  mentions: z.array(z.string().uuid()).max(20).optional(),
});

/**
 * Record timelines (comments with @mentions next to the audit history) and
 * the exception inbox. Access is checked per record and per register.
 */
@Controller()
export class TimelineController {
  constructor(
    private readonly timeline: TimelineService,
    private readonly exceptions: ExceptionsService,
  ) {}

  @Get('timeline')
  list(@Ctx() ctx: RequestContext, @Query(zbody(listQuery)) q: z.infer<typeof listQuery>) {
    return this.timeline.timeline(ctx, q.entityType, q.entityId);
  }

  @Post('timeline/comments')
  comment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(commentSchema)) b: z.infer<typeof commentSchema>,
  ) {
    return this.timeline.comment(ctx, b);
  }

  @Delete('timeline/comments/:id')
  @HttpCode(204)
  remove(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.timeline.removeComment(ctx, id);
  }

  @Get('exceptions')
  exceptionsList(@Ctx() ctx: RequestContext) {
    return this.exceptions.list(ctx);
  }
}
