import crypto from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import { API_KEY_MAX_DAYS, API_KEY_WRITE_PERMISSIONS, ApiKey, ApiKeyPermission, ApiKeyView, CreateApiKeyBody, CreateApiKeyResult } from '@mosaiq/nsm-common/types';
import { OpType } from '@mosaiq/nsm-common/clusterOps';
import { deleteApiKeysForProjectModel, getApiKeyByHashModel, getApiKeyByIdModel, getApiKeysByProjectModel, touchApiKeyModel } from '@/persistence/apiKeyPersistence';
import { cluster } from '@/cluster/node';
import { areaLog } from '@/utils/log';

const apiKeyLog = areaLog('apikeys');

const ALL_PERMISSIONS = new Set<ApiKeyPermission>(Object.values(ApiKeyPermission));

const hashKey = (raw: string): string => crypto.createHash('sha256').update(raw).digest('hex');

const toView = (key: ApiKey): ApiKeyView => {
    const { hashedKey: _omit, ...view } = key;
    return view;
};

export const listApiKeys = async (projectId: string): Promise<ApiKeyView[]> => {
    return (await getApiKeysByProjectModel(projectId)).map(toView);
};

export const createApiKey = async (projectId: string, body: CreateApiKeyBody, actor: string): Promise<CreateApiKeyResult> => {
    const name = body.name?.trim();
    if (!name) throw new Error('A name is required');
    const permissions = (body.permissions || []).filter((p) => ALL_PERMISSIONS.has(p));
    if (!permissions.length) throw new Error('At least one permission is required');

    const days = body.expiresInDays;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > API_KEY_MAX_DAYS)) throw new Error(`Expiry must be 1 to ${API_KEY_MAX_DAYS} days`);
    if (days === undefined && permissions.some((p) => API_KEY_WRITE_PERMISSIONS.includes(p))) throw new Error('A key that can configure or deploy must expire');

    // Key format: nsm_<prefix>_<secret>. The prefix is stored for display; only the SHA-256 hash of
    // the whole key is persisted.
    const prefix = crypto.randomBytes(4).toString('hex');
    const secretPart = crypto.randomBytes(24).toString('hex');
    const rawKey = `nsm_${prefix}_${secretPart}`;

    const apiKey: ApiKey = {
        id: crypto.randomUUID(),
        projectId,
        name,
        prefix,
        hashedKey: hashKey(rawKey),
        permissions,
        createdBy: actor,
        createdAt: Date.now(),
        expiresAt: days === undefined ? undefined : Date.now() + days * 24 * 60 * 60 * 1000,
    };
    await cluster.propose({ type: OpType.UPSERT_API_KEY, apiKey });
    apiKeyLog.info({ action: 'api_key_created', projectId, apiKeyId: apiKey.id, permissions }, `API key created for ${projectId}`);
    return { key: toView(apiKey), secret: rawKey };
};

export const revokeApiKey = async (projectId: string, apiKeyId: string): Promise<void> => {
    const existing = await getApiKeyByIdModel(apiKeyId);
    if (!existing || existing.projectId !== projectId) return;
    if (existing.revokedAt) return;
    await cluster.propose({ type: OpType.REVOKE_API_KEY, apiKeyId, revokedAt: Date.now() });
    apiKeyLog.info({ action: 'api_key_revoked', projectId, apiKeyId }, `API key ${apiKeyId} revoked`);
};

// Extract the raw key from either `Authorization: Bearer <key>` or the `x-nsm-api-key` header.
export const extractApiKey = (headers: IncomingHttpHeaders): string => {
    if (headers.authorization) return headers.authorization.replace(/^Bearer\s+/i, '').trim();
    const alt = headers['x-nsm-api-key'];
    return typeof alt === 'string' ? alt.trim() : '';
};

// Authenticate a raw API key: returns the project it is scoped to and its granted permissions, or
// null when the key is unknown, revoked or expired. Updates lastUsedAt as a side effect (best-effort).
export const authenticateApiKey = async (rawKey: string): Promise<{ apiKeyId: string; projectId: string; permissions: ApiKeyPermission[]; createdBy: string } | null> => {
    if (!rawKey || !rawKey.startsWith('nsm_')) return null;
    const key = await getApiKeyByHashModel(hashKey(rawKey));
    if (!key || key.revokedAt) return null;
    if (key.expiresAt && key.expiresAt <= Date.now()) return null;
    void touchApiKeyModel(key.id, Date.now()).catch(() => {});
    return { apiKeyId: key.id, projectId: key.projectId, permissions: key.permissions, createdBy: key.createdBy };
};

export const clearProjectApiKeys = async (projectId: string): Promise<void> => {
    await deleteApiKeysForProjectModel(projectId);
};
