import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Insertable, Updateable } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { CompaniesTable, DepartmentsTable, SitesTable } from '../../database/schema';
import { rethrowUnique } from '../../common/db-errors';
import type { RequestContext } from '../../common/auth-context';
import { AuditService, diff } from '../audit/audit.service';
import { hasGroupPermission } from '../iam/authorization.service';

type CompanyPatch = Omit<Updateable<CompaniesTable>, 'id' | 'code' | 'created_at' | 'updated_at'>;
type CompanyNew = Omit<Insertable<CompaniesTable>, 'id' | 'created_at' | 'updated_at'>;
type SiteNew = Omit<Insertable<SitesTable>, 'id' | 'company_id' | 'created_at' | 'updated_at'>;
type DepartmentNew = Omit<
  Insertable<DepartmentsTable>,
  'id' | 'company_id' | 'created_at' | 'updated_at'
>;

@Injectable()
export class OrganizationService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async getCompany(id: string) {
    const company = await this.db
      .selectFrom('companies')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!company) throw new NotFoundException('Company not found');
    return company;
  }

  /** Adding a legal entity is a group-level decision. */
  async createCompany(ctx: RequestContext, input: CompanyNew) {
    if (!(await hasGroupPermission(this.db, ctx.user!.id, 'org.companies.manage'))) {
      throw new ForbiddenException('Creating a company requires a group-level administrator');
    }
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('companies')
          .values({ ...input, address: JSON.stringify(input.address ?? {}) })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'company.created',
          entityType: 'company',
          entityId: row.id,
          after: row,
          companyId: row.id,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Company code '${input.code}' already exists`));
  }

  async updateCompany(ctx: RequestContext, patch: CompanyPatch) {
    const before = await this.getCompany(ctx.companyId!);
    const changes = diff(
      before as unknown as Record<string, unknown>,
      patch as Record<string, unknown>,
    );
    if (!changes.changed) return before;
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('companies')
        .set({
          ...patch,
          ...(patch.address !== undefined && { address: JSON.stringify(patch.address) }),
          updated_at: new Date(),
        })
        .where('id', '=', ctx.companyId!)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'company.updated',
        entityType: 'company',
        entityId: row.id,
        before: changes.before,
        after: changes.after,
      });
      return row;
    });
  }

  listSites(companyId: string) {
    return this.db
      .selectFrom('sites')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('code')
      .execute();
  }

  async createSite(ctx: RequestContext, input: SiteNew) {
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('sites')
          .values({
            ...input,
            company_id: ctx.companyId!,
            address: JSON.stringify(input.address ?? {}),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'site.created',
          entityType: 'site',
          entityId: row.id,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Site code '${input.code}' already exists`));
  }

  async updateSite(ctx: RequestContext, id: string, patch: Partial<SiteNew>) {
    const before = await this.db
      .selectFrom('sites')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!before) throw new NotFoundException('Site not found');
    const changes = diff(
      before as unknown as Record<string, unknown>,
      patch as Record<string, unknown>,
    );
    if (!changes.changed) return before;
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .updateTable('sites')
          .set({
            ...patch,
            ...(patch.address !== undefined && { address: JSON.stringify(patch.address) }),
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'site.updated',
          entityType: 'site',
          entityId: id,
          before: changes.before,
          after: changes.after,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Site code '${patch.code}' already exists`));
  }

  listDepartments(companyId: string) {
    return this.db
      .selectFrom('departments')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('code')
      .execute();
  }

  async createDepartment(ctx: RequestContext, input: DepartmentNew) {
    if (input.parent_id) await this.assertDepartmentInCompany(ctx.companyId!, input.parent_id);
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('departments')
          .values({ ...input, company_id: ctx.companyId! })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'department.created',
          entityType: 'department',
          entityId: row.id,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Department code '${input.code}' already exists`));
  }

  async updateDepartment(ctx: RequestContext, id: string, patch: Partial<DepartmentNew>) {
    const before = await this.assertDepartmentInCompany(ctx.companyId!, id);
    if (patch.parent_id) {
      if (patch.parent_id === id)
        throw new ForbiddenException('A department cannot be its own parent');
      await this.assertDepartmentInCompany(ctx.companyId!, patch.parent_id);
    }
    const changes = diff(
      before as unknown as Record<string, unknown>,
      patch as Record<string, unknown>,
    );
    if (!changes.changed) return before;
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('departments')
        .set({ ...patch, updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'department.updated',
        entityType: 'department',
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
      return row;
    });
  }

  private async assertDepartmentInCompany(companyId: string, id: string) {
    const row = await this.db
      .selectFrom('departments')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Department not found');
    return row;
  }
}
