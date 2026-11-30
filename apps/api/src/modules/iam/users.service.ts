import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import { rethrowUnique } from '../../common/db-errors';
import type { RequestContext } from '../../common/auth-context';
import { AuditService, diff } from '../audit/audit.service';
import { SodService, type SodConflict, type SodOverride } from './sod.service';
import { hasGroupPermission } from './authorization.service';

export interface UserInput {
  email: string;
  displayName: string;
  employeeNo?: string | null;
  jobTitle?: string | null;
  managerId?: string | null;
  departmentId?: string | null;
}

const USER_COLUMNS = [
  'id',
  'email',
  'display_name',
  'employee_no',
  'job_title',
  'manager_id',
  'department_id',
  'status',
  'last_login_at',
  'created_at',
  'updated_at',
] as const;

/**
 * Users are group-wide (one person, one account, even if they work for
 * several SHASHAT companies). What they can do in each company comes from
 * their role assignments.
 */
@Injectable()
export class UsersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sod: SodService,
  ) {}

  async list(companyId: string, search?: string) {
    let q = this.db.selectFrom('users').select(USER_COLUMNS).orderBy('display_name').limit(500);
    if (search) {
      const like = `%${search.replace(/[%_\\]/g, '\\$&')}%`;
      q = q.where((eb) => eb.or([eb('display_name', 'ilike', like), eb('email', 'ilike', like)]));
    }
    const users = await q.execute();
    const roles = await this.roleAssignments(
      companyId,
      users.map((u) => u.id),
    );
    return users.map((u) => ({ ...u, roles: roles.filter((r) => r.user_id === u.id) }));
  }

  async get(companyId: string, id: string) {
    const user = await this.db
      .selectFrom('users')
      .select(USER_COLUMNS)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!user) throw new NotFoundException('User not found');
    return { ...user, roles: await this.roleAssignments(companyId, [id]) };
  }

  async create(ctx: RequestContext, input: UserInput) {
    if (input.managerId) await this.assertExists(input.managerId);
    const user = await this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('users')
          .values({
            email: input.email.trim(),
            display_name: input.displayName,
            employee_no: input.employeeNo ?? null,
            job_title: input.jobTitle ?? null,
            manager_id: input.managerId ?? null,
            department_id: input.departmentId ?? null,
          })
          .returning(USER_COLUMNS)
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'user.created',
          entityType: 'user',
          entityId: row.id,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `A user with email ${input.email} already exists`));
    return this.get(ctx.companyId!, user.id);
  }

  async update(
    ctx: RequestContext,
    id: string,
    input: Partial<UserInput> & { status?: 'active' | 'inactive' },
  ) {
    const before = await this.get(ctx.companyId!, id);
    if (input.managerId) await this.assertNoManagerCycle(id, input.managerId);
    if (input.status === 'inactive' && id === ctx.user!.id) {
      throw new BadRequestException('You cannot deactivate your own account');
    }
    const patch = {
      ...(input.email !== undefined && { email: input.email.trim() }),
      ...(input.displayName !== undefined && { display_name: input.displayName }),
      ...(input.employeeNo !== undefined && { employee_no: input.employeeNo }),
      ...(input.jobTitle !== undefined && { job_title: input.jobTitle }),
      ...(input.managerId !== undefined && { manager_id: input.managerId }),
      ...(input.departmentId !== undefined && { department_id: input.departmentId }),
      ...(input.status !== undefined && { status: input.status }),
    };
    const changes = diff(before as unknown as Record<string, unknown>, patch);
    if (!changes.changed) return before;
    await this.db
      .transaction()
      .execute(async (trx) => {
        await trx
          .updateTable('users')
          .set({ ...patch, updated_at: new Date() })
          .where('id', '=', id)
          .execute();
        await this.audit.record(trx, ctx, {
          action: input.status === 'inactive' ? 'user.deactivated' : 'user.updated',
          entityType: 'user',
          entityId: id,
          before: changes.before,
          after: changes.after,
        });
      })
      .catch((e) => rethrowUnique(e, `A user with email ${input.email} already exists`));
    return this.get(ctx.companyId!, id);
  }

  /**
   * Grant a role in the current company, or group-wide (companyId null).
   * Group-wide grants need a group-level administrator.
   */
  async assignRole(
    ctx: RequestContext,
    userId: string,
    roleId: string,
    scope: 'company' | 'group',
    sodOverride?: SodOverride | null,
  ) {
    await this.assertExists(userId);
    const role = await this.db
      .selectFrom('roles')
      .select(['id', 'code'])
      .where('id', '=', roleId)
      .executeTakeFirst();
    if (!role) throw new NotFoundException('Role not found');
    if (
      scope === 'group' &&
      !(await hasGroupPermission(this.db, ctx.user!.id, 'iam.roles.manage'))
    ) {
      throw new ForbiddenException(
        'Group-wide roles can only be granted by a group-level administrator',
      );
    }
    const companyId = scope === 'group' ? null : ctx.companyId!;
    let warnings: SodConflict[] = [];
    await this.db
      .transaction()
      .execute(async (trx) => {
        // ASSUMPTION: a group-wide grant is checked against the company the
        // administrator is working in; the SoD report covers each company.
        warnings = await this.sod.checkGrant(trx, ctx, userId, roleId, sodOverride);
        const row = await trx
          .insertInto('user_roles')
          .values({ user_id: userId, role_id: roleId, company_id: companyId })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'user.role_granted',
          entityType: 'user',
          entityId: userId,
          after: {
            assignment_id: row.id,
            role: role.code,
            company_id: companyId,
            ...(warnings.length && { sod_warnings: warnings.map((w) => w.code) }),
          },
        });
      })
      .catch((e) => rethrowUnique(e, 'The user already has this role'));
    return { ...(await this.get(ctx.companyId!, userId)), sod_warnings: warnings };
  }

  async revokeRole(ctx: RequestContext, userId: string, assignmentId: string) {
    const assignment = await this.db
      .selectFrom('user_roles')
      .innerJoin('roles', 'roles.id', 'user_roles.role_id')
      .select(['user_roles.id', 'user_roles.company_id', 'roles.code'])
      .where('user_roles.id', '=', assignmentId)
      .where('user_roles.user_id', '=', userId)
      .executeTakeFirst();
    if (!assignment) throw new NotFoundException('Role assignment not found');
    if (assignment.company_id === null) {
      if (!(await hasGroupPermission(this.db, ctx.user!.id, 'iam.roles.manage'))) {
        throw new ForbiddenException(
          'Group-wide roles can only be revoked by a group-level administrator',
        );
      }
    } else if (assignment.company_id !== ctx.companyId) {
      throw new ForbiddenException('That role belongs to another company');
    }
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('user_roles').where('id', '=', assignmentId).execute();
      await this.audit.record(trx, ctx, {
        action: 'user.role_revoked',
        entityType: 'user',
        entityId: userId,
        before: {
          assignment_id: assignmentId,
          role: assignment.code,
          company_id: assignment.company_id,
        },
      });
    });
    return this.get(ctx.companyId!, userId);
  }

  private roleAssignments(companyId: string, userIds: string[]) {
    if (!userIds.length) return Promise.resolve([]);
    return this.db
      .selectFrom('user_roles as ur')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .select([
        'ur.id as assignment_id',
        'ur.user_id',
        'r.id as role_id',
        'r.code',
        'r.name',
        'ur.company_id',
      ])
      .where('ur.user_id', 'in', userIds)
      .where((eb) => eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]))
      .orderBy('r.name')
      .execute();
  }

  private async assertExists(id: string) {
    const row = await this.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException(`User ${id} not found`);
  }

  /** Walks up the proposed manager chain; refuses if it leads back to the user. */
  private async assertNoManagerCycle(userId: string, managerId: string) {
    await this.assertExists(managerId);
    const rows = await sql<{ id: string }>`
      WITH RECURSIVE chain(id, depth) AS (
        SELECT ${managerId}::uuid, 0
        UNION ALL
        SELECT u.manager_id, c.depth + 1 FROM users u JOIN chain c ON u.id = c.id
        WHERE u.manager_id IS NOT NULL AND c.depth < 50
      )
      SELECT id FROM chain WHERE id = ${userId}::uuid LIMIT 1`.execute(this.db);
    if (rows.rows.length)
      throw new BadRequestException('That manager would create a reporting loop');
  }
}
