import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile as UploadedFileParam,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { ZodPipe, zbody } from '../../common/zod-validation.pipe';
import { DocumentsService, UploadedFile } from './documents.service';

const entityRef = z.object({
  entityType: z.string().regex(/^[a-z][a-z0-9_]{1,49}$/),
  entityId: z.string().min(1).max(100),
});
const uploadBody = entityRef.extend({ category: z.string().max(50).nullable().optional() });
const versionBody = z.object({ category: z.string().max(50).nullable().optional() });

// Hard ceiling for the multipart parser; the configured limit is checked in the service.
const upload = FileInterceptor('file', {
  limits: { fileSize: Number(process.env.DOCUMENT_MAX_BYTES ?? 50 * 1024 * 1024) + 1, files: 1 },
});

/**
 * ASSUMPTION: in Phase 1 access to attachments is controlled by the
 * documents.* permissions in the company. Later modules will add checks
 * that the user may see the record the file is attached to.
 */
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get()
  @RequirePermissions('documents.read')
  list(
    @CompanyId() companyId: string,
    @Query(new ZodPipe(entityRef.extend({ includeArchived: z.enum(['true', 'false']).optional() })))
    q: z.infer<typeof entityRef> & { includeArchived?: 'true' | 'false' },
  ) {
    return this.documents.list(companyId, q.entityType, q.entityId, q.includeArchived === 'true');
  }

  @Get(':id')
  @RequirePermissions('documents.read')
  get(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.documents.get(companyId, id);
  }

  @Get(':id/content')
  @RequirePermissions('documents.read')
  async content(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { doc, stream } = await this.documents.download(ctx, id);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Content-SHA256', doc.sha256);
    return new StreamableFile(stream, {
      type: doc.content_type,
      length: Number(doc.size_bytes),
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`,
    });
  }

  @Post()
  @RequirePermissions('documents.upload')
  @UseInterceptors(upload)
  create(
    @Ctx() ctx: RequestContext,
    @UploadedFileParam() file: UploadedFile | undefined,
    @Body(zbody(uploadBody)) b: z.infer<typeof uploadBody>,
  ) {
    return this.documents.upload(ctx, file, b);
  }

  /** Upload a new version of an existing document. */
  @Post('keys/:documentKey/versions')
  @RequirePermissions('documents.upload')
  @UseInterceptors(upload)
  newVersion(
    @Ctx() ctx: RequestContext,
    @Param('documentKey', ParseUUIDPipe) documentKey: string,
    @UploadedFileParam() file: UploadedFile | undefined,
    @Body(zbody(versionBody)) b: z.infer<typeof versionBody>,
  ) {
    return this.documents.upload(ctx, file, {
      entityType: '',
      entityId: '',
      category: b.category,
      documentKey,
    });
  }

  @Delete(':id')
  @RequirePermissions('documents.delete')
  archive(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.documents.archive(ctx, id);
  }
}
