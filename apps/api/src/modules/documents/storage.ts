import { BlobServiceClient, ContainerClient } from '@azure/storage-blob';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

/** Where file bytes live. Metadata stays in PostgreSQL (documents table). */
export interface FileStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');

/** Development: files under STORAGE_LOCAL_DIR. */
export class LocalFileStorage implements FileStorage {
  private readonly root: string;
  constructor(dir: string) {
    this.root = resolve(dir);
  }

  private path(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return p;
  }

  async put(key: string, body: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body, { flag: 'wx' }); // never overwrite
  }

  async get(key: string) {
    const p = this.path(key);
    await stat(p);
    return createReadStream(p);
  }

  async delete(key: string) {
    await rm(this.path(key), { force: true });
  }
}

/**
 * Production: Azure Blob Storage in UAE North. ASSUMPTION: the storage
 * account has soft delete and versioning on, and Microsoft Defender for
 * Storage scans uploads for malware.
 */
export class AzureBlobFileStorage implements FileStorage {
  private readonly container: ContainerClient;
  private ensured?: Promise<unknown>;

  constructor(connectionString: string, containerName: string) {
    this.container =
      BlobServiceClient.fromConnectionString(connectionString).getContainerClient(containerName);
  }

  private ensure() {
    this.ensured ??= this.container.createIfNotExists();
    return this.ensured;
  }

  async put(key: string, body: Buffer, contentType: string) {
    await this.ensure();
    await this.container.getBlockBlobClient(key).uploadData(body, {
      blobHTTPHeaders: { blobContentType: contentType },
      conditions: { ifNoneMatch: '*' },
    });
  }

  async get(key: string) {
    const res = await this.container.getBlobClient(key).download();
    return res.readableStreamBody as Readable;
  }

  async delete(key: string) {
    await this.container.getBlobClient(key).deleteIfExists();
  }
}
