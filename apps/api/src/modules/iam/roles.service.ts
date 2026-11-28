import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ALL_PERMISSIONS } from '@shashat/shared';
import { DATABASE, Database } from '../../database/database';
import { rethrowUnique } from '../../common/db-errors';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { hasGroupPermission } from './authorization.service';

export interface RoleInput {
  code: string;
  name: string;
  description?: string | null;
  permissions: string[];
}

/**
 * Roles are defined once for the whole group and granted per company.
 * Because a role change affects every company, editing roles needs
 * iam.roles.manage through a group-wide role assignment.
 */
@Injectable()
export class RolesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const roles = await this.db.selectFrom('roles').selectAll().orderBy('name').execute();
    const perms = await this.db.selectFrom('role_permissions').selectAll().execute();
    return roles.map((r) => ({
      ...r,
      permissions: perms
        .filter((p) => p.role_id === r.id)
        .map((p) => p.permission_code)
        .sort(),
    }));
  }

  async get(id: string) {
    const role = (await this.list()).find((r) => r.id === id);
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  async create(ctx: RequestContext, input: RoleInput) {
    await this.assertGroupAdmin(ctx);
    this.assertKnownPermissions(input.permissions);
    const id = await this.db
      .transaction()
      .execute(async (trx) => {
        const role = await trx
          .insertInto('roles')
          .values({ code: input.code, name: input.name, description: input.description ?? null })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (input.permissions.length) {
          await trx
            .insertInto('role_permissions')
            .values(input.permissions.map((p) => ({ role_id: role.id, permission_code: p })))
            .execute();
        }
        await this.audit.record(trx, ctx, {
          action: 'role.created',
          entityType: 'role',
          entityId: role.id,
          after: input,
          companyId: null,
        });
        return role.id;
      })
      .catch((e) => rethrowUnique(e, `Role code '${input.code}' already exists`));
    return this.get(id);
  }

  async update(ctx: RequestContext, id: string, input: Partial<Omit<RoleInput, 'code'>>) {
    await this.assertGroupAdmin(ctx);
    const before = await this.get(id);
    if (input.permissions) this.assertKnownPermissions(input.permissions);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('roles')
        .set({
          name: input.name ?? before.name,
          description: input.description !== undefined ? input.description : before.description,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (input.permissions) {
        await trx.deleteFrom('role_permissions').where('role_id', '=', id).execute();
        if (input.permissions.length) {
          await trx
            .insertInto('role_permissions')
            .values(input.permissions.map((p) => ({ role_id: id, permission_code: p })))
            .execute();
        }
      }
      await this.audit.record(trx, ctx, {
        action: 'role.updated',
        entityType: 'role',
        entityId: id,
        before: {
          name: before.name,
          description: before.description,
          permissions: before.permissions,
        },
        after: input,
        companyId: null,
      });
    });
    return this.get(id);
  }

  async remove(ctx: RequestContext, id: string) {
    await this.assertGroupAdmin(ctx);
    const role = await this.get(id);
    if (role.is_system) throw new BadRequestException('System roles cannot be deleted');
    const inUse = await this.db
      .selectFrom('approval_policy_steps as s')
      .innerJoin('approval_policies as p', 'p.id', 's.policy_id')
      .select('s.id')
      .where('s.approver_role_id', '=', id)
      .where('p.is_active', '=', true)
      .executeTakeFirst();
    if (inUse) throw new BadRequestException('Role is used by an active approval policy');
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('roles').where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'role.deleted',
        entityType: 'role',
        entityId: id,
        before: role,
        companyId: null,
      });
    });
  }

  private assertKnownPermissions(perms: string[]) {
    const unknown = perms.filter((p) => !(ALL_PERMISSIONS as string[]).includes(p));
    if (unknown.length) throw new BadRequestException(`Unknown permissions: ${unknown.join(', ')}`);
  }

  private async assertGroupAdmin(ctx: RequestContext) {
    if (!(await hasGroupPermission(this.db, ctx.user!.id, 'iam.roles.manage'))) {
      throw new ForbiddenException(
        'Changing role definitions requires a group-level administrator',
      );
    }
  }
}
