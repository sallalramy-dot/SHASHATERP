import { ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

export interface SodConflict {
  rule_id: string;
  code: string;
  name: string;
  risk: string;
  severity: 'block' | 'warn';
  matched_a: string[];
  matched_b: string[];
  exception: { id: string; expires_on: string; compensating_control: string } | null;
}

export interface SodOverride {
  reason: string;
  compensatingControl: string;
  expiresOn: string;
}

/** Pure check: which rules a permission set breaks. */
export function sodConflicts(
  permissions: Set<string>,
  rules: {
    id: string;
    code: string;
    name: string;
    risk: string;
    severity: 'block' | 'warn';
    permissions_a: string[];
    permissions_b: string[];
  }[],
) {
  const out: Omit<SodConflict, 'exception'>[] = [];
  for (const r of rules) {
    const a = r.permissions_a.filter((p) => permissions.has(p));
    const b = r.permissions_b.filter((p) => permissions.has(p));
    if (a.length && b.length)
      out.push({
        rule_id: r.id,
        code: r.code,
        name: r.name,
        risk: r.risk,
        severity: r.severity,
        matched_a: a,
        matched_b: b,
      });
  }
  return out;
}

/**
 * Segregation of duties. Rules name two sets of permissions that one person
 * should not hold together in a company (creating suppliers and paying
 * them; preparing payroll and releasing bank payments). They are checked
 * when a role is granted: a blocking conflict is refused unless someone
 * with `governance.sod.override` records an exception with a reason, a
 * compensating control and an end date. Warnings are allowed and listed in
 * the segregation-of-duties report.
 */
@Injectable()
export class SodService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async rules(executor: Kysely<DB> = this.db) {
    return executor
      .selectFrom('sod_rules')
      .selectAll()
      .where('is_active', '=', true)
      .orderBy('code')
      .execute();
  }

  async permissionsOf(
    executor: Kysely<DB>,
    userId: string,
    companyId: string,
    extraRoleId?: string,
  ) {
    const rows = await executor
      .selectFrom('user_roles as ur')
      .innerJoin('role_permissions as rp', 'rp.role_id', 'ur.role_id')
      .select('rp.permission_code')
      .where('ur.user_id', '=', userId)
      .where((eb) => eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]))
      .execute();
    const set = new Set(rows.map((r) => r.permission_code));
    if (extraRoleId) {
      const extra = await executor
        .selectFrom('role_permissions')
        .select('permission_code')
        .where('role_id', '=', extraRoleId)
        .execute();
      for (const p of extra) set.add(p.permission_code);
    }
    return set;
  }

  async conflictsFor(
    executor: Kysely<DB>,
    userId: string,
    companyId: string,
    extraRoleId?: string,
  ): Promise<SodConflict[]> {
    const found = sodConflicts(
      await this.permissionsOf(executor, userId, companyId, extraRoleId),
      await this.rules(executor),
    );
    if (!found.length) return [];
    const today = new Date().toISOString().slice(0, 10);
    const exceptions = await executor
      .selectFrom('sod_exceptions')
      .select(['id', 'rule_id', 'expires_on', 'compensating_control'])
      .where('company_id', '=', companyId)
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .where('expires_on', '>=', today)
      .execute();
    return found.map((c) => {
      const e = exceptions.find((x) => x.rule_id === c.rule_id);
      return {
        ...c,
        exception: e
          ? { id: e.id, expires_on: e.expires_on, compensating_control: e.compensating_control }
          : null,
      };
    });
  }

  /**
   * Called before a role is granted, inside the granting transaction.
   * Returns warnings; throws for unexcepted blocking conflicts unless an
   * override is given by someone allowed to.
   */
  async checkGrant(
    trx: Kysely<DB>,
    ctx: RequestContext,
    userId: string,
    roleId: string,
    override?: SodOverride | null,
  ) {
    const companyId = ctx.companyId!;
    const conflicts = await this.conflictsFor(trx, userId, companyId, roleId);
    const blocking = conflicts.filter((c) => c.severity === 'block' && !c.exception);
    if (blocking.length) {
      if (!override)
        throw new ConflictException({
          message: `Segregation of duties: ${blocking.map((c) => `${c.code} ${c.name}`).join('; ')}. Grant it with an exception (reason, compensating control and end date) or choose another person.`,
          conflicts: blocking,
        });
      if (!ctx.permissions?.has('governance.sod.override'))
        throw new ForbiddenException(
          'Only a user with governance.sod.override can record an exception',
        );
      if (ctx.user!.id === userId)
        throw new ForbiddenException(
          'You cannot approve a segregation-of-duties exception for yourself',
        );
      for (const c of blocking) {
        const row = await trx
          .insertInto('sod_exceptions')
          .values({
            company_id: companyId,
            user_id: userId,
            rule_id: c.rule_id,
            reason: override.reason,
            compensating_control: override.compensatingControl,
            expires_on: override.expiresOn,
            approved_by: ctx.user!.id,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'sod.exception_granted',
          entityType: 'user',
          entityId: userId,
          after: {
            exception_id: row.id,
            rule: c.code,
            reason: override.reason,
            compensating_control: override.compensatingControl,
            expires_on: override.expiresOn,
          },
        });
      }
    }
    return conflicts.filter((c) => c.severity === 'warn' && !c.exception);
  }
}
