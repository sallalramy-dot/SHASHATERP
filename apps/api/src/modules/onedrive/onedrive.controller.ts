import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  CompanyId,
  CompanyOptional,
  Ctx,
  Public,
  RequestContext,
  RequirePermissions,
} from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { OneDriveService } from './onedrive.service';

@Controller('onedrive')
export class OneDriveController {
  constructor(private readonly onedrive: OneDriveService) {}

  @Get('status')
  @RequirePermissions('migration.read')
  status(@Ctx() ctx: RequestContext) {
    return this.onedrive.status(ctx);
  }

  @Post('connect')
  @RequirePermissions('migration.load')
  connect(
    @Ctx() ctx: RequestContext,
    @Body(zbody(z.object({ folderUrl: z.string().trim().url().max(2000) })))
    b: { folderUrl: string },
  ) {
    return this.onedrive.connect(ctx, b.folderUrl);
  }

  @Post('sync')
  @HttpCode(200)
  @RequirePermissions('migration.read')
  sync(@Ctx() ctx: RequestContext) {
    return this.onedrive.syncNow(ctx);
  }

  /** Where a costing workbook's lines sit, to write an edit made in the ERP back into Excel. */
  @Get('costing-layout')
  costingLayout(
    @Ctx() ctx: RequestContext,
    @Query(zbody(z.object({ path: z.string().min(1).max(1000) }))) q: { path: string },
  ) {
    const perms = ctx.permissions ?? new Set<string>();
    if (!perms.has('migration.read') && !perms.has('sales.quotations.read'))
      throw new ForbiddenException('You may not open project files');
    return this.onedrive.costingLayout(ctx.companyId!, q.path);
  }

  /** One file of the folder, to open it in the ERP's spreadsheet (same readers as project files). */
  @Get('item')
  item(
    @Ctx() ctx: RequestContext,
    @Query(zbody(z.object({ path: z.string().min(1).max(1000) }))) q: { path: string },
  ) {
    const perms = ctx.permissions ?? new Set<string>();
    if (!perms.has('migration.read') && !perms.has('sales.quotations.read'))
      throw new ForbiddenException('You may not open project files');
    return this.onedrive.item(ctx.companyId!, q.path);
  }

  /** What changed in OneDrive since `since`: open pages poll this to refresh themselves. */
  @Get('changes')
  changes(@CompanyId() companyId: string, @Query('since') since?: string) {
    const n = since === undefined || since === '' ? undefined : Number(since);
    return this.onedrive.changes(companyId, Number.isFinite(n) ? n : undefined);
  }

  /**
   * Microsoft Graph change notifications. Graph first checks the address by
   * sending a validation token, which must come back as plain text; real
   * notifications carry the source's secret client state.
   */
  @Post('notifications')
  @Public()
  @CompanyOptional()
  @HttpCode(202)
  notifications(
    @Query('validationToken') token: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (token) {
      res.status(200).type('text/plain');
      return token.slice(0, 2000);
    }
    void this.onedrive.notified((body ?? {}) as Parameters<OneDriveService['notified']>[0]);
    return '';
  }
}
