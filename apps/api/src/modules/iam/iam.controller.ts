import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { PERMISSIONS } from '@shashat/shared';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { RolesService } from './roles.service';
import { UsersService } from './users.service';

const optText = z.string().trim().min(1).max(200).nullable().optional();
const userCreate = z.object({
  email: z.string().email(),
  displayName: z.string().trim().min(1).max(200),
  employeeNo: optText,
  jobTitle: optText,
  managerId: z.string().uuid().nullable().optional(),
  departmentId: z.string().uuid().nullable().optional(),
});
const userUpdate = userCreate
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });
const roleAssign = z.object({
  roleId: z.string().uuid(),
  scope: z.enum(['company', 'group']).default('company'),
  sodOverride: z
    .object({
      reason: z.string().trim().min(5).max(1000),
      compensatingControl: z.string().trim().min(5).max(1000),
      expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    })
    .nullable()
    .optional(),
});
const roleCreate = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_]{1,49}$/, 'lowercase letters, digits and _'),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).nullable().optional(),
  permissions: z.array(z.string()).default([]),
});
const roleUpdate = roleCreate.omit({ code: true }).partial();

@Controller()
export class IamController {
  constructor(
    private readonly users: UsersService,
    private readonly roles: RolesService,
  ) {}

  @Get('users')
  @RequirePermissions('iam.users.read')
  listUsers(@CompanyId() companyId: string, @Query('search') search?: string) {
    return this.users.list(companyId, search);
  }

  @Get('users/:id')
  @RequirePermissions('iam.users.read')
  getUser(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.users.get(companyId, id);
  }

  @Post('users')
  @RequirePermissions('iam.users.manage')
  createUser(
    @Ctx() ctx: RequestContext,
    @Body(zbody(userCreate)) body: z.infer<typeof userCreate>,
  ) {
    return this.users.create(ctx, body);
  }

  @Patch('users/:id')
  @RequirePermissions('iam.users.manage')
  updateUser(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(userUpdate)) body: z.infer<typeof userUpdate>,
  ) {
    return this.users.update(ctx, id, body);
  }

  @Post('users/:id/roles')
  @RequirePermissions('iam.roles.manage')
  assignRole(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(roleAssign)) body: z.infer<typeof roleAssign>,
  ) {
    return this.users.assignRole(ctx, id, body.roleId, body.scope, body.sodOverride);
  }

  @Delete('users/:id/roles/:assignmentId')
  @RequirePermissions('iam.roles.manage')
  revokeRole(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('assignmentId', ParseUUIDPipe) assignmentId: string,
  ) {
    return this.users.revokeRole(ctx, id, assignmentId);
  }

  @Get('permissions')
  @RequirePermissions('iam.roles.read')
  listPermissions() {
    return Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description }));
  }

  @Get('roles')
  @RequirePermissions('iam.roles.read')
  listRoles() {
    return this.roles.list();
  }

  @Post('roles')
  @RequirePermissions('iam.roles.manage')
  createRole(
    @Ctx() ctx: RequestContext,
    @Body(zbody(roleCreate)) body: z.infer<typeof roleCreate>,
  ) {
    return this.roles.create(ctx, body);
  }

  @Patch('roles/:id')
  @RequirePermissions('iam.roles.manage')
  updateRole(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(roleUpdate)) body: z.infer<typeof roleUpdate>,
  ) {
    return this.roles.update(ctx, id, body);
  }

  @Delete('roles/:id')
  @HttpCode(204)
  @RequirePermissions('iam.roles.manage')
  deleteRole(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.roles.remove(ctx, id);
  }
}
