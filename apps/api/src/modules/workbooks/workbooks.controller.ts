import {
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
import { MAX_COLS, MAX_ROWS, parseAddress } from '@shashat/shared';
import { z } from 'zod';
import { Ctx, RequestContext } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { WorkbooksService } from './workbooks.service';

const entity = z.enum(['quotation', 'opportunity', 'project', 'customer']);
const data = z
  .object({
    cells: z
      .record(z.string().max(4000))
      .refine((c) => Object.keys(c).every((k) => parseAddress(k)), 'Unknown cell address'),
    cols: z.number().int().min(1).max(MAX_COLS).optional(),
    rows: z.number().int().min(1).max(MAX_ROWS).optional(),
    widths: z.record(z.number().int().min(30).max(800)).optional(),
    bold: z.array(z.string().max(8)).max(10_000).optional(),
  })
  .refine((d) => JSON.stringify(d).length <= 1_000_000, 'The workbook is too large (1 MB)');
const createSchema = z.object({
  entity_type: entity,
  entity_id: z.string().uuid(),
  title: z.string().trim().min(1).max(120),
  data: data.optional(),
});
const updateSchema = z.object({
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  data: data.optional(),
});
const listQuery = z.object({ entityType: entity, entityId: z.string().uuid() });

/**
 * Workbooks: spreadsheets with formulas attached to a record. Access follows
 * the record (see WorkbooksService), so these routes check it per request.
 */
@Controller('workbooks')
export class WorkbooksController {
  constructor(private readonly workbooks: WorkbooksService) {}

  @Get()
  list(@Ctx() ctx: RequestContext, @Query(zbody(listQuery)) q: z.infer<typeof listQuery>) {
    return this.workbooks.list(ctx, q.entityType, q.entityId);
  }

  @Get(':id')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.workbooks.get(ctx, id);
  }

  @Get(':id/values')
  values(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.workbooks.values(ctx, id);
  }

  @Post()
  create(@Ctx() ctx: RequestContext, @Body(zbody(createSchema)) b: z.infer<typeof createSchema>) {
    return this.workbooks.create(ctx, b);
  }

  @Patch(':id')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(updateSchema)) b: z.infer<typeof updateSchema>,
  ) {
    return this.workbooks.update(ctx, id, b);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.workbooks.remove(ctx, id);
  }
}
