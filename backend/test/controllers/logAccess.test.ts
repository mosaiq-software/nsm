import { describe, it, expect, beforeAll, beforeEach, vi, Mock } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { Capability, DeploymentState, DockerStatus, Project } from '@mosaiq/nsm-common/types';

// Two teams, one signed-in user who can only see logs on "mine". Real routes, checks and database.
vi.mock('@/controllers/observabilityController', async (original) => ({
    ...(await original<object>()),
    queryLogs: vi.fn(async () => ({ lines: [] })),
    queryMetric: vi.fn(async () => ({ series: [] })),
    queryNsmLogs: vi.fn(async () => ({ lines: [] })),
    queryStructuredLogs: vi.fn(async () => ({ entries: [] })),
    queryLogFacets: vi.fn(async () => ({ facets: [], total: 0 })),
}));
vi.mock('@/utils/githubApp', async (original) => ({
    ...(await original<object>()),
    listInstallationOwners: vi.fn(async () => [
        { id: '1', login: 'matt', type: 'User' },
        { id: '2', login: 'other', type: 'User' },
        { id: '3', login: 'org', type: 'Organization' },
    ]),
    listOrgMembers: vi.fn(async () => [{ id: '10', login: 'matt' }]),
    listOrgOwners: vi.fn(async () => []),
}));
vi.mock('@/config', async (original) => ({ ...(await original<object>()), isGithubAppConfigured: () => true }));

import { initApp } from '@/app';
import { proposeProjectUpsert } from '@/controllers/projectController';
import * as obs from '@/controllers/observabilityController';
import { createProjectInstanceModel } from '@/persistence/projectInstancePersistence';
import { createServiceInstanceModel } from '@/persistence/serviceInstancePersistence';
import { createUserModel } from '@/persistence/userPersistence';
import { upsertTeamConfigModel } from '@/persistence/teamConfigPersistence';
import { resetDb } from '../helpers/db';

let app: Express;
const all = [obs.queryLogs, obs.queryMetric, obs.queryNsmLogs, obs.queryStructuredLogs, obs.queryLogFacets] as unknown as Mock[];
const get = (path: string) => request(app).get(path).set('authorization', 'Bearer tok');
const post = (path: string, selector: object) => request(app).post(path).set('authorization', 'Bearer tok').send({ selector, startNs: '0', endNs: '9', fields: ['serviceName'] });

beforeAll(async () => {
    app = await initApp();
});
beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_GITHUB_OAUTH_DEFAULT_USER', 'boss');
    await resetDb();
    for (const [name, githubId, authToken] of [['matt', '10', 'tok'], ['boss', '99', 'admin']]) await createUserModel({ name, githubId, authToken, avatarUrl: '', created: 0, signedIn: true });
    await upsertTeamConfigModel({ ownerId: '3', login: 'org', type: 'ORGANIZATION', defaultCapabilities: [Capability.VIEW] } as any);
    for (const [id, repoOwner] of [['mine', 'matt'], ['theirs', 'other'], ['viewonly', 'org']]) {
        await proposeProjectUpsert({ id, repoOwner, repoName: id, state: DeploymentState.READY, nginxConfig: { servers: [] }, dockerCompose: { services: {} }, services: [] } as unknown as Project);
        await createProjectInstanceModel({ id: `${id}-i`, projectId: id, workerNodeId: 'n', state: DeploymentState.DEPLOYED, created: 1, lastUpdated: 1, active: true, directories: {} });
        await createServiceInstanceModel({ instanceId: `${id}-s`, projectInstanceId: `${id}-i`, serviceName: 'web', actualContainerState: DockerStatus.UNKNOWN, expectedContainerState: DockerStatus.UNKNOWN, containerLogs: '', created: 1, lastUpdated: 1 } as any);
    }
});

const selectors = (id: string) => [{ projectId: id }, { projectInstanceId: `${id}-i` }, { serviceInstanceId: `${id}-s` }];
const everyRoute = (selector: object) => {
    const q = new URLSearchParams(selector as Record<string, string>);
    return [() => get(`/observability/logs?${q}&start=0&end=9`), () => get(`/observability/metrics?${q}&metric=cpu&start=0&end=9`), () => post('/observability/query', selector), () => post('/observability/facets', selector)];
};

describe('log access', () => {
    it('works on your own project, however it is picked', async () => {
        for (const s of selectors('mine')) for (const run of everyRoute(s)) expect((await run()).status, JSON.stringify(s)).toBe(200);
    });
    it("is refused on another team's project, and on one where you can only view", async () => {
        for (const id of ['theirs', 'viewonly']) for (const s of selectors(id)) for (const run of everyRoute(s)) expect((await run()).status, JSON.stringify(s)).toBe(403);
        for (const q of all) expect(q).not.toHaveBeenCalled();
    });
    it("can't be smuggled past by mixing your project with another's", async () => {
        for (const s of [{ projectId: 'mine', serviceInstanceId: 'theirs-s' }, { projectId: 'mine', projectInstanceId: 'theirs-i' }]) for (const run of everyRoute(s)) expect((await run()).status).toBe(403);
        expect((await get('/observability/metrics?metric=storage&projectId=theirs&projectInstanceId=mine-i&start=0&end=9')).status).toBe(403);
        await post('/observability/query', { projectId: 'theirs', projectInstanceId: 'mine-i' });
        expect((obs.queryStructuredLogs as unknown as Mock).mock.calls[0][0].selector).toEqual({ projectInstanceId: 'mine-i' });
    });
    it('answers unknown IDs and empty selectors without querying', async () => {
        expect((await post('/observability/query', { projectId: 'x"} or {a="' })).status).toBe(404);
        expect((await post('/observability/query', { serviceInstanceId: 'nope' })).status).toBe(404);
        expect((await post('/observability/query', {})).status).toBe(400);
        for (const q of all) expect(q).not.toHaveBeenCalled();
    });
    it("keeps NSM's own logs for admins", async () => {
        expect((await get('/observability/nsm-logs?start=0&end=9')).status).toBe(403);
        for (const path of ['query', 'facets']) expect((await post(`/observability/${path}`, { source: 'nsmd', projectId: 'mine' })).status).toBe(403);
        const admin = { authorization: 'Bearer admin' };
        expect((await request(app).get('/observability/nsm-logs?start=0&end=9').set(admin)).status).toBe(200);
        expect((await request(app).post('/observability/query').set(admin).send({ selector: { source: 'nsmd' }, startNs: '0', endNs: '9' })).status).toBe(200);
        expect((await request(app).post('/observability/query').set(admin).send({ selector: { projectId: 'theirs' }, startNs: '0', endNs: '9' })).status).toBe(200);
    });
});
