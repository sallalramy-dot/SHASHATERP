import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import {
  CompanyId,
  CompanyOptional,
  Ctx,
  CurrentUser,
  RequestContext,
  RequirePermissions,
} from '../../common/auth-context';
import type { AuthUser } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { AuthorizationService } from '../iam/authorization.service';
import { OrganizationService } from './organization.service';
import { SequencesService } from './sequences.service';

const code = z
  .string()
  .regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, 'uppercase letters, digits, - and _ (max 20)');
const address = z.record(z.unknown());
const companyFields = z.object({
  legalName: z.string().trim().min(1).max(200),
  legalNameAr: z.string().trim().max(200).nullable().optional(),
  tradeLicenseNo: z.string().trim().max(50).nullable().optional(),
  vatTrn: z
    .string()
    .regex(/^[0-9]{15}$/, 'UAE TRN is 15 digits')
    .nullable()
    .optional(),
  corporateTaxTrn: z.string().trim().max(30).nullable().optional(),
  baseCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  timezone: z
    .string()
    .refine((tz) => Intl.supportedValuesOf('timeZone').includes(tz), 'unknown time zone')
    .optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  defaultVatRate: z.number().min(0).max(100).optional(),
  address: address.optional(),
  isActive: z.boolean().optional(),
});
const companyCreate = companyFields.extend({ code });
const siteCreate = z.object({
  code,
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['office', 'factory', 'warehouse', 'project_site', 'other']).default('office'),
  address: address.optional(),
  isActive: z.boolean().optional(),
});
const departmentCreate = z.object({
  code,
  name: z.string().trim().min(1).max(200),
  parentId: z.string().uuid().nullable().optional(),
  isActive: z.boolean().optional(),
});
const sequenceUpsert = z.object({
  prefix: z.string().regex(/^[A-Z0-9](?:[A-Z0-9-]{0,14}[A-Z0-9])?$/, 'e.g. QT or SHA-QT'),
  padding: z.number().int().min(1).max(12).default(6),
  resetYearly: z.boolean().default(true),
  /** Defaults to resetYearly, which is how numbers were formatted before the two were split. */
  showYear: z.boolean().optional(),
  yearDigits: z.union([z.literal(2), z.literal(4)]).default(4),
});

type CompanyFields = z.infer<typeof companyFields>;
function companyColumns(b: Partial<CompanyFields>) {
  const map = {
    legalName: 'legal_name',
    legalNameAr: 'legal_name_ar',
    tradeLicenseNo: 'trade_license_no',
    vatTrn: 'vat_trn',
    corporateTaxTrn: 'corporate_tax_trn',
    baseCurrency: 'base_currency',
    country: 'country',
    timezone: 'timezone',
    fiscalYearStartMonth: 'fiscal_year_start_month',
    defaultVatRate: 'default_vat_rate',
    address: 'address',
    isActive: 'is_active',
  } as const;
  const out: Record<string, unknown> = {};
  for (const [k, col] of Object.entries(map)) {
    const v = b[k as keyof CompanyFields];
    if (v !== undefined) out[col] = v;
  }
  return out;
}

@Controller()
export class OrganizationController {
  constructor(
    private readonly org: OrganizationService,
    private readonly sequences: SequencesService,
    private readonly authz: AuthorizationService,
  ) {}

  /** Companies the signed-in user can work in. */
  @Get('companies')
  @CompanyOptional()
  listCompanies(@CurrentUser() user: AuthUser) {
    return this.authz.companiesFor(user.id);
  }

  @Post('companies')
  @RequirePermissions('org.companies.manage')
  createCompany(
    @Ctx() ctx: RequestContext,
    @Body(zbody(companyCreate)) body: z.infer<typeof companyCreate>,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return this.org.createCompany(ctx, { code: body.code, ...(companyColumns(body) as any) });
  }

  @Get('company')
  @RequirePermissions('org.companies.read')
  getCompany(@CompanyId() companyId: string) {
    return this.org.getCompany(companyId);
  }

  @Patch('company')
  @RequirePermissions('org.companies.manage')
  updateCompany(
    @Ctx() ctx: RequestContext,
    @Body(zbody(companyFields.partial())) body: Partial<CompanyFields>,
  ) {
    return this.org.updateCompany(ctx, companyColumns(body));
  }

  @Get('sites')
  @RequirePermissions('org.companies.read')
  listSites(@CompanyId() companyId: string) {
    return this.org.listSites(companyId);
  }

  @Post('sites')
  @RequirePermissions('org.companies.manage')
  createSite(@Ctx() ctx: RequestContext, @Body(zbody(siteCreate)) b: z.infer<typeof siteCreate>) {
    return this.org.createSite(ctx, {
      code: b.code,
      name: b.name,
      kind: b.kind,
      address: b.address ?? {},
      is_active: b.isActive,
    });
  }

  @Patch('sites/:id')
  @RequirePermissions('org.companies.manage')
  updateSite(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(siteCreate.partial())) b: Partial<z.infer<typeof siteCreate>>,
  ) {
    return this.org.updateSite(ctx, id, {
      ...(b.code !== undefined && { code: b.code }),
      ...(b.name !== undefined && { name: b.name }),
      ...(b.kind !== undefined && { kind: b.kind }),
      ...(b.address !== undefined && { address: b.address }),
      ...(b.isActive !== undefined && { is_active: b.isActive }),
    });
  }

  @Get('departments')
  @RequirePermissions('org.companies.read')
  listDepartments(@CompanyId() companyId: string) {
    return this.org.listDepartments(companyId);
  }

  @Post('departments')
  @RequirePermissions('org.companies.manage')
  createDepartment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(departmentCreate)) b: z.infer<typeof departmentCreate>,
  ) {
    return this.org.createDepartment(ctx, {
      code: b.code,
      name: b.name,
      parent_id: b.parentId ?? null,
      is_active: b.isActive,
    });
  }

  @Patch('departments/:id')
  @RequirePermissions('org.companies.manage')
  updateDepartment(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(departmentCreate.partial())) b: Partial<z.infer<typeof departmentCreate>>,
  ) {
    return this.org.updateDepartment(ctx, id, {
      ...(b.code !== undefined && { code: b.code }),
      ...(b.name !== undefined && { name: b.name }),
      ...(b.parentId !== undefined && { parent_id: b.parentId }),
      ...(b.isActive !== undefined && { is_active: b.isActive }),
    });
  }

  @Get('sequences')
  @RequirePermissions('org.sequences.manage')
  listSequences(@CompanyId() companyId: string) {
    return this.sequences.list(companyId);
  }

  @Put('sequences/:documentType')
  @RequirePermissions('org.sequences.manage')
  upsertSequence(
    @Ctx() ctx: RequestContext,
    @Param('documentType') documentType: string,
    @Body(zbody(sequenceUpsert)) b: z.infer<typeof sequenceUpsert>,
  ) {
    return this.sequences.upsert(ctx, {
      documentType,
      ...b,
      showYear: b.showYear ?? b.resetYearly,
    });
  }
}
