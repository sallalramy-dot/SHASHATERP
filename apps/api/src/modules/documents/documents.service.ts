import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { FILE_STORAGE, FileStorage } from './storage';

export interface UploadedFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.js',
  '.jar',
  '.scr',
  '.sh',
  '.hta',
]);

/** Keep names printable and short; the storage key never uses the name. */
export function cleanFileName(name: string): string {
  // Control characters and path separators become underscores.
  const cleaned = [...name]
    .map((ch) =>
      ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 || ch === '/' || ch === '\\' ? '_' : ch,
    )
    .join('')
    .trim()
    .slice(0, 200);
  return cleaned || 'file';
}

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  list(companyId: string, entityType: string, entityId: string, includeArchived = false) {
    let q = this.db
      .selectFrom('documents as d')
      .innerJoin('users as u', 'u.id', 'd.uploaded_by')
      .selectAll('d')
      .select('u.display_name as uploaded_by_name')
      .where('d.company_id', '=', companyId)
      .where('d.entity_type', '=', entityType)
      .where('d.entity_id', '=', entityId)
      .orderBy('d.document_key')
      .orderBy('d.version', 'desc');
    if (!includeArchived) q = q.where('d.archived_at', 'is', null);
    return q.execute();
  }

  async get(companyId: string, id: string) {
    const doc = await this.db
      .selectFrom('documents')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!doc) throw new NotFoundException('Document not found');
    return doc;
  }

  /** Upload a new document, or a new version of an existing one when documentKey is given. */
  async upload(
    ctx: RequestContext,
    file: UploadedFile | undefined,
    target: {
      entityType: string;
      entityId: string;
      category?: string | null;
      documentKey?: string;
    },
  ) {
    if (!file) throw new BadRequestException('No file uploaded (use multipart field "file")');
    if (file.size > this.config.DOCUMENT_MAX_BYTES)
      throw new PayloadTooLargeException('File is too large');
    const fileName = cleanFileName(file.originalname);
    if (BLOCKED_EXTENSIONS.has(extname(fileName).toLowerCase())) {
      throw new BadRequestException('This file type is not allowed');
    }
    const companyId = ctx.companyId!;
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const storageKey = `${companyId}/${target.entityType}/${randomUUID()}`;

    await this.storage.put(storageKey, file.buffer, file.mimetype || 'application/octet-stream');
    try {
      return await this.db.transaction().execute(async (trx) => {
        let version = 1;
        let documentKey = target.documentKey;
        if (documentKey) {
          const latest = await trx
            .selectFrom('documents')
            .select(['version', 'entity_type', 'entity_id', 'category'])
            .where('document_key', '=', documentKey)
            .where('company_id', '=', companyId)
            .orderBy('version', 'desc')
            .limit(1)
            .forUpdate()
            .executeTakeFirst();
          if (!latest) throw new NotFoundException('Document not found');
          version = latest.version + 1;
          target = {
            ...target,
            entityType: latest.entity_type,
            entityId: latest.entity_id,
            category: target.category ?? latest.category,
          };
        }
        const row = await trx
          .insertInto('documents')
          .values({
            company_id: companyId,
            entity_type: target.entityType,
            entity_id: target.entityId,
            ...(documentKey && { document_key: documentKey }),
            version,
            category: target.category ?? null,
            file_name: fileName,
            content_type: file.mimetype || 'application/octet-stream',
            size_bytes: file.size,
            sha256,
            storage_key: storageKey,
            uploaded_by: ctx.user!.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        documentKey = row.document_key;
        await this.audit.record(trx, ctx, {
          action: version === 1 ? 'document.uploaded' : 'document.version_uploaded',
          entityType: target.entityType,
          entityId: target.entityId,
          after: {
            document_id: row.id,
            document_key: documentKey,
            version,
            file_name: fileName,
            sha256,
            size: file.size,
          },
        });
        return row;
      });
    } catch (err) {
      await this.storage.delete(storageKey).catch(() => undefined); // don't leave orphan blobs
      throw err;
    }
  }

  async download(ctx: RequestContext, id: string) {
    const doc = await this.get(ctx.companyId!, id);
    const stream = await this.storage.get(doc.storage_key);
    await this.audit.record(this.db, ctx, {
      action: 'document.downloaded',
      entityType: doc.entity_type,
      entityId: doc.entity_id,
      metadata: { document_id: doc.id, version: doc.version },
    });
    return { doc, stream };
  }

  /** A stored file's bytes, for the system (a copy sent to OneDrive); no download is logged. */
  async content(companyId: string, id: string) {
    const doc = await this.get(companyId, id);
    const stream = await this.storage.get(doc.storage_key);
    const chunks: Buffer[] = [];
    for await (const c of stream)
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    return { doc, buffer: Buffer.concat(chunks) };
  }

  /** Soft delete: the file is kept for the retention period, hidden from lists. */
  async archive(ctx: RequestContext, id: string) {
    const doc = await this.get(ctx.companyId!, id);
    if (doc.archived_at) return doc;
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('documents')
        .set({ archived_at: new Date(), archived_by: ctx.user!.id })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'document.archived',
        entityType: doc.entity_type,
        entityId: doc.entity_id,
        metadata: { document_id: id, version: doc.version },
      });
      return row;
    });
  }
}
