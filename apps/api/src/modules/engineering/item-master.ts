import type { Kysely } from 'kysely';
import type { DB } from '../../database/schema';

/** Starter families of SHASHAT's own products (docs/standards.md §4). */
export const STARTER_FAMILIES = [
  { code: 'LAWN', name: 'LawnLED: LED displays', isSoftware: false },
  { code: 'SAHM', name: 'SAHM: video wall controllers and IP KVM', isSoftware: false },
  { code: 'BVMS', name: 'BarqVMS: software', isSoftware: true },
  { code: 'BCMS', name: 'BarqCMS: software', isSoftware: true },
];

/** Starter categories: the ones the costing-sheet import used. */
export const STARTER_CATEGORIES = [
  'LED displays',
  'Video wall & KVM controllers',
  'Audio & AV',
  'Computers & displays',
  'Network',
  'Power',
  'Cabling',
  'Mounting & structure',
  'Racks, consoles & furniture',
  'Software & licences',
  'Accessories',
  'Spares',
  'Services',
  'Other',
];

/** Give a company the starter families and categories (existing ones stay). */
export async function seedItemMaster(executor: Kysely<DB>, companyId: string) {
  await executor
    .insertInto('product_families')
    .values(
      STARTER_FAMILIES.map((f) => ({
        company_id: companyId,
        code: f.code,
        name: f.name,
        is_software: f.isSoftware,
      })),
    )
    .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
    .execute();
  await executor
    .insertInto('product_categories')
    .values(STARTER_CATEGORIES.map((name) => ({ company_id: companyId, name })))
    .onConflict((oc) => oc.columns(['company_id', 'name']).doNothing())
    .execute();
}
