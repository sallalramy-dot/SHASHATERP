import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CompanyId, RequirePermissions } from '../../common/auth-context';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { AuditService } from './audit.service';

const querySchema = z.object({
  entityType: z.string().optional(),
  entityId: z.string().optional(),
  actorId: z.string().uuid().optional(),
  action: z.string().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  beforeId: z.string().regex(/^\d+$/).optional(),
});

@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermissions('audit.read')
  list(
    @CompanyId() companyId: string,
    @Query(new ZodPipe(querySchema)) q: z.infer<typeof querySchema>,
  ) {
    return this.audit.query({ ...q, companyId });
  }
}
