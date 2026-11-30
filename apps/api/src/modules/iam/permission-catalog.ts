import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PERMISSIONS } from '@shashat/shared';
import { DATABASE, Database } from '../../database/database';

/** Keeps the permissions table identical to the code catalog. */
export async function syncPermissionCatalog(db: Database): Promise<void> {
  const rows = Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description }));
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('permissions')
      .values(rows)
      .onConflict((oc) =>
        oc.column('code').doUpdateSet((eb) => ({ description: eb.ref('excluded.description') })),
      )
      .execute();
    await trx
      .deleteFrom('permissions')
      .where(
        'code',
        'not in',
        rows.map((r) => r.code),
      )
      .execute();
  });
}

@Injectable()
export class PermissionCatalogSync implements OnApplicationBootstrap {
  private readonly logger = new Logger(PermissionCatalogSync.name);
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async onApplicationBootstrap() {
    await syncPermissionCatalog(this.db);
    this.logger.log(`Permission catalog synced (${Object.keys(PERMISSIONS).length} permissions)`);
  }
}
