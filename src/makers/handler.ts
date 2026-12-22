import { handleRequest } from '../router';
import type { Env } from '../types';
import { applyCors, errorResponse, unsupportedResponse } from '../utils/response';
import { connectKvDatabase, createKvBridgeStore, kvBridgeUrl } from './kv-database';
import { connectMakersDatabase } from './postgres';
import { loadSqlJs } from './sqljs';

interface MakersContext {
  request: Request;
  env: Record<string, string | undefined>;
  clientIp?: string;
}

const MAX_FUNCTION_RESPONSE_BYTES = 6_000_000;

// NW_STORAGE selects the vault database: "postgres" (default) or "kv".
export function storageMode(vars: Record<string, string | undefined>): 'postgres' | 'kv' {
  return vars.NW_STORAGE?.trim().toLowerCase() === 'kv' ? 'kv' : 'postgres';
}

function connectConfiguredDatabase(vars: Record<string, string | undefined>): D1Database | null {
  const { JWT_SECRET, FIRST_ADMIN_INVITE_CODE, NW_PG_URL, NW_PG_SECRET_KEY, NW_DATABASE_SIGNING_KEY, NW_KV_SECRET } = vars;
  if (!JWT_SECRET || !FIRST_ADMIN_INVITE_CODE) return null;
  if (storageMode(vars) === 'kv') {
    const bridgeUrl = kvBridgeUrl(vars);
    if (!NW_KV_SECRET || NW_KV_SECRET.length < 32 || !bridgeUrl) return null;
    return connectKvDatabase(createKvBridgeStore(bridgeUrl, NW_KV_SECRET), loadSqlJs);
  }
  if (!NW_PG_URL || !NW_PG_SECRET_KEY || !NW_DATABASE_SIGNING_KEY) return null;
  return connectMakersDatabase(NW_PG_URL, NW_PG_SECRET_KEY, NW_DATABASE_SIGNING_KEY);
}

export async function handleMakersRequest(
  { request, env: vars, clientIp }: MakersContext,
  getAttachmentStore: Env['ATTACHMENTS_BLOB'],
): Promise<Response> {
  const url = new URL(request.url);
  if (vars.NODEWARDEN_PUBLIC_ORIGIN) {
    const origin = new URL(vars.NODEWARDEN_PUBLIC_ORIGIN);
    url.protocol = origin.protocol;
    url.host = origin.host;
  }
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');

  // Makers exposes a parsed body on the original request. Forward its Fetch body bytes instead.
  const { method, headers } = request;
  const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
  request = new Request(url, { method, headers, body });
  for (const header of ['CF-Connecting-IP', 'X-Real-IP', 'X-Forwarded-For', 'X-NodeWarden-Acting-Device-Id']) {
    request.headers.delete(header);
  }
  if (clientIp) request.headers.set('CF-Connecting-IP', clientIp);

  const db = connectConfiguredDatabase(vars);
  const configured = db !== null;
  const env = {
    ...vars,
    ...(db ? { DB: db } : {}),
    ATTACHMENTS_BLOB: getAttachmentStore,
  } as Env;

  const path = url.pathname;
  const exportsBackup = path === '/api/admin/backup/export';
  const needsBackupRuntime = path.startsWith('/api/admin/backup/') && !exportsBackup && path !== '/api/admin/backup/blob';
  let response: Response;
  if (request.method === 'OPTIONS') {
    response = await handleRequest(request, env);
  } else if (!configured && path !== '/api/config' && path !== '/config' && path !== '/api/version') {
    response = errorResponse('Vault database and setup secrets are required', 503);
  } else if (needsBackupRuntime) {
    response = unsupportedResponse('This deployment supports manual backup export only');
  } else {
    response = await handleRequest(request, env);
  }
  if (exportsBackup && response.ok && response.headers.get('Content-Type') === 'application/zip') {
    const archive = await response.arrayBuffer();
    response = archive.byteLength <= MAX_FUNCTION_RESPONSE_BYTES
      ? new Response(archive, response)
      : errorResponse('Backup archive exceeds the Makers response size limit', 413);
  }
  const result = applyCors(request, response, env);
  result.headers.set('Cache-Control', 'no-store');
  return result;
}
