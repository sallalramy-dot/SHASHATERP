import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import type { Permission } from '@shashat/shared';

/** The signed-in user, attached to the request by AuthGuard. */
export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
}

export interface RequestContext {
  user?: AuthUser;
  /** Company the request acts in, from the X-Company-Id header. */
  companyId?: string;
  /** Effective permissions of the user in that company (set by PermissionsGuard). */
  permissions?: Set<string>;
  requestId?: string;
  /**
   * Who is acting. People are 'user'. Service accounts (MES, integrations)
   * and, later, an assistant acting for a person get their own type so the
   * audit trail always shows it. An assistant never gets more permissions
   * than the person it acts for.
   */
  actorType?: 'user' | 'service' | 'system' | 'assistant';
}

export type AppRequest = Request & { ctx: RequestContext };

export const IS_PUBLIC = 'isPublic';
/** Marks a route as reachable without a token (health checks, dev login). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const REQUIRED_PERMISSIONS = 'requiredPermissions';
/** The user needs every listed permission in the current company. */
export const RequirePermissions = (...permissions: Permission[]) =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

export const COMPANY_OPTIONAL = 'companyOptional';
/** The route works without an X-Company-Id header (e.g. "my profile"). */
export const CompanyOptional = () => SetMetadata(COMPANY_OPTIONAL, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AppRequest>();
  return req.ctx.user!;
});

export const CompanyId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<AppRequest>();
  return req.ctx.companyId!;
});

export const Ctx = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): RequestContext =>
    ctx.switchToHttp().getRequest<AppRequest>().ctx,
);
