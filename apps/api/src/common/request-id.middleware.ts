import { randomUUID } from 'node:crypto';
import type { NextFunction, Response } from 'express';
import type { AppRequest } from './auth-context';

/** Assigns every request an id (or keeps the caller's) for logs and the audit trail. */
export function requestIdMiddleware(req: AppRequest, res: Response, next: NextFunction) {
  const incoming = req.header('x-request-id');
  const id = incoming && /^[\w-]{1,100}$/.test(incoming) ? incoming : randomUUID();
  req.ctx = { requestId: id };
  res.setHeader('x-request-id', id);
  next();
}
