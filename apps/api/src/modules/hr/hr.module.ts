import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { EmployeesService } from './employees.service';
import { ExpensesService } from './expenses.service';
import { HrSetupService } from './hr-setup.service';
import { HrController } from './hr.controller';
import { LeaveService } from './leave.service';
import { PayrollService } from './payroll.service';

@Module({
  imports: [DocumentsModule],
  controllers: [HrController],
  providers: [HrSetupService, EmployeesService, LeaveService, ExpensesService, PayrollService],
  exports: [HrSetupService, EmployeesService, LeaveService],
})
export class HrModule {}
