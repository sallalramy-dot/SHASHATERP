import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { QuoteSheetsService } from './quote-sheets.service';

const editBody = z.object({ editId: z.string().uuid() });
const dismissBody = editBody.extend({ note: z.string().trim().min(1).max(1000) });

/** The ERP's costing copy of a quote in OneDrive, and sheets saved in Excel (QUO-1). */
@Controller('quotations/:id/sheet')
export class QuoteSheetsController {
  constructor(private readonly sheets: QuoteSheetsService) {}

  @Get()
  @RequirePermissions('sales.quotations.read')
  state(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.sheets.state(ctx, id);
  }

  /** Write the costing copy now (and retry a write that failed). */
  @Post('write')
  @RequirePermissions('sales.quotations.manage')
  write(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.sheets.writeNow(ctx, id);
  }

  /** What importing the sheet saved in Excel would change. */
  @Get('edit')
  @RequirePermissions('sales.quotations.costing')
  edit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.sheets.editDiff(ctx, id);
  }

  @Post('edit/import')
  @RequirePermissions('sales.quotations.manage', 'sales.quotations.costing')
  import(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(editBody)) b: z.infer<typeof editBody>,
  ) {
    return this.sheets.importEdit(ctx, id, b.editId);
  }

  @Post('edit/dismiss')
  @RequirePermissions('sales.quotations.manage', 'sales.quotations.costing')
  dismiss(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(dismissBody)) b: z.infer<typeof dismissBody>,
  ) {
    return this.sheets.dismissEdit(ctx, id, b.editId, b.note);
  }
}
