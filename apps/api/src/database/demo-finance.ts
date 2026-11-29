import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { AuditService } from '../modules/audit/audit.service';
import { PostingService } from '../modules/finance/posting.service';
import { SequencesService } from '../modules/organization/sequences.service';
import type { Database } from './database';
import type { DB } from './schema';

/**
 * Sample finance and project data for trying Phase 4 locally: the starter
 * UAE chart of accounts, one fictitious bank account, an opening journal
 * (bank balance and the demo opening stock against opening equity) and a
 * draft project for the demo customer with a WBS and billing milestones.
 * Everything is invented. Runs only with demo users, once.
 */
export async function seedDemoFinance(trx: Kysely<DB>, companyId: string, adminId: string) {
  const exists = await trx
    .selectFrom('bank_accounts')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', 'DEMO-BANK')
    .executeTakeFirst();
  if (exists) return;

  const audit = new AuditService(trx as Database);
  const posting = new PostingService(
    trx as Database,
    audit,
    new SequencesService(trx as Database, audit),
  );
  await posting.ensureSetup(trx, companyId);
  const admin = await trx
    .selectFrom('users')
    .select(['id', 'email', 'display_name'])
    .where('id', '=', adminId)
    .executeTakeFirstOrThrow();
  const ctx = {
    companyId,
    user: { id: admin.id, email: admin.email, displayName: admin.display_name },
  };

  const bankAccountId = await posting.mapping(trx, companyId, 'default_bank');
  const bank = await trx
    .insertInto('bank_accounts')
    .values({
      company_id: companyId,
      code: 'DEMO-BANK',
      name: 'Demo bank, current account (AED)',
      bank_name: 'Demo Bank PJSC',
      account_no: '000-000000-001',
      currency: 'AED',
      account_id: bankAccountId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  // Opening balances on the first day of the current calendar year.
  const today = await posting.today(trx, companyId);
  const openingDate = `${today.slice(0, 4)}-01-01`;
  const stock = await trx
    .selectFrom('stock_valuation')
    .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('value'), sql<string>`0`).as('v'))
    .where('company_id', '=', companyId)
    .executeTakeFirstOrThrow();
  const bankOpening = new Decimal('500000.00');
  const stockOpening = new Decimal(stock.v);
  await posting.post(trx, ctx, {
    date: openingDate,
    kind: 'opening',
    sourceType: 'opening_balance',
    sourceId: bank.id,
    sourceNumber: 'OPENING-DEMO',
    description: 'Demo opening balances',
    lines: [
      { account: bankAccountId, debit: bankOpening, description: 'Demo opening bank balance' },
      ...(stockOpening.gt(0)
        ? [
            {
              account: { key: 'inventory' as const },
              debit: stockOpening,
              description: 'Demo opening stock',
            },
          ]
        : []),
      {
        account: { key: 'opening_equity' },
        credit: bankOpening.plus(stockOpening),
        description: 'Opening balance equity',
      },
    ],
  });

  // A draft project for the demo customer, ready to submit for budget approval.
  const customer = await trx
    .selectFrom('customers')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', 'DEMO-MEDIA')
    .executeTakeFirst();
  const pm = await trx
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'pm@shashat.local')
    .executeTakeFirst();
  const project = await trx
    .insertInto('projects')
    .values({
      company_id: companyId,
      code: 'PRJ-DEMO-001',
      name: 'Demo LED wall supply and installation',
      customer_id: customer?.id ?? null,
      project_manager_id: pm?.id ?? null,
      location: 'Abu Dhabi',
      start_date: today,
      contract_value: '420000.00',
      budget_cost: '300000.00',
      description: 'Sample project for trying projects and finance locally.',
      created_by: adminId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const wbs: [
    string,
    string,
    'materials' | 'engineering' | 'subcontract' | 'logistics' | 'labour',
    string,
  ][] = [
    ['1', 'Engineering and design', 'engineering', '25000.00'],
    ['2', 'LED cabinets and controllers', 'materials', '210000.00'],
    ['3', 'Steel structure (subcontract)', 'subcontract', '35000.00'],
    ['4', 'Freight and site logistics', 'logistics', '10000.00'],
    ['5', 'Installation and commissioning', 'labour', '20000.00'],
  ];
  const wbsIds: Record<string, string> = {};
  for (const [i, [code, name, category, budget]] of wbs.entries()) {
    const row = await trx
      .insertInto('project_wbs')
      .values({ project_id: project.id, code, name, category, budget_cost: budget, sort_order: i })
      .returning('id')
      .executeTakeFirstOrThrow();
    wbsIds[code] = row.id;
  }
  await trx
    .insertInto('project_milestones')
    .values([
      {
        project_id: project.id,
        name: 'Advance payment on order',
        billing_pct: '30.00',
        amount: '126000.00',
        sort_order: 0,
      },
      {
        project_id: project.id,
        wbs_id: wbsIds['2'],
        name: 'Delivery of LED cabinets to site',
        billing_pct: '50.00',
        amount: '210000.00',
        sort_order: 1,
      },
      {
        project_id: project.id,
        wbs_id: wbsIds['5'],
        name: 'Commissioning and handover',
        billing_pct: '20.00',
        amount: '84000.00',
        sort_order: 2,
      },
    ])
    .execute();
}
