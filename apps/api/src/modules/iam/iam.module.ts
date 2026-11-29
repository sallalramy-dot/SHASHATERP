import { Global, Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service';
import { IamController } from './iam.controller';
import { PermissionCatalogSync } from './permission-catalog';
import { RolesService } from './roles.service';
import { SodService } from './sod.service';
import { UsersService } from './users.service';

@Global()
@Module({
  controllers: [IamController],
  providers: [AuthorizationService, UsersService, RolesService, PermissionCatalogSync, SodService],
  exports: [AuthorizationService, UsersService, SodService],
})
export class IamModule {}
