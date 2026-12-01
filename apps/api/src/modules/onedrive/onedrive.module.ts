import { Global, Module } from '@nestjs/common';
import { OneDriveController } from './onedrive.controller';
import { OneDriveService } from './onedrive.service';

/** Live link to SHASHAT's OneDrive folder through Microsoft Graph. */
@Global()
@Module({
  controllers: [OneDriveController],
  providers: [OneDriveService],
  exports: [OneDriveService],
})
export class OneDriveModule {}
