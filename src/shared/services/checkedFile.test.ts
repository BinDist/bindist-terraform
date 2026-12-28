/**
 * Tests for refusing downloads of files that were replaced after their check,
 * through both download endpoints.
 */

import { S3Client } from '@aws-sdk/client-s3';
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const dynamo = vi.hoisted(() => ({
  getApplication: vi.fn(),
  getVersion: vi.fn(),
  getVersionFile: vi.fn(),
  listVersionFiles: vi.fn(),
  getGlobalShareToken: vi.fn(),
  recordDownload: vi.fn(),
  incrementDownloadCount: vi.fn(),
}));
vi.mock('./multiTenantDynamoService.js', () => dynamo);

import { handler as getDownloadUrl } from '../../functions/getDownloadUrl/index.js';
import { handler as publicDownload } from '../../functions/publicDownload/index.js';

const file = (signature: unknown) => ({
  fileId: 'f1',
  fileName: 'a.exe',
  fileType: 'MAIN',
  fileSize: 1,
  checksum: 'c',
  signature,
});
const checked = { status: 'valid', etag: '"one"' };

const event = {
  headers: {},
  queryStringParameters: { applicationId: 'app', version: '1.0.0' },
  pathParameters: { token: 't' },
  requestContext: {
    authorizer: { tenantId: 't1', tablePrefix: 'p', s3Prefix: 's', customerId: 'c', isAdmin: 'true' },
  },
} as unknown as APIGatewayProxyEvent;

type Handler = (event: APIGatewayProxyEvent, context: Context) => Promise<APIGatewayProxyResult>;
const endpoints: [string, Handler, number][] = [
  ['download URL', getDownloadUrl as Handler, 200],
  ['share link', publicDownload as Handler, 302],
];

describe.each(endpoints)('%s', (_name, handler, okStatus) => {
  const send = vi.spyOn(S3Client.prototype, 'send');
  const call = (signature: unknown) => {
    dynamo.listVersionFiles.mockResolvedValue([file(signature)]);
    return handler(event, {} as Context);
  };

  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'fr-par');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'x');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'y');
    dynamo.getApplication.mockResolvedValue({ applicationId: 'app' });
    dynamo.getVersion.mockResolvedValue({ isActive: true, isEnabled: true });
    dynamo.getGlobalShareToken.mockResolvedValue({
      applicationId: 'app',
      version: '1.0.0',
      customerId: 'c',
      tablePrefix: 'p',
      s3Prefix: 's',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    send.mockReset();
  });

  test('serves a file that is still the checked one', async () => {
    send.mockResolvedValue({ ETag: '"one"' } as never);
    expect((await call(checked)).statusCode).toBe(okStatus);
    expect(dynamo.recordDownload).toHaveBeenCalledOnce();
  });

  test('refuses a replaced file and does not count a download', async () => {
    send.mockResolvedValue({ ETag: '"two"' } as never);
    const res = await call(checked);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('FILE_CHANGED');
    expect(dynamo.recordDownload).not.toHaveBeenCalled();
  });

  test('refuses a file that is gone from storage', async () => {
    send.mockRejectedValue(Object.assign(new Error('gone'), { name: 'NotFound' }) as never);
    expect((await call(checked)).statusCode).toBe(409);
  });

  test('serves nothing when storage cannot be asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    send.mockRejectedValue(new Error('timeout') as never);
    expect((await call(checked)).statusCode).toBe(500);
  });

  test.each([undefined, null, { status: 'missing' }])('serves a file without a recorded check: %j', async (signature) => {
    expect((await call(signature)).statusCode).toBe(okStatus);
    expect(send).not.toHaveBeenCalled();
  });
});
