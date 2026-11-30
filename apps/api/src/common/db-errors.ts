import { ConflictException } from '@nestjs/common';

/** Translate a PostgreSQL unique-violation into a 409 with a readable message. */
export function rethrowUnique(err: unknown, message: string): never {
  if (typeof err === 'object' && err && (err as { code?: string }).code === '23505') {
    throw new ConflictException(message);
  }
  throw err;
}
