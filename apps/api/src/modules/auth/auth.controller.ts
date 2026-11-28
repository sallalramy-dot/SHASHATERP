import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Post,
} from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { AuthUser, CompanyOptional, CurrentUser, Public } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { DATABASE, Database } from '../../database/database';
import { AuthorizationService } from '../iam/authorization.service';
import { TokenVerifier } from './token-verifier';

const devLoginSchema = z.object({ email: z.string().email() });

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Database,
    private readonly verifier: TokenVerifier,
    private readonly authz: AuthorizationService,
  ) {}

  /**
   * Public sign-in settings for the web app, so Microsoft 365 sign-in is set
   * up through server configuration alone (no rebuild of the web app).
   * Contains only public identifiers, never secrets.
   */
  @Get('config')
  @Public()
  signInConfig() {
    if (this.config.AUTH_MODE === 'dev') return { mode: 'dev' as const };
    return {
      mode: 'entra' as const,
      entra: {
        tenantId: this.config.ENTRA_TENANT_ID!,
        clientId: this.config.ENTRA_WEB_CLIENT_ID!,
        authority: `https://login.microsoftonline.com/${this.config.ENTRA_TENANT_ID}`,
        scopes: [this.config.ENTRA_API_SCOPE!],
      },
    };
  }

  /** The signed-in user, the companies they can use and their permissions in each. */
  @Get('me')
  @CompanyOptional()
  async me(@CurrentUser() user: AuthUser) {
    const companies = await this.authz.companiesFor(user.id);
    const withPermissions = await Promise.all(
      companies.map(async (c) => ({
        ...c,
        permissions: [...(await this.authz.permissionsFor(user.id, c.id))].sort(),
      })),
    );
    return { user, companies: withPermissions };
  }

  /** Local development and automated tests only. Disabled unless AUTH_MODE=dev. */
  @Post('dev-login')
  @Public()
  @HttpCode(200)
  async devLogin(@Body(zbody(devLoginSchema)) body: z.infer<typeof devLoginSchema>) {
    if (this.config.AUTH_MODE !== 'dev') throw new ForbiddenException('Dev login is disabled');
    const user = await this.db
      .selectFrom('users')
      .select(['id'])
      .where(sql`lower(email)`, '=', body.email.toLowerCase())
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!user) throw new NotFoundException('No active user with that email');
    return { accessToken: await this.verifier.issueDevToken(user.id) };
  }
}
