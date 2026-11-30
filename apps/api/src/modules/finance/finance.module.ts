import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { ProjectsModule } from '../projects/projects.module';
import { AssetsService } from './assets.service';
import { BankingService } from './banking.service';
import { BillsService } from './bills.service';
import { FinanceController } from './finance.controller';
import { InvoicesService } from './invoices.service';
import { JournalsService } from './journals.service';
import { PaymentsService } from './payments.service';
import { ReportsService } from './reports.service';
import { FinanceSetupService } from './setup.service';
import { VatService } from './vat.service';

@Module({
  imports: [DocumentsModule, ProcurementModule, ProjectsModule],
  controllers: [FinanceController],
  providers: [
    FinanceSetupService,
    JournalsService,
    InvoicesService,
    BillsService,
    PaymentsService,
    BankingService,
    AssetsService,
    VatService,
    ReportsService,
  ],
  exports: [InvoicesService, ReportsService],
})
export class FinanceModule {}
