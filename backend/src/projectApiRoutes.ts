import express from 'express';
import { ApiKeyPermission, Capability } from '@mosaiq/nsm-common/types';
import { authenticateApiKey, extractApiKey } from '@/controllers/apiKeyController';
import { getEffectiveCapabilitiesForProject } from '@/controllers/authz';
import { ApiError, describeProject, getAppLogs, getDeploy, listDeploys, setDomain, setEnv, setNode, startDeploy, stopDeploy, syncProject } from '@/controllers/projectApiController';
import { getProjectByIdModel } from '@/persistence/projectPersistence';
import { getUserByLoginModel } from '@/persistence/userPersistence';
import { cluster } from '@/cluster/node';
import { forwardToLeader } from '@/cluster/leaderClient';
import { areaLog, serializeError } from '@/utils/log';

// The API-key-authenticated project API. The key decides the project, so no path names one.
export const projectApiRouter = express.Router();

const apiLog = areaLog('projectApi');

const NEEDS: Partial<Record<ApiKeyPermission, Capability>> = {
    [ApiKeyPermission.READ]: Capability.VIEW,
    [ApiKeyPermission.CONFIGURE]: Capability.CONFIGURE,
    [ApiKeyPermission.DEPLOY]: Capability.DEPLOY,
};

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

const handle =
    (permission: ApiKeyPermission, action: string, run: (projectId: string, req: express.Request) => Promise<unknown>, needs = NEEDS[permission]!): express.RequestHandler =>
    async (req, res) => {
        if (!cluster.isLeader()) return void forwardToLeader(req, res);
        try {
            const auth = await authenticateApiKey(extractApiKey(req.headers));
            if (!auth) return void res.status(401).json({ error: 'Invalid, expired or revoked API key' });
            if (!auth.permissions.includes(permission)) return void res.status(403).json({ error: `This key doesn't have the ${permission} permission` });

            // A key is only as good as its creator's access today, not on the day it was made.
            const project = await getProjectByIdModel(auth.projectId);
            if (!project) return void res.status(404).json({ error: 'Project not found' });
            const creator = await getUserByLoginModel(auth.createdBy);
            const caps = creator ? await getEffectiveCapabilitiesForProject(creator, { repoOwner: project.repoOwner }) : [];
            if (!caps.includes(needs)) return void res.status(403).json({ error: 'The person who made this key no longer has that access' });

            if (req.method !== 'GET') {
                if (tooMany(auth.apiKeyId)) return void res.status(429).json({ error: 'Too many changes. Wait a minute.' });
                apiLog.info({ action, projectId: auth.projectId, apiKeyId: auth.apiKeyId, createdBy: auth.createdBy }, `${action} on ${auth.projectId} by API key`);
            }
            res.status(200).json(await run(auth.projectId, req));
        } catch (e) {
            if (e instanceof ApiError) return void res.status(e.status).json({ error: e.message });
            apiLog.error({ action: `${action}_error`, err: serializeError(e) }, `project API ${action} failed`);
            res.status(500).json({ error: 'Something went wrong. The NSM log has the details.' });
        }
    };

const { READ, CONFIGURE, DEPLOY } = ApiKeyPermission;
// The dashboard's "Deploy & logs" capability covers logs, so a read key needs its creator to have it.
const LOGS = Capability.DEPLOY;
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

projectApiRouter.get('/api/v1/project', handle(READ, 'read_project', (id) => describeProject(id)));
projectApiRouter.post('/api/v1/project/sync', handle(CONFIGURE, 'sync_project', (id) => syncProject(id)));
projectApiRouter.put('/api/v1/project/env', handle(CONFIGURE, 'set_env', (id, req) => setEnv(id, req.body?.values)));
projectApiRouter.put('/api/v1/project/domains/:domain', handle(CONFIGURE, 'set_domain', (id, req) => setDomain(id, String(req.params.domain), req.body?.routes)));
projectApiRouter.put('/api/v1/project/node', handle(CONFIGURE, 'set_node', (id, req) => setNode(id, req.body?.nodeId)));

projectApiRouter.post('/api/v1/deploys', handle(DEPLOY, 'start_deploy', (id) => startDeploy(id)));
projectApiRouter.post('/api/v1/deploys/cancel', handle(DEPLOY, 'cancel_deploy', (id) => stopDeploy(id)));
projectApiRouter.get('/api/v1/deploys', handle(READ, 'list_deploys', (id) => listDeploys(id)));
projectApiRouter.get('/api/v1/deploys/:deployId', handle(READ, 'read_deploy', (id, req) => getDeploy(id, String(req.params.deployId), Number(req.query.after)), LOGS));
projectApiRouter.get('/api/v1/logs', handle(READ, 'read_logs', (id, req) => getAppLogs(id, { minutes: text(req.query.minutes), limit: text(req.query.limit), search: text(req.query.search) }), LOGS));
