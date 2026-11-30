import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'kysely';
import { Public } from '../../common/auth-context';
import { DATABASE, Database } from '../../database/database';

@Controller('health')
@Public()
export class HealthController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** Liveness: the process is up. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: the database answers. Used by the Azure health probe. */
  @Get('ready')
  async ready() {
    try {
      await sql`SELECT 1`.execute(this.db);
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
  }
}
