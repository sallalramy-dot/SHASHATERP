import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { requestIdMiddleware } from './common/request-id.middleware';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { ApprovalsModule } from './modules/approvals/approvals.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { HealthController } from './modules/health/health.controller';
import { IamModule } from './modules/iam/iam.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { OrganizationModule } from './modules/organization/organization.module';
import { CrmModule } from './modules/crm/crm.module';
import { TendersModule } from './modules/tenders/tenders.module';
import { EngineeringModule } from './modules/engineering/engineering.module';
import { SalesModule } from './modules/sales/sales.module';
import { SalesSettingsModule } from './modules/sales-settings/sales-settings.service';
import { FinanceCoreModule } from './modules/finance/finance-core.module';
import { InventoryCoreModule } from './modules/inventory/inventory-core.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { ProductionModule } from './modules/production/production.module';
import { ProcurementModule } from './modules/procurement/procurement.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { FinanceModule } from './modules/finance/finance.module';
import { HrModule } from './modules/hr/hr.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { ServiceModule } from './modules/service/service.module';
import { GovernanceModule } from './modules/governance/governance.module';
import { HomeModule } from './modules/home/home.module';
import { PlatformModule } from './modules/platform/platform.module';
import { MigrationModule } from './modules/migration/migration.module';
import { OneDriveModule } from './modules/onedrive/onedrive.module';
import { ViewsModule } from './modules/views/views.module';
import { WorkbooksModule } from './modules/workbooks/workbooks.module';
import { TimelineModule } from './modules/timeline/timeline.module';
import { PresalesModule } from './modules/presales/presales.module';
import { FxModule } from './modules/fx/fx.module';
import { OutboundModule } from './modules/outbound/outbound.module';
import { QualityModule } from './modules/quality/quality.module';

/**
 * Modular monolith: each business area is a Nest module with its own
 * controller, services and tables. Modules talk to each other through
 * exported services, never through each other's tables, so an area can be
 * split out later if it ever needs to be.
 */
@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    AuditModule,
    IamModule,
    AuthModule,
    OrganizationModule,
    NotificationsModule,
    ApprovalsModule,
    DocumentsModule,
    SalesSettingsModule,
    CrmModule,
    TendersModule,
    EngineeringModule,
    SalesModule,
    FinanceCoreModule,
    InventoryCoreModule,
    ProcurementModule,
    InventoryModule,
    ProductionModule,
    ProjectsModule,
    FinanceModule,
    HrModule,
    MaintenanceModule,
    ServiceModule,
    QualityModule,
    GovernanceModule,
    HomeModule,
    PlatformModule,
    OneDriveModule,
    MigrationModule,
    ViewsModule,
    WorkbooksModule,
    TimelineModule,
    PresalesModule,
    FxModule,
    OutboundModule,
  ],
  controllers: [HealthController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(requestIdMiddleware).forRoutes('*');
  }
}
