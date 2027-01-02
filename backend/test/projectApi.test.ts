import { describe, it, expect, beforeAll, beforeEach, vi, Mock } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { ApiKeyPermission, Capability, CreateApiKeyBody, DeploymentState, Project } from '@mosaiq/nsm-common/types';

// The real database, key, project and secret code run here. Only GitHub, Loki and the queue are faked.
vi.mock('@/controllers/authz', async (original) => ({ ...(await original<object>()), getEffectiveCapabilitiesForProject: vi.fn(), isOwnerInstalled: vi.fn(async () => true) }));
vi.mock('@/controllers/deployQueue', async (original) => ({ ...(await original<object>()), enqueueDeploy: vi.fn(async () => 'd-new') }));
vi.mock('@/controllers/deployController', async (original) => ({ ...(await original<object>()), cancelDeploy: vi.fn() }));
vi.mock('@/controllers/observabilityController', async (original) => ({ ...(await original<object>()), queryStructuredLogs: vi.fn() }));
vi.mock('@/controllers/domainsController', async (original) => ({ ...(await original<object>()), listProjectDomains: vi.fn(async () => []) }));

import { initApp } from '@/app';
import { cluster } from '@/cluster/node';
import { OpType } from '@mosaiq/nsm-common/clusterOps';
import { createApiKey as createKey, projectKeys, revokeApiKey } from '@/controllers/apiKeyController';
import { getEffectiveCapabilitiesForProject } from '@/controllers/authz';
import { cancelDeploy } from '@/controllers/deployController';
import { enqueueDeploy } from '@/controllers/deployQueue';
import { listProjectDomains } from '@/controllers/domainsController';
import { getProject, proposeProjectUpsert } from '@/controllers/projectController';
import { queryStructuredLogs } from '@/controllers/observabilityController';
import { getDotenvForProject } from '@/controllers/secretController';
import { buildNginxConfigForProject } from '@/utils/nginxUtils';
import { appendToDeploymentLog, createProjectInstanceModel } from '@/persistence/projectInstancePersistence';
import { createUserModel } from '@/persistence/userPersistence';
import { upsertNodeModel } from '@/persistence/nodePersistence';
import { resetDb } from './helpers/db';

const createApiKey = (id: string, body: CreateApiKeyBody, by: string) => createKey(projectKeys(id), body, by);
const caps = getEffectiveCapabilitiesForProject as unknown as Mock;
const { READ, CONFIGURE, DEPLOY, GET_STATUS } = ApiKeyPermission;
const SECRET = 'super-secret-token';
let app: Express;
let key: string;

const newProject = (id: string, more: Partial<Project> = {}) =>
    proposeProjectUpsert({ id, repoOwner: 'o', repoName: id, repoBranch: 'main', state: DeploymentState.READY, nginxConfig: { servers: [] }, dockerCompose: { services: {} }, services: [], ...more } as Project);
const env = (projectId: string, names: string[]) => cluster.propose({ type: OpType.SET_PROJECT_SECRETS, projectId, secrets: names.map((secretName) => ({ projectId, secretName, secretValue: '', secretPlaceholder: '', variable: false })) });
const makeKey = async (permissions: ApiKeyPermission[], projectId = 'p1', expiresInDays: number | undefined = 7) => (await createApiKey(projectId, { name: 'k', permissions, expiresInDays }, 'matt')).secret;
const call = (method: 'get' | 'put' | 'post', path: string, body?: object, k = key) => request(app)[method](`/api/v1${path}`).set('authorization', `Bearer ${k}`).send(body);
const routes = [{ path: '/', type: 'proxy', readinessPath: '/healthz' }];
const instance = async (id: string, state: DeploymentState, projectId = 'p1', log = '') => {
    await createProjectInstanceModel({ id, projectId, workerNodeId: 'n1', state, created: Date.now(), lastUpdated: Date.now(), active: true, directories: {} });
    await appendToDeploymentLog(id, log);
};

beforeAll(async () => {
    app = await initApp();
});
beforeEach(async () => {
    vi.clearAllMocks();
    await resetDb();
    caps.mockResolvedValue([Capability.VIEW, Capability.CONFIGURE, Capability.DEPLOY]);
    (listProjectDomains as unknown as Mock).mockResolvedValue([]);
    await createUserModel({ name: 'matt', githubId: '1', avatarUrl: '', authToken: 't', created: 0, signedIn: true });
    await upsertNodeModel({ nodeId: 'n1', address: '127.0.0.1', apiPort: 1, lastSeen: 0, isLeader: true } as any);
    await newProject('p1');
    await newProject('p2');
    await env('p1', ['TOKEN', 'API_PORT', 'PUBLIC_URL', 'VOLUME_PATH']);
    key = await makeKey([READ, CONFIGURE, DEPLOY]);
});

describe('keys', () => {
    it('must expire when they can change something', async () => {
        await expect(createApiKey('p1', { name: 'k', permissions: [DEPLOY] }, 'matt')).rejects.toThrow(/must expire/);
        await expect(createApiKey('p1', { name: 'k', permissions: [DEPLOY], expiresInDays: 91 }, 'matt')).rejects.toThrow(/1 to 90/);
        expect((await createApiKey('p1', { name: 'k', permissions: [GET_STATUS] }, 'matt')).key.expiresAt).toBeUndefined();
    });
    it('stop working once expired or revoked', async () => {
        expect((await call('get', '/project')).status).toBe(200);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86_400_000);
        expect((await call('get', '/project')).status).toBe(401);
        vi.restoreAllMocks();
        caps.mockResolvedValue([Capability.VIEW]);
        const made = await createApiKey('p1', { name: 'x', permissions: [READ] }, 'matt');
        await revokeApiKey(projectKeys('p1'), made.key.id);
        expect((await call('get', '/project', undefined, made.secret)).status).toBe(401);
        expect((await call('get', '/project', undefined, 'nsm_nope')).status).toBe(401);
    });
    it('each permission opens only its own calls', async () => {
        const calls: ['get' | 'put' | 'post', string, ApiKeyPermission][] = [
            ['get', '/project', READ],
            ['get', '/deploys', READ],
            ['get', '/logs', READ],
            ['post', '/project/sync', CONFIGURE],
            ['put', '/project/env', CONFIGURE],
            ['put', '/project/domains/a.example.com', CONFIGURE],
            ['put', '/project/node', CONFIGURE],
            ['post', '/deploys', DEPLOY],
            ['post', '/deploys/cancel', DEPLOY],
        ];
        for (const only of [GET_STATUS, READ, CONFIGURE, DEPLOY]) {
            const k = await makeKey([only]);
            for (const [method, path, needs] of calls) if (needs !== only) expect((await call(method, path, {}, k)).status, `${only} ${path}`).toBe(403);
        }
        expect(enqueueDeploy).not.toHaveBeenCalled();
    });
    it('stop working when their creator loses access', async () => {
        caps.mockResolvedValue([Capability.VIEW]);
        expect((await call('get', '/project')).status).toBe(200);
        expect((await call('post', '/deploys')).status).toBe(403);
        // Seeing logs takes "Deploy & logs", the same as in the dashboard.
        expect((await call('get', '/logs')).status).toBe(403);
        expect((await call('get', '/deploys/x')).status).toBe(403);
    });
});

describe('configuring', () => {
    it('sets up a project that then renders a correct .env and nginx config', async () => {
        expect((await call('put', '/project/node', { nodeId: 'n1' })).body.node).toBe('n1');
        expect((await call('put', '/project/domains/Cambot.example.com', { routes })).status).toBe(200);
        const res = await call('put', '/project/env', {
            values: { TOKEN: SECRET, VOLUME_PATH: { from: 'volume' }, API_PORT: { from: 'port', domain: 'cambot.example.com', path: '/' }, PUBLIC_URL: { from: 'url', domain: 'cambot.example.com' } },
        });
        expect(res.body).toEqual({ set: ['TOKEN', 'VOLUME_PATH', 'API_PORT', 'PUBLIC_URL'] });

        const project = (await getProject('p1'))!;
        const location = project.nginxConfig!.servers[0].locations[0];
        const dotenv = await getDotenvForProject(project, [{ proxyLocationId: location.locationId, port: 4242 } as any], { 'p1._._.Volume': { fullPath: '/data/p1' } });
        expect(dotenv.split('\n').sort()).toEqual(['API_PORT=4242', 'PUBLIC_URL=https://cambot.example.com', `TOKEN=${SECRET}`, 'VOLUME_PATH=/data/p1']);
        expect(buildNginxConfigForProject(project)).toContain('server_name cambot.example.com;');

        const seen = await call('get', '/project');
        expect(seen.body.missingEnv).toEqual([]);
        expect(JSON.stringify(seen.body)).not.toContain(SECRET);
        expect(seen.body.env.find((e: any) => e.name === 'API_PORT').link).toEqual({ from: 'port', domain: 'cambot.example.com', path: '/' });

        // Changing a route keeps the variables that point at it.
        await call('put', '/project/domains/cambot.example.com', { routes: [{ ...routes[0], timeout: 60 }] });
        expect((await getProject('p1'))!.nginxConfig!.servers[0].locations[0].locationId).toBe(location.locationId);
    });
    it('refuses anything that could add lines or config', async () => {
        for (const v of ['a\nEVIL=1', 'a\r', 'a\u0000', 5, null, [], { from: 'constructor' }, { from: 'port', domain: 'nope.com' }]) expect((await call('put', '/project/env', { values: { TOKEN: v } })).status, JSON.stringify(v)).toBe(400);
        for (const d of ['a.com;', 'a.com%20b.com', 'localhost', '*.a.com', '1.2.3.4', 'a..com', '-a.com', 'a.com%0Ab']) expect((await call('put', `/project/domains/${d}`, { routes })).status, d).toBe(400);
        const badRoutes = [{ path: '/ {', type: 'proxy' }, { path: '/a;b', type: 'proxy' }, { path: '/', type: 'custom', content: 'return 200;' }, { path: '/', type: 'redirect', target: 'https://a.com; }' }, { path: '/', type: 'redirect', target: 'https://a.com/$host' }, { path: '/', type: 'proxy', timeout: '1; }' }, { path: '/', type: 'proxy', maxClientBodySizeMb: '1;' }, { path: '/', type: 'proxy', readinessPath: '/x y' }];
        for (const r of badRoutes) expect((await call('put', '/project/domains/a.example.com', { routes: [r] })).status, JSON.stringify(r)).toBe(400);
        expect((await getProject('p1'))!.nginxConfig!.servers).toEqual([]);
    });
    it('sets nothing when one value is bad', async () => {
        expect((await call('put', '/project/env', { values: { TOKEN: 'fine', UNKNOWN: 'x' } })).status).toBe(400);
        expect((await call('get', '/project')).body.missingEnv).toContain('TOKEN');
    });
    it("can't take a domain that's in use or isn't the team's, or move a project", async () => {
        await newProject('p2', { nginxConfig: { servers: [{ serverId: 's', domain: 'used.example.com', wildcardSubdomain: true, locations: [] }] } });
        expect((await call('put', '/project/domains/used.example.com', { routes })).status).toBe(409);
        expect((await call('put', '/project/domains/sub.used.example.com', { routes })).status).toBe(409);
        (listProjectDomains as unknown as Mock).mockResolvedValue(['mine.com']);
        expect((await call('put', '/project/domains/notmine.com', { routes })).status).toBe(403);
        expect((await call('put', '/project/domains/a.mine.com', { routes })).status).toBe(200);
        await upsertNodeModel({ nodeId: 'n2', address: '127.0.0.2', apiPort: 1, lastSeen: 0, isLeader: false } as any);
        await call('put', '/project/node', { nodeId: 'n1' });
        expect((await call('put', '/project/node', { nodeId: 'n2' })).status).toBe(409);
        expect((await call('put', '/project/node', { nodeId: 'ghost' })).status).toBe(400);
    });
    it('leaves custom nginx config to the dashboard', async () => {
        await newProject('p1', { nginxConfig: { servers: [{ serverId: 's', domain: 'c.example.com', wildcardSubdomain: false, locations: [{ locationId: 'l', type: 'custom', path: '/', content: 'x' } as any] }] } });
        expect((await call('put', '/project/domains/c.example.com', { routes })).status).toBe(409);
    });
});

describe('deploying', () => {
    it('needs a node, then queues', async () => {
        expect((await call('post', '/deploys')).status).toBe(409);
        await call('put', '/project/node', { nodeId: 'n1' });
        expect((await call('post', '/deploys')).body).toEqual({ deployId: 'd-new' });
        expect(enqueueDeploy).toHaveBeenCalledWith('p1');
    });
    it('never cancels a live project', async () => {
        await instance('d1', DeploymentState.DEPLOYED);
        expect((await call('post', '/deploys/cancel')).body).toEqual({ cancelled: false });
        expect(cancelDeploy).not.toHaveBeenCalled();
        await new Promise((r) => setTimeout(r, 5));
        await instance('d2', DeploymentState.DEPLOYING);
        expect((await call('post', '/deploys/cancel')).body).toEqual({ cancelled: true });
        expect(cancelDeploy).toHaveBeenCalledWith('p1');
    });
    it('reads its own logs, in pieces, with secrets hidden', async () => {
        await call('put', '/project/env', { values: { TOKEN: SECRET } });
        await instance('d1', DeploymentState.FAILED, 'p1', `building\ntoken=${SECRET}\n`);
        await instance('other', DeploymentState.FAILED, 'p2', 'private');
        const first = (await call('get', '/deploys/d1')).body;
        expect(first).toMatchObject({ state: 'failed', finished: true, log: 'building\ntoken=[TOKEN]\n' });
        expect((await call('get', `/deploys/d1?after=${first.next}`)).body.log).toBe('');
        expect((await call('get', '/deploys/other')).status).toBe(404);

        (queryStructuredLogs as unknown as Mock).mockResolvedValue({ entries: [{ ts: '2', line: `auth ${SECRET}`, labels: { serviceName: 'api' } }, { ts: '1', line: 'up', labels: {} }] });
        expect((await call('get', '/logs?minutes=2.5')).body.map((l: any) => l.line)).toEqual(['up', 'auth [TOKEN]']);
        expect((queryStructuredLogs as unknown as Mock).mock.calls[0][0]).toMatchObject({ selector: { projectId: 'p1' }, startNs: expect.stringMatching(/^\d+$/) });
        expect((await call('get', '/logs?search=super-sec')).body).toEqual([]);
    });
    it('slows down a runaway loop', async () => {
        let last = 0;
        for (let i = 0; i < 31; i++) last = (await call('post', '/deploys/cancel')).status;
        expect(last).toBe(429);
    });
});
