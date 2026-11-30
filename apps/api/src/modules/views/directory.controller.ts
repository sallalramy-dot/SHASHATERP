import { Controller, Get, Inject } from '@nestjs/common';
import { Ctx, RequestContext } from '../../common/auth-context';
import { DATABASE, Database } from '../../database/database';

/**
 * Colleagues in the current company (name only), for pickers such as
 * "hand my approvals to" and @mentions. Needs only a signed-in user; it
 * shows no roles, emails or personal data.
 */
@Controller('directory')
export class DirectoryController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  @Get('users')
  users(@Ctx() ctx: RequestContext) {
    return this.db
      .selectFrom('users as u')
      .select(['u.id', 'u.display_name'])
      .where('u.status', '=', 'active')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('user_roles as ur')
            .select('ur.user_id')
            .whereRef('ur.user_id', '=', 'u.id')
            .where((w) =>
              w.or([w('ur.company_id', '=', ctx.companyId!), w('ur.company_id', 'is', null)]),
            ),
        ),
      )
      .orderBy('u.display_name')
      .limit(1000)
      .execute();
  }
}
