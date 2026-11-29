import { Global, Module } from '@nestjs/common';
import { LedgerService } from './ledger.service';
import { WarehousesService } from './warehouses.service';

/**
 * The stock ledger and warehouse master, shared by procurement (availability
 * for requisitions) and the inventory documents (receipts, issues...).
 */
@Global()
@Module({
  providers: [LedgerService, WarehousesService],
  exports: [LedgerService, WarehousesService],
})
export class InventoryCoreModule {}
