import express from 'express';
import { ApiKeyPermission, ApiKeyScope, ApiKeyView, Capability, Team, User } from '@mosaiq/nsm-common/types';
import { authenticateApiKey, extractApiKey } from '@/controllers/apiKeyController';
import { canManageTeam, getEffectiveCapabilitiesForProject, getEffectiveCapabilitiesForTeam, isAdminUser, resolveTeamById, resolveTeamByLogin, resolveTeamForProject } from '@/controllers/authz';
import {
    ApiError,
    addDnsRecord,
    addProject,
    changeDnsRecord,
    describeProject,
    getAppLogs,
    getDeploy,
    listDeploys,
    listDnsRecords,
    listDomains,
    removeDnsRecord,
    removeProject,
    setDomain,
    setEnv,
    setNode,
    startDeploy,
    stopDeploy,
    syncProject,
    takeOffline,
} from '@/controllers/projectApiController';
import { getProjectHealthSummary } from '@/controllers/healthController';
import { getRecentIncidents } from '@/controllers/incidentController';
import { listAllTeams } from '@/controllers/teamController';
import { getAllNodesModel } from '@/persistence/nodePersistence';
import { getAllProjectsModel, getProjectByIdModel } from '@/persistence/projectPersistence';
import { getUserByLoginModel } from '@/persistence/userPersistence';
import { cluster } from '@/cluster/node';
import { forwardToLeader } from '@/cluster/leaderClient';
import { areaLog, serializeError } from '@/utils/log';

// The API-key-authenticated API. A key reaches one project, one team's projects, or all of NSM, and
// is never worth more than its creator's own access today.
export const projectApiRouter = express.Router();

const apiLog = areaLog('projectApi');
const { GET_STATUS, READ, CONFIGURE, DEPLOY, MANAGE } = ApiKeyPermission;

// Enough for a person or an agent working by hand, and a brake on a runaway loop.
const CHANGES_PER_MINUTE = 30;
const changes = new Map<string, number[]>();
const tooMany = (apiKeyId: string): boolean => {
    const now = Date.now();
    const recent = (changes.get(apiKeyId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length < CHANGES_PER_MINUTE) recent.push(now);
    else return true;
    changes.set(apiKeyId, recent);
    return false;
};

interface Caller {
    key: ApiKeyView;
    creator: User;
}
const LOST_ACCESS = 'The person who made this key no longer has that access';
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// Who is calling. A team or admin key also needs its creator to still run that team, or NSM.
const identify = async (req: express.Request): Promise<Caller> => {
    const key = await authenticateApiKey(extractApiKey(req.headers));
    if (!key) throw new ApiError(401, 'Invalid, expired or revoked API key');
    const creator = await getUserByLoginModel(key.createdBy);
    if (!creator) throw new ApiError(403, LOST_ACCESS);
    if (key.scope === ApiKeyScope.ADMIN && !(await isAdminUser(creator))) throw new ApiError(403, LOST_ACCESS);
    if (key.scope === ApiKeyScope.TEAM) {
        const team = await resolveTeamById(key.teamId);
        if (!team?.installed || !(await canManageTeam(creator, team))) throw new ApiError(403, LOST_ACCESS);
    }
    return { key, creator };
};

const reachesTeam = (key: ApiKeyView, teamId: string): boolean => key.scope === ApiKeyScope.ADMIN || (key.scope === ApiKeyScope.TEAM && key.teamId === teamId);

const reachesProject = async (key: ApiKeyView, project: { id: string; repoOwner: string }): Promise<boolean> =>
    key.scope === ApiKeyScope.PROJECT ? key.projectId === project.id : reachesTeam(key, (await resolveTeamForProject(project)).ownerId);

const handle =
    (permission: ApiKeyPermission | null, action: string, run: (caller: Caller, req: express.Request) => Promise<unknown>): express.RequestHandler =>
    async (req, res) => {
        if (!cluster.isLeader()) return void forwardToLeader(req, res);
        try {
            const caller = await identify(req);
            const { key } = caller;
            if (permission && !key.permissions.includes(permission)) throw new ApiError(403, `This key doesn't have the ${permission} permission`);
            if (req.method !== 'GET') {
                if (tooMany(key.id)) throw new ApiError(429, 'Too many changes. Wait a minute.');
                apiLog.info({ action, scope: key.scope, params: req.params, projectId: req.params.projectId ?? key.projectId, apiKeyId: key.id, createdBy: key.createdBy }, `${action} by ${key.scope} API key`);
            }
            res.status(200).json(await run(caller, req));
        } catch (e) {
            if (e instanceof ApiError) return void res.status(e.status).json({ error: e.message });
            apiLog.error({ action: `${action}_error`, err: serializeError(e) }, `API ${action} failed`);
            res.status(500).json({ error: 'Something went wrong. The NSM log has the details.' });
        }
    };

// === One project ===
// Every call works at /api/v1/projects/<id>/…. A project key can also leave the project out.

type ProjectRun = (projectId: string, req: express.Request, caller: Caller) => Promise<unknown>;
const onProject = (permission: ApiKeyPermission, action: string, needs: Capability, run: ProjectRun): express.RequestHandler =>
    handle(permission, action, async (caller, req) => {
        const { key, creator } = caller;
        const id = req.params.projectId ? String(req.params.projectId) : key.projectId;
        if (!id) throw new ApiError(400, 'This key reaches more than one project, so name one: /api/v1/projects/<id>/…');
        const project = await getProjectByIdModel(id);
        // The same answer either way, so a key can't be used to find out what else exists.
        if (!project || !(await reachesProject(key, project))) throw new ApiError(404, 'Project not found');
        if (!(await getEffectiveCapabilitiesForProject(creator, project)).includes(needs)) throw new ApiError(403, LOST_ACCESS);
        return run(id, req, caller);
    });

const both = (method: 'get' | 'post' | 'put', short: string, long: string, handler: express.RequestHandler) => {
    projectApiRouter[method](`/api/v1${short}`, handler);
    projectApiRouter[method](`/api/v1/projects/:projectId${long}`, handler);
};

both('get', '/project', '', onProject(READ, 'read_project', Capability.VIEW, (id) => describeProject(id)));
both('post', '/project/sync', '/sync', onProject(CONFIGURE, 'sync_project', Capability.CONFIGURE, (id) => syncProject(id)));
both('put', '/project/env', '/env', onProject(CONFIGURE, 'set_env', Capability.CONFIGURE, (id, req) => setEnv(id, req.body?.values)));
both('put', '/project/domains/:domain', '/domains/:domain', onProject(CONFIGURE, 'set_domain', Capability.CONFIGURE, (id, req) => setDomain(id, String(req.params.domain), req.body?.routes)));
both('put', '/project/node', '/node', onProject(CONFIGURE, 'set_node', Capability.CONFIGURE, (id, req, { key }) => setNode(id, req.body?.nodeId, req.body?.move === true && key.permissions.includes(MANAGE))));

// The dashboard's "Deploy & logs" capability covers logs, so reading them takes that, not just VIEW.
both('post', '/deploys', '/deploys', onProject(DEPLOY, 'start_deploy', Capability.DEPLOY, (id) => startDeploy(id)));
both('post', '/deploys/cancel', '/deploys/cancel', onProject(DEPLOY, 'cancel_deploy', Capability.DEPLOY, (id) => stopDeploy(id)));
both('get', '/deploys', '/deploys', onProject(READ, 'list_deploys', Capability.VIEW, (id) => listDeploys(id)));
both('get', '/deploys/:deployId', '/deploys/:deployId', onProject(READ, 'read_deploy', Capability.DEPLOY, (id, req) => getDeploy(id, String(req.params.deployId), Number(req.query.after))));
both('get', '/logs', '/logs', onProject(READ, 'read_logs', Capability.DEPLOY, (id, req) => getAppLogs(id, { minutes: text(req.query.minutes), limit: text(req.query.limit), search: text(req.query.search) })));

// Only at the long path: /api/v1/status is older, and answers for project keys in routes.ts.
projectApiRouter.get('/api/v1/projects/:projectId/status', onProject(GET_STATUS, 'read_status', Capability.VIEW, async (id, req) => ({ projectId: id, health: await getProjectHealthSummary(id, text(req.query.window)), incidents: await getRecentIncidents(id, 10) })));
projectApiRouter.post('/api/v1/projects/:projectId/offline', onProject(MANAGE, 'take_offline', Capability.DEPLOY, (id) => takeOffline(id)));
projectApiRouter.delete('/api/v1/projects/:projectId', onProject(MANAGE, 'delete_project', Capability.DELETE, (id) => removeProject(id)));

// === Across projects ===

// What this key is, so an agent can find out what it may do before trying.
projectApiRouter.get('/api/v1/key', handle(null, 'read_key', async ({ key }) => ({ name: key.name, scope: key.scope, projectId: key.projectId || undefined, teamId: key.teamId || undefined, permissions: key.permissions, createdBy: key.createdBy, expiresAt: key.expiresAt })));

projectApiRouter.get(
    '/api/v1/projects',
    handle(READ, 'list_projects', async ({ key, creator }) => {
        const out = [];
        for (const p of await getAllProjectsModel()) {
            if (!(await reachesProject(key, p)) || !(await getEffectiveCapabilitiesForProject(creator, p)).includes(Capability.VIEW)) continue;
            out.push({ id: p.id, repo: `${p.repoOwner}/${p.repoName}`, branch: p.repoBranch, state: p.state, node: p.workerNodeId || null });
        }
        return out;
    })
);

projectApiRouter.post(
    '/api/v1/projects',
    handle(MANAGE, 'create_project', async ({ key, creator }, req) => {
        if (key.scope === ApiKeyScope.PROJECT) throw new ApiError(403, 'A project key only reaches its own project');
        const team = typeof req.body?.owner === 'string' ? await resolveTeamByLogin(req.body.owner) : key.teamId ? await resolveTeamById(key.teamId) : null;
        if (!team?.installed || !reachesTeam(key, team.ownerId)) throw new ApiError(403, 'Name an "owner" this key reaches that has the NSM GitHub App installed');
        if (!(await getEffectiveCapabilitiesForTeam(creator, team)).includes(Capability.CREATE_PROJECT)) throw new ApiError(403, LOST_ACCESS);
        return addProject(team.login, req.body);
    })
);

const describeTeam = (t: Team) => ({ id: t.ownerId, login: t.login, type: t.type, installed: t.installed });
projectApiRouter.get('/api/v1/teams', handle(READ, 'list_teams', async ({ key }) => (await listAllTeams()).filter((t) => reachesTeam(key, t.ownerId)).map(describeTeam)));

projectApiRouter.get(
    '/api/v1/nodes',
    handle(READ, 'list_nodes', async ({ key }) => {
        if (key.scope !== ApiKeyScope.ADMIN) throw new ApiError(403, 'Only an admin key can list machines');
        return (await getAllNodesModel()).map((n) => ({ id: n.nodeId, isLeader: n.isLeader, lastSeen: n.lastSeen }));
    })
);

// === DNS ===
// The dashboard leaves DNS to whoever runs the team, and identify() has already checked that.
const onTeam = (permission: ApiKeyPermission, action: string, run: (teamId: string, req: express.Request) => Promise<unknown>): express.RequestHandler =>
    handle(permission, action, async ({ key }, req) => {
        const team = await resolveTeamById(String(req.params.teamId));
        if (!team?.installed || !reachesTeam(key, team.ownerId)) throw new ApiError(404, 'Team not found');
        return run(team.ownerId, req);
    });
const ZONE = '/api/v1/teams/:teamId/domains/:zoneId/records';
projectApiRouter.get('/api/v1/teams/:teamId/domains', onTeam(READ, 'list_domains', (team) => listDomains(team)));
projectApiRouter.get(ZONE, onTeam(READ, 'list_dns', (team, req) => listDnsRecords(team, String(req.params.zoneId))));
projectApiRouter.post(ZONE, onTeam(MANAGE, 'create_dns', (team, req) => addDnsRecord(team, String(req.params.zoneId), req.body)));
projectApiRouter.put(`${ZONE}/:recordId`, onTeam(MANAGE, 'update_dns', (team, req) => changeDnsRecord(team, String(req.params.zoneId), String(req.params.recordId), req.body)));
projectApiRouter.delete(`${ZONE}/:recordId`, onTeam(MANAGE, 'delete_dns', (team, req) => removeDnsRecord(team, String(req.params.zoneId), String(req.params.recordId))));
