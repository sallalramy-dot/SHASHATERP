import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { GovernanceService } from './governance.service';
import { JOBS, JobName, JobsService } from './jobs.service';
import { reportPeriod } from '../../common/query-dates';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const ruleBody = z.object({
  name: z.string().trim().min(1).max(200),
  risk: z.string().trim().min(1).max(1000),
  permissionsA: z.array(z.string().max(100)).min(1).max(30),
  permissionsB: z.array(z.string().max(100)).min(1).max(30),
  severity: z.enum(['block', 'warn']),
  isActive: z.boolean().optional(),
});
const reviewBody = z.object({ title: z.string().trim().min(3).max(200), dueDate: date });
const decideBody = z.object({
  decisions: z
    .array(
      z.object({
        itemId: z.string().uuid(),
        decision: z.enum(['keep', 'revoke']),
        comment: z.string().trim().max(1000).nullable().optional(),
      }),
    )
    .min(1)
    .max(1000),
});

@Controller('governance')
export class GovernanceController {
  constructor(
    private readonly governance: GovernanceService,
    private readonly jobs: JobsService,
  ) {}

  @Get('sod/rules')
  @RequirePermissions('governance.read')
  rules() {
    return this.governance.rules();
  }

  @Put('sod/rules/:code')
  @RequirePermissions('governance.manage')
  saveRule(
    @Ctx() ctx: RequestContext,
    @Param('code') code: string,
    @Body(zbody(ruleBody)) body: z.infer<typeof ruleBody>,
  ) {
    return this.governance.saveRule(
      ctx,
      code
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '')
        .slice(0, 30),
      body,
    );
  }

  @Get('sod/report')
  @RequirePermissions('governance.read')
  sodReport(@Ctx() ctx: RequestContext) {
    return this.governance.sodReport(ctx);
  }

  @Get('sod/roles')
  @RequirePermissions('governance.read')
  roleConflicts() {
    return this.governance.roleConflicts();
  }

  @Get('sod/exceptions')
  @RequirePermissions('governance.read')
  exceptions(@Ctx() ctx: RequestContext, @Query('all') all?: string) {
    return this.governance.exceptions(ctx, all === 'true');
  }

  @Post('sod/exceptions/:id/revoke')
  @RequirePermissions('governance.manage')
  revoke(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.governance.revokeException(ctx, id);
  }

  @Get('access-reviews')
  @RequirePermissions('governance.read')
  reviews(@Ctx() ctx: RequestContext) {
    return this.governance.reviews(ctx);
  }

  /** Reviewers (managers) need only their login: the service checks each item is theirs. */
  @Get('access-reviews/:id')
  @RequirePermissions('hr.self')
  review(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.governance.review(ctx, id);
  }

  @Post('access-reviews')
  @RequirePermissions('governance.manage')
  start(@Ctx() ctx: RequestContext, @Body(zbody(reviewBody)) body: z.infer<typeof reviewBody>) {
    return this.governance.startReview(ctx, body);
  }

  @Post('access-reviews/:id/decisions')
  @RequirePermissions('hr.self')
  decide(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(decideBody)) body: z.infer<typeof decideBody>,
  ) {
    return this.governance.decide(ctx, id, body.decisions);
  }

  @Post('access-reviews/:id/complete')
  @RequirePermissions('governance.manage', 'iam.roles.manage')
  complete(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.governance.completeReview(ctx, id);
  }

  @Get('control-report')
  @RequirePermissions('governance.read')
  controlReport(@Ctx() ctx: RequestContext, @Query('from') from: string, @Query('to') to: string) {
    reportPeriod(from, to);
    return this.governance.controlReport(ctx, from, to);
  }

  @Get('jobs')
  @RequirePermissions('governance.read')
  jobList(@Ctx() ctx: RequestContext, @Query('job') job?: string) {
    return this.jobs.runs(ctx, job).then((runs) => ({ jobs: JOBS, runs }));
  }

  @Post('jobs/:job/run')
  @RequirePermissions('governance.manage')
  runJob(@Ctx() ctx: RequestContext, @Param('job') job: string) {
    if (!(job in JOBS)) throw new NotFoundException('Unknown job');
    return this.jobs.run(job as JobName, ctx);
  }
}
