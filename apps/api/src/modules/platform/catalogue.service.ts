import { Injectable, OnApplicationBootstrap, RequestMethod } from '@nestjs/common';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS } from '@shashat/shared';
import { COMPANY_OPTIONAL, IS_PUBLIC, REQUIRED_PERMISSIONS } from '../../common/auth-context';

export interface CatalogueEntry {
  method: string;
  path: string;
  /** Controller and handler, e.g. "QuotationsController.approve". */
  operationId: string;
  permissions: string[];
  public: boolean;
  companyScoped: boolean;
}

const join = (...parts: string[]) =>
  '/' +
  parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .join('/');

/**
 * The machine-readable list of everything the API can do and the permission
 * each action needs. Built from the controllers at start-up, so it never
 * drifts from the code. Integrations, the MES link and any future assistant
 * discover actions here; the guards still enforce every call.
 */
@Injectable()
export class CatalogueService implements OnApplicationBootstrap {
  private entries: CatalogueEntry[] = [];

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onApplicationBootstrap() {
    const out: CatalogueEntry[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const base = (Reflect.getMetadata(PATH_METADATA, metatype) as string | undefined) ?? '';
      const proto = Object.getPrototypeOf(instance);
      for (const name of this.scanner.getAllMethodNames(proto)) {
        const handler = proto[name];
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (path === undefined || method === undefined) continue;
        const targets = [handler, metatype];
        out.push({
          method: RequestMethod[method],
          path: join('api/v1', base, path).replace(/:(\w+)/g, '{$1}'),
          operationId: `${metatype.name}.${name}`,
          permissions:
            this.reflector.getAllAndOverride<string[]>(REQUIRED_PERMISSIONS, targets) ?? [],
          public: !!this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets),
          companyScoped: !this.reflector.getAllAndOverride<boolean>(COMPANY_OPTIONAL, targets),
        });
      }
    }
    this.entries = out.sort(
      (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
    );
  }

  list() {
    return this.entries;
  }

  /** OpenAPI 3.1 document: paths, parameters and required permissions. */
  openApi() {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const e of this.entries) {
      const params = [...e.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
        name: m[1],
        in: 'path',
        required: true,
        schema: { type: 'string' },
      }));
      if (e.companyScoped && !e.public)
        params.push({
          name: 'X-Company-Id',
          in: 'header',
          required: true,
          schema: { type: 'string' },
        });
      (paths[e.path] ??= {})[e.method.toLowerCase()] = {
        operationId: e.operationId,
        tags: [e.path.split('/')[3] ?? 'api'],
        summary:
          e.permissions.map((p) => PERMISSIONS[p as keyof typeof PERMISSIONS] ?? p).join('; ') ||
          undefined,
        parameters: params,
        security: e.public ? [] : [{ bearer: [] }],
        'x-required-permissions': e.permissions,
        responses: { '200': { description: 'OK' }, '403': { description: 'Missing permission' } },
      };
    }
    return {
      openapi: '3.1.0',
      info: {
        title: 'SHASHAT ERP API',
        version: '1',
        description:
          'Every call runs as the signed-in user or service account and is checked against x-required-permissions.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
      paths,
    };
  }
}
