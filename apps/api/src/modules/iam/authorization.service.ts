import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';

/**
 * Answers "what may this user do in this company?". A role assignment with
 * company_id NULL applies to every company (group-level roles).
 */
@Injectable()
export class AuthorizationService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async permissionsFor(userId: string, companyId: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('user_roles as ur')
      .innerJoin('role_permissions as rp', 'rp.role_id', 'ur.role_id')
      .select('rp.permission_code')
      .distinct()
      .where('ur.user_id', '=', userId)
      .where((eb) => eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]))
      .execute();
    return new Set(rows.map((r) => r.permission_code));
  }

  /** Companies the user holds at least one role in (all active companies for group roles). */
  async companiesFor(userId: string) {
    return this.db
      .selectFrom('companies as c')
      .select(['c.id', 'c.code', 'c.legal_name'])
      .where('c.is_active', '=', true)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('user_roles as ur')
            .select(sql.lit(1).as('one'))
            .where('ur.user_id', '=', userId)
            .where((w) =>
              w.or([w('ur.company_id', '=', w.ref('c.id')), w('ur.company_id', 'is', null)]),
            ),
        ),
      )
      .orderBy('c.code')
      .execute();
  }

  /** Active users holding a role in a company (directly or group-wide). */
  async usersWithRole(roleId: string, companyId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('user_roles as ur')
      .innerJoin('users as u', 'u.id', 'ur.user_id')
      .select('u.id')
      .distinct()
      .where('ur.role_id', '=', roleId)
      .where('u.status', '=', 'active')
      .where((eb) => eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]))
      .execute();
    return rows.map((r) => r.id);
  }

  async hasRole(userId: string, roleId: string, companyId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('user_roles')
      .select('id')
      .where('user_id', '=', userId)
      .where('role_id', '=', roleId)
      .where((eb) => eb.or([eb('company_id', '=', companyId), eb('company_id', 'is', null)]))
      .executeTakeFirst();
    return !!row;
  }
}

/** Permission held through a group-wide role (company_id NULL). */
export async function hasGroupPermission(
  db: Database,
  userId: string,
  permission: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('user_roles as ur')
    .innerJoin('role_permissions as rp', 'rp.role_id', 'ur.role_id')
    .select('ur.id')
    .where('ur.user_id', '=', userId)
    .where('ur.company_id', 'is', null)
    .where('rp.permission_code', '=', permission)
    .executeTakeFirst();
  return !!row;
}
