import { Global, Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service';
import { IamController } from './iam.controller';
import { PermissionCatalogSync } from './permission-catalog';
import { RolesService } from './roles.service';
import { UsersService } from './users.service';

@Global()
@Module({
  controllers: [IamController],
  providers: [AuthorizationService, UsersService, RolesService, PermissionCatalogSync],
  exports: [AuthorizationService, UsersService],
})
export class IamModule {}
