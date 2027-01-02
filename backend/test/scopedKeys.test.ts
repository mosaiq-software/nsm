import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, Mock } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { ApiKeyPermission, ApiKeyScope, Capability, DeploymentState, Project, TeamType } from '@mosaiq/nsm-common/types';

// Permissions, teams and keys are the real code. Only GitHub, the registrar and the machines are faked.
vi.mock('@/config', async (original) => ({ ...(await original<object>()), isGithubAppConfigured: () => true }));
vi.mock('@/utils/githubApp', async (original) => ({ ...(await original<object>()), listInstallationOwners: vi.fn(), listOrgMembers: vi.fn(), listOrgOwners: vi.fn() }));
vi.mock('@/utils/repositoryUtils', async (original) => ({ ...(await original<object>()), getRepoData: vi.fn() }));
vi.mock('@/controllers/deployQueue', async (original) => ({ ...(await original<object>()), enqueueDeploy: vi.fn(async () => 'd-new') }));
vi.mock('@/controllers/deployController', async (original) => ({ ...(await original<object>()), teardownProject: vi.fn(), teardownProjectOnAssignedNode: vi.fn(), purgeProjectOnAssignedNode: vi.fn() }));
vi.mock('@/controllers/domainsController', async (original) => ({ ...(await original<object>()), requireTeamZoneProvider: vi.fn(), listProjectDomains: vi.fn(async () => []) }));
vi.mock('@/controllers/dnsController', async (original) => ({ ...(await original<object>()), listTeamDomains: vi.fn(async () => []), listRecords: vi.fn(async () => [{ id: 'r1' }]), createRecord: vi.fn(async () => ({ id: 'r2' })), updateRecord: vi.fn(async () => ({ id: 'r1' })), deleteRecord: vi.fn() }));

import { initApp } from '@/app';
import { cluster } from '@/cluster/node';
import { OpType } from '@mosaiq/nsm-common/clusterOps';
import { adminKeys, createApiKey, KeyOwner, projectKeys, teamKeys } from '@/controllers/apiKeyController';
import { createRecord, deleteRecord } from '@/controllers/dnsController';
import { requireTeamZoneProvider } from '@/controllers/domainsController';
import { enqueueDeploy } from '@/controllers/deployQueue';
import { purgeProjectOnAssignedNode } from '@/controllers/deployController';
import { getProject, proposeProjectUpsert } from '@/controllers/projectController';
import { createUserModel } from '@/persistence/userPersistence';
import { upsertNodeModel } from '@/persistence/nodePersistence';
import { listInstallationOwners, listOrgMembers, listOrgOwners } from '@/utils/githubApp';
import { getRepoData } from '@/utils/repositoryUtils';
import { resetDb } from './helpers/db';

const { READ, CONFIGURE, DEPLOY, MANAGE, GET_STATUS } = ApiKeyPermission;
const ALL = [GET_STATUS, READ, CONFIGURE, DEPLOY, MANAGE];
const was = process.env.VITE_GITHUB_OAUTH_DEFAULT_USER;
let app: Express;

// boss runs NSM. ann owns team red, bob owns team blue, and mia is an ordinary member of red.
const makeKey = async (owner: KeyOwner, by: string, permissions = ALL) => (await createApiKey(owner, { name: 'k', permissions, expiresInDays: 7 }, by)).secret;
type Method = 'get' | 'put' | 'post' | 'delete';
const call = (key: string, method: Method, path: string, body?: object) => request(app)[method](`/api/v1${path}`).set('authorization', `Bearer ${key}`).send(body);
const dash = (who: string, method: 'get' | 'post', path: string, body?: object) => request(app)[method](path).set('authorization', `Bearer token-${who}`).send(body);
const project = (id: string, repoOwner: string, more: Partial<Project> = {}) =>
    proposeProjectUpsert({ id, repoOwner, repoName: id, repoBranch: 'main', state: DeploymentState.READY, nginxConfig: { servers: [] }, dockerCompose: { services: {} }, services: [], workerNodeId: 'n1', ...more } as Project);

beforeAll(async () => {
    process.env.VITE_GITHUB_OAUTH_DEFAULT_USER = 'boss';
    (listInstallationOwners as Mock).mockResolvedValue([{ id: '10', login: 'red', type: 'Organization' }, { id: '20', login: 'blue', type: 'Organization' }]);
    (listOrgMembers as Mock).mockImplementation(async (org: string) => (org === 'red' ? [{ id: '2', login: 'ann' }, { id: '4', login: 'mia' }] : [{ id: '3', login: 'bob' }]));
    (listOrgOwners as Mock).mockImplementation(async (org: string) => (org === 'red' ? [{ id: '2', login: 'ann' }] : [{ id: '3', login: 'bob' }]));
    app = await initApp();
});
afterAll(() => void (process.env.VITE_GITHUB_OAUTH_DEFAULT_USER = was));
beforeEach(async () => {
    for (const f of [createRecord, deleteRecord, enqueueDeploy, purgeProjectOnAssignedNode, requireTeamZoneProvider, getRepoData]) (f as Mock).mockClear();
    (requireTeamZoneProvider as Mock).mockImplementation(async (team: string, zone: string) => {
        if (team !== '10' || zone !== 'z1') throw new Error('no');
        return { provider: {}, zone: { id: 'z1', name: 'red.com' } };
    });
    await resetDb();
    for (const [i, name] of ['boss', 'ann', 'bob', 'mia'].entries()) await createUserModel({ name, githubId: String(i + 1), avatarUrl: '', authToken: `token-${name}`, created: 0, signedIn: true });
    for (const nodeId of ['n1', 'n2']) await upsertNodeModel({ nodeId, address: '127.0.0.1', apiPort: 1, lastSeen: 0, isLeader: nodeId === 'n1' } as any);
    await project('red-a', 'red');
    await project('red-b', 'red');
    await project('blue-a', 'blue');
    await project('lost', 'nobody');
});

const ids = (res: { body: { id: string }[] }) => res.body.map((p) => p.id).sort();

describe('reach', () => {
    it('lists only what each key reaches', async () => {
        expect(ids(await call(await makeKey(adminKeys, 'boss'), 'get', '/projects'))).toEqual(['blue-a', 'red-a', 'red-b']);
        expect(ids(await call(await makeKey(teamKeys('10'), 'ann'), 'get', '/projects'))).toEqual(['red-a', 'red-b']);
        expect(ids(await call(await makeKey(projectKeys('red-a'), 'ann'), 'get', '/projects'))).toEqual(['red-a']);
        // A team key stays inside its team even when an NSM admin made it.
        expect(ids(await call(await makeKey(teamKeys('10'), 'boss'), 'get', '/projects'))).toEqual(['red-a', 'red-b']);
    });
    it('answers every call on another team or project as if it did not exist', async () => {
        const calls: [Method, string, object?][] = [
            ['get', ''],
            ['get', '/status'],
            ['post', '/sync'],
            ['put', '/env', { values: {} }],
            ['put', '/domains/a.example.com', { routes: [{ path: '/', type: 'proxy' }] }],
            ['put', '/node', { nodeId: 'n2', move: true }],
            ['post', '/deploys'],
            ['post', '/deploys/cancel'],
            ['get', '/deploys'],
            ['get', '/deploys/x'],
            ['get', '/logs'],
            ['post', '/offline'],
            ['delete', ''],
        ];
        const team = await makeKey(teamKeys('10'), 'boss');
        const one = await makeKey(projectKeys('red-a'), 'boss');
        for (const [method, path, body] of calls) {
            for (const [key, id] of [[team, 'blue-a'], [team, 'lost'], [team, 'ghost'], [one, 'red-b']]) {
                const res = await call(key, method, `/projects/${id}${path}`, body);
                expect([res.status, res.body.error], `${method} ${id}${path}`).toEqual([404, 'Project not found']);
            }
        }
        expect(enqueueDeploy).not.toHaveBeenCalled();
        expect(await getProject('blue-a')).toBeDefined();
    });
    it('deploys within its reach, and has to name a project', async () => {
        const team = await makeKey(teamKeys('10'), 'ann');
        expect((await call(team, 'post', '/projects/red-b/deploys')).body).toEqual({ deployId: 'd-new' });
        expect(enqueueDeploy).toHaveBeenCalledWith('red-b');
        for (const path of ['/project', '/deploys', '/logs', '/status']) expect((await call(team, 'get', path)).status, path).toBe(400);
        const one = await makeKey(projectKeys('red-a'), 'ann');
        expect((await call(one, 'get', '/project')).body.id).toBe('red-a');
        expect((await call(one, 'get', '/projects/red-a')).body.id).toBe('red-a');
    });
    it('only admin keys see machines, and teams are limited to your own', async () => {
        const admin = await makeKey(adminKeys, 'boss');
        const team = await makeKey(teamKeys('10'), 'ann');
        expect((await call(admin, 'get', '/nodes')).body.map((n: any) => n.id)).toEqual(['n1', 'n2']);
        expect((await call(team, 'get', '/nodes')).status).toBe(403);
        expect((await call(admin, 'get', '/teams')).body.map((t: any) => t.login)).toEqual(['blue', 'red']);
        expect((await call(team, 'get', '/teams')).body.map((t: any) => t.login)).toEqual(['red']);
        expect((await call(await makeKey(projectKeys('red-a'), 'ann'), 'get', '/teams')).body).toEqual([]);
        expect((await call(team, 'get', '/key')).body).toMatchObject({ scope: ApiKeyScope.TEAM, teamId: '10', permissions: ALL });
    });
});

describe('who a key answers to', () => {
    it('stops when its creator stops running the team or NSM', async () => {
        // Made properly, then the person lost the role. mia can't make these in the dashboard.
        for (const key of [await makeKey(adminKeys, 'ann'), await makeKey(teamKeys('10'), 'mia'), await makeKey(teamKeys('20'), 'ann'), await makeKey(adminKeys, 'gone')])
            for (const path of ['/projects', '/key', '/projects/red-a', '/teams']) expect((await call(key, 'get', path)).status).toBe(403);
    });
    it('needs the right permission for each call', async () => {
        const read = await makeKey(adminKeys, 'boss', [READ]);
        for (const [m, p] of [['post', '/projects'], ['delete', '/projects/red-a'], ['post', '/projects/red-a/offline'], ['post', '/projects/red-a/deploys'], ['put', '/projects/red-a/env'], ['post', '/teams/10/domains/z1/records']] as [Method, string][]) expect((await call(read, m, p, {})).status, p).toBe(403);
        const noManage = await makeKey(teamKeys('10'), 'ann', [READ, CONFIGURE, DEPLOY]);
        expect((await call(noManage, 'delete', '/projects/red-a')).status).toBe(403);
        expect((await call(noManage, 'put', '/projects/red-a/node', { nodeId: 'n2', move: true })).status).toBe(409);
    });
    it('can never be used as a dashboard sign-in', async () => {
        const admin = await makeKey(adminKeys, 'boss');
        for (const path of ['/projects', '/admin/api-keys', '/me']) expect((await request(app).get(path).set('authorization', `Bearer ${admin}`)).status).toBe(403);
    });
});

describe('managing keys in the dashboard', () => {
    const body = { name: 'k', permissions: ALL, expiresInDays: 7 };
    it('admin keys are for admins, and team keys for whoever runs the team', async () => {
        const tries: [string, string, number][] = [
            ['boss', '/admin/api-keys', 200],
            ['ann', '/admin/api-keys', 403],
            ['mia', '/admin/api-keys', 403],
            ['boss', '/teams/10/api-keys', 200],
            ['ann', '/teams/10/api-keys', 200],
            ['mia', '/teams/10/api-keys', 403],
            ['bob', '/teams/10/api-keys', 403],
            ['ann', '/teams/20/api-keys', 403],
        ];
        for (const [who, path, want] of tries) {
            expect((await dash(who, 'get', path)).status, `${who} ${path}`).toBe(want);
            expect((await dash(who, 'post', `${path}/create`, body)).status, `${who} ${path} create`).toBe(want);
        }
    });
    it('lists and revokes each kind only from its own page', async () => {
        const made = (await dash('ann', 'post', '/teams/10/api-keys/create', body)).body;
        expect(made.key).toMatchObject({ scope: 'team', teamId: '10', projectId: '', createdBy: 'ann' });
        expect(JSON.stringify(made.key)).not.toContain('hashedKey');
        expect((await dash('boss', 'get', '/admin/api-keys')).body).toEqual([]);
        expect((await dash('boss', 'get', '/project/red-a/api-keys')).body).toEqual([]);
        for (const path of [`/admin/api-keys/${made.key.id}/revoke`, `/teams/20/api-keys/${made.key.id}/revoke`, `/project/red-a/api-keys/${made.key.id}/revoke`]) await dash('boss', 'post', path, {});
        expect((await call(made.secret, 'get', '/projects')).status).toBe(200);
        await dash('ann', 'post', `/teams/10/api-keys/${made.key.id}/revoke`, {});
        expect((await call(made.secret, 'get', '/projects')).status).toBe(401);
    });
    it('wide keys always expire', async () => {
        for (const path of ['/admin/api-keys', '/teams/10/api-keys']) expect((await dash('boss', 'post', `${path}/create`, { name: 'k', permissions: [READ] })).status).toBe(400);
    });
    it("a member can't hand out more than they hold", async () => {
        await cluster.propose({ type: OpType.UPSERT_TEAM_CONFIG, config: { ownerId: '10', login: 'red', type: TeamType.ORGANIZATION, defaultCapabilities: [Capability.VIEW, Capability.CONFIGURE, Capability.DEPLOY] } });
        expect((await dash('mia', 'post', '/project/red-a/api-keys/create', { ...body, permissions: [READ, DEPLOY] })).status).toBe(200);
        expect((await dash('mia', 'post', '/project/red-a/api-keys/create', { ...body, permissions: [MANAGE] })).status).toBe(403);
    });
    it('the command for joining the cluster is for admins only', async () => {
        for (const who of ['ann', 'mia']) expect((await dash(who, 'get', '/cluster/join-info')).status).toBe(403);
        const boss = await dash('boss', 'get', '/cluster/join-info');
        expect([200, 500]).toContain(boss.status); // 500 only where no public address is set
    });
});

describe('creating, moving and deleting', () => {
    const repo = { repo: 'app', branch: 'main' };
    beforeEach(() => void (getRepoData as Mock).mockResolvedValue({ dotenv: 'PORT=\n', compose: { exists: true, contents: 'services: {}', parsed: { services: {} } }, jsEnvVars: [] }));
    it('creates in its own team only', async () => {
        const team = await makeKey(teamKeys('10'), 'ann');
        const made = await call(team, 'post', '/projects', { id: 'new-app', ...repo });
        expect([made.status, made.body.repo]).toEqual([200, 'red/app']);
        expect(JSON.stringify(made.body)).not.toMatch(/deploymentKey/);
        expect((await call(team, 'post', '/projects', { id: 'x', owner: 'blue', ...repo })).status).toBe(403);
        expect((await call(await makeKey(projectKeys('red-a'), 'ann'), 'post', '/projects', { id: 'x', owner: 'red', ...repo })).status).toBe(403);
        const admin = await makeKey(adminKeys, 'boss');
        expect((await call(admin, 'post', '/projects', { id: 'x', ...repo })).status).toBe(403);
        expect((await call(admin, 'post', '/projects', { id: 'x', owner: 'nobody', ...repo })).status).toBe(403);
        expect((await call(admin, 'post', '/projects', { id: 'blue-b', owner: 'blue', ...repo })).status).toBe(200);
    });
    it('never writes over a project, and refuses names that could be paths', async () => {
        const team = await makeKey(teamKeys('10'), 'ann');
        await project('Mixed', 'blue');
        for (const id of ['red-a', 'blue-a', 'mixed']) expect((await call(team, 'post', '/projects', { id, ...repo })).status, id).toBe(409);
        expect((await getProject('blue-a'))!.repoOwner).toBe('blue');
        for (const id of ['../x', 'a/b', 'A', '', '.', '-a', 'a;b', 5]) expect((await call(team, 'post', '/projects', { id, ...repo })).status, String(id)).toBe(400);
        for (const bad of [{ repo: '..' }, { repo: 'a/b' }, { repo: 'a b' }, { repo: 'a', branch: '--upload-pack=x' }, { repo: 'a', branch: 'a..b' }, { repo: 'a', branch: 'a b' }]) expect((await call(team, 'post', '/projects', { id: 'ok', ...bad })).status, JSON.stringify(bad)).toBe(400);
        expect(getRepoData).not.toHaveBeenCalled();
    });
    it("leaves nothing behind when the repo can't be read", async () => {
        (getRepoData as Mock).mockRejectedValue(new Error('no'));
        expect((await call(await makeKey(teamKeys('10'), 'ann'), 'post', '/projects', { id: 'nope', ...repo })).status).toBe(400);
        expect(await getProject('nope')).toBeUndefined();
    });
    it('moves only when asked to', async () => {
        const key = await makeKey(teamKeys('10'), 'ann');
        expect((await call(key, 'put', '/projects/red-a/node', { nodeId: 'n2' })).status).toBe(409);
        expect((await call(key, 'put', '/projects/red-a/node', { nodeId: 'n2', move: true })).body.node).toBe('n2');
    });
    it('deletes one project, and its keys with it', async () => {
        const team = await makeKey(teamKeys('10'), 'ann');
        const own = await makeKey(projectKeys('red-a'), 'ann');
        expect((await call(team, 'delete', '/projects/red-a')).body).toEqual({ deleted: 'red-a' });
        expect((purgeProjectOnAssignedNode as Mock).mock.calls.map((c) => c[0].id)).toEqual(['red-a']);
        expect((await call(own, 'get', '/project')).status).toBe(401);
        expect(ids(await call(team, 'get', '/projects'))).toEqual(['red-b']);
    });
});

describe('DNS', () => {
    const rec = { type: 'A', name: 'app', content: '1.2.3.4' };
    it("edits its own team's records and no others", async () => {
        const team = await makeKey(teamKeys('10'), 'ann');
        expect((await call(team, 'post', '/teams/10/domains/z1/records', rec)).status).toBe(200);
        expect((createRecord as Mock).mock.calls[0][2]).toEqual(rec);
        expect((await call(team, 'delete', '/teams/10/domains/z1/records/r1')).body).toEqual({ deleted: 'r1' });
        expect((await call(team, 'delete', '/teams/10/domains/z1/records/ghost')).status).toBe(404);
        expect((await call(team, 'post', '/teams/10/domains/z9/records', rec)).status).toBe(404);
        expect((await call(team, 'post', '/teams/20/domains/z1/records', rec)).status).toBe(404);
        expect((await call(await makeKey(projectKeys('red-a'), 'ann'), 'get', '/teams/10/domains')).status).toBe(404);
        expect((await call(team, 'post', '/teams/10/domains/z1/records', { ...rec, portReservationId: 'x' })).status).toBe(400);
        expect(createRecord).toHaveBeenCalledTimes(1);
        expect(deleteRecord).toHaveBeenCalledTimes(1);
    });
});
