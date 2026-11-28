import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AppRequest,
  COMPANY_OPTIONAL,
  IS_PUBLIC,
  REQUIRED_PERMISSIONS,
} from '../../common/auth-context';
import { DATABASE, Database } from '../../database/database';
import { AuthorizationService } from '../iam/authorization.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Global guard that runs after AuthGuard. Resolves the company from the
 * X-Company-Id header, loads the user's permissions in that company and
 * checks @RequirePermissions(). A user with no role in the company gets 403.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authz: AuthorizationService,
    @Inject(DATABASE) private readonly db: Database,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AppRequest>();
    const required =
      this.reflector.getAllAndOverride<string[]>(REQUIRED_PERMISSIONS, targets) ?? [];
    const companyOptional = this.reflector.getAllAndOverride<boolean>(COMPANY_OPTIONAL, targets);
    const companyId = req.header('x-company-id');

    if (!companyId) {
      if (companyOptional && required.length === 0) return true;
      throw new BadRequestException('X-Company-Id header is required');
    }
    if (!UUID.test(companyId)) throw new BadRequestException('X-Company-Id must be a UUID');

    const company = await this.db
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .where('is_active', '=', true)
      .executeTakeFirst();
    if (!company) throw new ForbiddenException('Unknown or inactive company');

    const permissions = await this.authz.permissionsFor(req.ctx.user!.id, companyId);
    if (permissions.size === 0) throw new ForbiddenException('You have no access to this company');

    const missing = required.filter((p) => !permissions.has(p));
    if (missing.length) throw new ForbiddenException(`Missing permission: ${missing.join(', ')}`);

    req.ctx.companyId = companyId;
    req.ctx.permissions = permissions;
    return true;
  }
}
