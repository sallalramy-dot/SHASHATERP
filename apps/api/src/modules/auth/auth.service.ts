import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../../common/auth-context';
import type { VerifiedIdentity } from './token-verifier';

/**
 * Maps a verified identity to an ERP user.
 *
 * Users are provisioned by an administrator first (email + roles). On their
 * first Microsoft 365 sign-in the account is linked by email to the Entra
 * object id, and from then on matched by object id only, so a renamed mailbox
 * keeps the same ERP user. Unknown or inactive users are refused.
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async resolveUser(identity: VerifiedIdentity): Promise<AuthUser> {
    const cols = ['id', 'email', 'display_name', 'status', 'external_id'] as const;
    let user =
      identity.source === 'dev'
        ? await this.db
            .selectFrom('users')
            .select(cols)
            .where('id', '=', identity.subject)
            .executeTakeFirst()
        : await this.db
            .selectFrom('users')
            .select(cols)
            .where('external_id', '=', identity.subject)
            .executeTakeFirst();

    if (!user && identity.source === 'entra' && identity.email) {
      user = await this.linkByEmail(identity.subject, identity.email);
    }
    if (!user) {
      throw new ForbiddenException(
        'Your account has not been set up in SHASHAT ERP. Contact the administrator.',
      );
    }
    if (user.status !== 'active') throw new ForbiddenException('Your ERP account is inactive.');
    return { id: user.id, email: user.email, displayName: user.display_name };
  }

  private async linkByEmail(externalId: string, email: string) {
    return this.db.transaction().execute(async (trx) => {
      const user = await trx
        .updateTable('users')
        .set({ external_id: externalId, last_login_at: new Date(), updated_at: new Date() })
        .where(sql`lower(email)`, '=', email.toLowerCase())
        .where('external_id', 'is', null)
        .returning(['id', 'email', 'display_name', 'status', 'external_id'])
        .executeTakeFirst();
      if (user) {
        await this.audit.record(trx, null, {
          action: 'user.sso_linked',
          entityType: 'user',
          entityId: user.id,
          after: { external_id: externalId },
          companyId: null,
        });
      }
      return user;
    });
  }
}
