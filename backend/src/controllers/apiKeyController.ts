import crypto from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import { API_KEY_MAX_DAYS, API_KEY_WRITE_PERMISSIONS, ApiKey, ApiKeyPermission, ApiKeyScope, ApiKeyView, CreateApiKeyBody, CreateApiKeyResult } from '@mosaiq/nsm-common/types';
import { OpType } from '@mosaiq/nsm-common/clusterOps';
import { deleteApiKeysForProjectModel, getApiKeyByHashModel, getApiKeyByIdModel, getApiKeysModel, touchApiKeyModel } from '@/persistence/apiKeyPersistence';
import { cluster } from '@/cluster/node';
import { areaLog } from '@/utils/log';

const apiKeyLog = areaLog('apikeys');

const ALL_PERMISSIONS = new Set<ApiKeyPermission>(Object.values(ApiKeyPermission));

const hashKey = (raw: string): string => crypto.createHash('sha256').update(raw).digest('hex');

const toView = (key: ApiKey): ApiKeyView => {
    const { hashedKey: _omit, ...view } = key;
    return view;
};

// What a key belongs to. Keys are listed, made and revoked from the page of the thing that owns them.
export type KeyOwner = Pick<ApiKey, 'scope' | 'projectId' | 'teamId'>;
export const projectKeys = (projectId: string): KeyOwner => ({ scope: ApiKeyScope.PROJECT, projectId, teamId: '' });
export const teamKeys = (teamId: string): KeyOwner => ({ scope: ApiKeyScope.TEAM, projectId: '', teamId });
export const adminKeys: KeyOwner = { scope: ApiKeyScope.ADMIN, projectId: '', teamId: '' };

export const listApiKeys = async (owner: KeyOwner): Promise<ApiKeyView[]> => {
    return (await getApiKeysModel(owner)).map(toView);
};

export const createApiKey = async (owner: KeyOwner, body: CreateApiKeyBody, actor: string): Promise<CreateApiKeyResult> => {
    const name = body.name?.trim();
    if (!name) throw new Error('A name is required');
    const permissions = (body.permissions || []).filter((p) => ALL_PERMISSIONS.has(p));
    if (!permissions.length) throw new Error('At least one permission is required');

    const days = body.expiresInDays;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > API_KEY_MAX_DAYS)) throw new Error(`Expiry must be 1 to ${API_KEY_MAX_DAYS} days`);
    if (days === undefined && owner.scope !== ApiKeyScope.PROJECT) throw new Error('A team or admin key must expire');
    if (days === undefined && permissions.some((p) => API_KEY_WRITE_PERMISSIONS.includes(p))) throw new Error('A key that can change something must expire');

    // Key format: nsm_<prefix>_<secret>. The prefix is stored for display; only the SHA-256 hash of
    // the whole key is persisted.
    const prefix = crypto.randomBytes(4).toString('hex');
    const secretPart = crypto.randomBytes(24).toString('hex');
    const rawKey = `nsm_${prefix}_${secretPart}`;

    const apiKey: ApiKey = {
        id: crypto.randomUUID(),
        ...owner,
        name,
        prefix,
        hashedKey: hashKey(rawKey),
        permissions,
        createdBy: actor,
        createdAt: Date.now(),
        expiresAt: days === undefined ? undefined : Date.now() + days * 24 * 60 * 60 * 1000,
    };
    await cluster.propose({ type: OpType.UPSERT_API_KEY, apiKey });
    apiKeyLog.info({ action: 'api_key_created', ...owner, apiKeyId: apiKey.id, permissions, createdBy: actor }, `${owner.scope} API key created by ${actor}`);
    return { key: toView(apiKey), secret: rawKey };
};

export const revokeApiKey = async (owner: KeyOwner, apiKeyId: string): Promise<void> => {
    const existing = await getApiKeyByIdModel(apiKeyId);
    if (!existing || existing.scope !== owner.scope || existing.projectId !== owner.projectId || existing.teamId !== owner.teamId) return;
    if (existing.revokedAt) return;
    await cluster.propose({ type: OpType.REVOKE_API_KEY, apiKeyId, revokedAt: Date.now() });
    apiKeyLog.info({ action: 'api_key_revoked', ...owner, apiKeyId }, `API key ${apiKeyId} revoked`);
};

// Extract the raw key from either `Authorization: Bearer <key>` or the `x-nsm-api-key` header.
export const extractApiKey = (headers: IncomingHttpHeaders): string => {
    if (headers.authorization) return headers.authorization.replace(/^Bearer\s+/i, '').trim();
    const alt = headers['x-nsm-api-key'];
    return typeof alt === 'string' ? alt.trim() : '';
};

// Authenticate a raw API key: returns what it reaches and its granted permissions, or
// null when the key is unknown, revoked or expired. Updates lastUsedAt as a side effect (best-effort).
export const authenticateApiKey = async (rawKey: string): Promise<ApiKeyView | null> => {
    if (!rawKey || !rawKey.startsWith('nsm_')) return null;
    const key = await getApiKeyByHashModel(hashKey(rawKey));
    if (!key || key.revokedAt) return null;
    if (key.expiresAt && key.expiresAt <= Date.now()) return null;
    void touchApiKeyModel(key.id, Date.now()).catch(() => {});
    return toView(key);
};

export const clearProjectApiKeys = async (projectId: string): Promise<void> => {
    await deleteApiKeysForProjectModel(projectId);
};
