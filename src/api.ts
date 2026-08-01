import { requestUrl, type RequestUrlResponse } from 'obsidian';
import {
  VAULT_HEADER,
  type ConflictResponse,
  type FileResponse,
  type ManifestResponse,
  type PutFileResponse,
} from './protocol';

/**
 * Thrown when a PUT was rejected because the server has moved on.
 * Carries the rev the client should rebase onto.
 */
export class ConflictError extends Error {
  constructor(
    readonly path: string,
    readonly currentRev: string,
  ) {
    super(`conflict on ${path}`);
    this.name = 'ConflictError';
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Client for the sync backend.
 *
 * Uses Obsidian's `requestUrl` rather than `fetch`: it works identically on
 * desktop and mobile and is not subject to CORS, which a browser `fetch` to
 * API Gateway would be.
 */
export class SyncApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly vaultId: string,
  ) {}

  private async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<RequestUrlResponse> {
    const res = await requestUrl({
      url: `${this.baseUrl}${path}`,
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        // Scopes every request to one vault. Set here rather than at each
        // call site so no request can be made without it.
        [VAULT_HEADER]: this.vaultId,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // Handle non-2xx ourselves; the default would throw and lose the body
      // we need in order to read a 409's currentRev.
      throw: false,
    });
    return res;
  }

  private fail(res: RequestUrlResponse, context: string): never {
    let message = `${context}: HTTP ${res.status}`;
    try {
      const parsed = res.json as { error?: string; message?: string };
      if (parsed?.error) {
        message = `${context}: ${parsed.error}${parsed.message ? ` (${parsed.message})` : ''}`;
      }
    } catch {
      // Body was not JSON; the status-only message stands.
    }
    if (res.status === 401) {
      message = 'Unauthorized — check your API token in settings.';
    }
    throw new ApiError(res.status, message);
  }

  /** Verify the URL and token without changing anything. */
  async ping(): Promise<number> {
    const res = await this.request('GET', '/manifest');
    if (res.status !== 200) this.fail(res, 'connection test');
    return (res.json as ManifestResponse).entries.length;
  }

  async getManifest(): Promise<ManifestResponse> {
    const res = await this.request('GET', '/manifest');
    if (res.status !== 200) this.fail(res, 'fetch manifest');
    return res.json as ManifestResponse;
  }

  async getFile(path: string): Promise<FileResponse> {
    const res = await this.request(
      'GET',
      `/file?path=${encodeURIComponent(path)}`,
    );
    if (res.status !== 200) this.fail(res, `download ${path}`);
    return res.json as FileResponse;
  }

  /**
   * Write a file, conditional on `baseRev`.
   *
   * @throws ConflictError if the server has a different rev than `baseRev`.
   */
  async putFile(
    path: string,
    baseRev: string | null,
    contentBase64: string,
  ): Promise<PutFileResponse> {
    const res = await this.request(
      'PUT',
      `/file?path=${encodeURIComponent(path)}`,
      { baseRev, content: contentBase64 },
    );

    if (res.status === 409) {
      const body = res.json as ConflictResponse;
      throw new ConflictError(path, body.currentRev ?? '');
    }
    if (res.status !== 200) this.fail(res, `upload ${path}`);
    return res.json as PutFileResponse;
  }

  async deleteFile(path: string): Promise<void> {
    const res = await this.request(
      'DELETE',
      `/file?path=${encodeURIComponent(path)}`,
    );
    if (res.status !== 200) this.fail(res, `delete ${path}`);
  }
}
