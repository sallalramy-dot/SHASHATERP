import { Global, Module } from '@nestjs/common';
import { PostingService } from './posting.service';

/**
 * The posting service (the only writer of the general ledger), shared by
 * every module that creates financial effects: stock, invoices, bills,
 * payments, assets.
 */
@Global()
@Module({ providers: [PostingService], exports: [PostingService] })
export class FinanceCoreModule {}
