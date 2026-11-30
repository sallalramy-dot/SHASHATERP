import { Module } from '@nestjs/common';
import { DirectoryController } from './directory.controller';
import { ViewsController } from './views.controller';
import { ViewsService } from './views.service';

@Module({ controllers: [ViewsController, DirectoryController], providers: [ViewsService] })
export class ViewsModule {}
