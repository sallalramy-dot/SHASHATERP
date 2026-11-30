import { Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { AzureBlobFileStorage, FILE_STORAGE, LocalFileStorage } from './storage';

@Module({
  controllers: [DocumentsController],
  providers: [
    DocumentsService,
    {
      provide: FILE_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) =>
        c.STORAGE_DRIVER === 'azure'
          ? new AzureBlobFileStorage(c.AZURE_STORAGE_CONNECTION_STRING!, c.AZURE_STORAGE_CONTAINER)
          : new LocalFileStorage(c.STORAGE_LOCAL_DIR),
    },
  ],
  exports: [DocumentsService],
})
export class DocumentsModule {}
