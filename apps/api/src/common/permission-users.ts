import type { Kysely } from 'kysely';
import type { DB } from '../database/schema';

/** Active users who hold a permission in a company (for alerts and queues). */
export async function usersWithPermission(
  executor: Kysely<DB>,
  companyId: string,
  permission: string,
) {
  const rows = await executor
    .selectFrom('user_roles as ur')
    .innerJoin('role_permissions as rp', 'rp.role_id', 'ur.role_id')
    .innerJoin('users as u', 'u.id', 'ur.user_id')
    .select('u.id')
    .distinct()
    .where('rp.permission_code', '=', permission)
    .where('u.status', '=', 'active')
    .where((eb) => eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]))
    .execute();
  return rows.map((r) => r.id);
}
