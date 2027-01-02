import express from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { spawn } from 'child_process';
import { API_BODY, API_PARAMS, API_RETURN, API_ROUTES } from '@mosaiq/nsm-common/routes';
import { requireLogAccess } from '@/controllers/logAccess';
import { NodeStatusReport } from '@mosaiq/nsm-common/types';
import { createProject, deleteProject, getAllProjects, getProject, resetDeploymentKey, setProjectAssignment, syncProjectToRepoData, teardownProjectWithCleanup, updateProject, verifyDeploymentKey } from '@/controllers/projectController';
import { planLocally, updateDeploymentLog, promoteDeployment, cancelDeploy } from '@/controllers/deployController';
import { enqueueDeploy } from '@/controllers/deployQueue';
import { updateEnvironmentVariable } from '@/controllers/secretController';
import { getProjectInstance } from '@/controllers/projectInstanceController';
import { getControlPlaneStatus } from '@/controllers/statusController';
import { getProjectDeployAverage } from '@/controllers/deployEstimates';
import { queryLogs, queryMetric, queryNsmLogs, queryStructuredLogs, queryLogFacets, queryNodeMetric, getNodeStorageSpec, queryNodeStorageSeries, getProjectResourceUsage, MetricKind } from '@/controllers/observabilityController';
import { setProjectQuota } from '@/controllers/quotaController';
import { getProjectHealthSummary } from '@/controllers/healthController';
import { addIncidentUpdate, createIncident, deleteIncident, getRecentIncidents, listIncidents, updateIncident } from '@/controllers/incidentController';
import { KeyOwner, adminKeys, authenticateApiKey, createApiKey, extractApiKey, listApiKeys, projectKeys, revokeApiKey, teamKeys } from '@/controllers/apiKeyController';
import { createWebhook, deleteWebhook, listWebhooks, testWebhook, updateWebhook } from '@/controllers/webhookController';
import { ApiKeyPermission, ApiKeyScope, CreateApiKeyBody } from '@mosaiq/nsm-common/types';
import { NodeMetricKind } from '@mosaiq/nsm-common/types';
import { collectDiskUsage } from '@/reconcile/diskUsage';
import { getGithubAuthTokenFromTempCode } from '@/utils/authUtils';
import { signInUser, signOutUser, verifyAuthToken } from '@/controllers/userController';
import { Capability } from '@mosaiq/nsm-common/types';
import { getEffectiveCapabilitiesForProject, getRequestUser, requireAdmin, requireCreateProjectForOwner, requireOwnerInstalledForProject, requireProjectCapability, requireSuperAdmin, requireTeamCapability, requireTeamManage, resolveTeamById } from '@/controllers/authz';
import { createRecord, deleteRecord, getPublicIp, getZoneAnalytics, listRecords, listTeamDomains, refreshPublicIp, updateRecord } from '@/controllers/dnsController';
import { syncAccountNow } from '@/reconcile/cloudflareSync';
import { billingSummaryForAccount, buyDomain, checkDomains, createRequest, decideRequest, deleteDomain, listProjectDomains, listTeamRequests, requirePurchaseCreds, requireTeamProvider, requireTeamZoneProvider, searchDomains } from '@/controllers/domainsController';
import { getRegistrarAccountForTeam, getTeamRegistrarConfig, removeTeamRegistrar, saveTeamRegistrar } from '@/controllers/registrarController';
import { applyLocalConfig, applyNodeConfig, readLocalConfig, readNodeConfig } from '@/controllers/nodeConfigController';
import { createReservation, deleteReservation, listAllReservations, listNodeReservations, listProjectReservations, listTeamReservations } from '@/controllers/portReservationController';
import { buildMeResponse, clearTeamOverride, getTeamDetail, getVisibleProjects, listAllTeams, redactProjectSecrets, setTeamDefaults, setTeamOverride } from '@/controllers/teamController';
import { addAdmin, getAdmins, removeAdmin } from '@/controllers/adminController';
import { removeManagedCd, setupManagedCd } from '@/controllers/cicdController';
import { handleGithubWebhook } from '@/controllers/githubWebhookController';
import { getProjectNotificationEnabled, getVapidPublicKey, sendTestNotification, setProjectNotification, subscribe, unsubscribe } from '@/controllers/pushController';
import { ingestClientLogs } from '@/controllers/clientLogController';
import { getAllNodesModel, getNodeByIdModel } from '@/persistence/nodePersistence';
import { config, gitSshKeyPath, isGithubAppConfigured } from '@/config';
import { mintInstallationToken, listInstallationOwners, listInstallationRepos, listRepoBranches } from '@/utils/githubApp';
import { cluster } from '@/cluster/node';
import { CLUSTER_SECRET_HEADER, forwardToLeader, postToNode } from '@/cluster/leaderClient';
import { ingestReport } from '@/cluster/statusGossip';
import { registerNode, deregisterNode, getRegistry } from '@/cluster/registry';
import { getDesiredDeploymentsAssignedToModel } from '@/persistence/desiredDeploymentPersistence';
import { applyUpdateInstruction, setDesiredNsmVersion } from '@/cluster/selfUpdate';
import { purgeProjectLocal, teardownProjectLocal } from '@/reconcile/teardown';
import { cancelLocalDeployment } from '@/reconcile/deploy';
import { registry } from '@/utils/metrics';
import { areaLog, serializeError } from '@/utils/log';
import { parseRootId } from '@mosaiq/nsm-common/fileExplorer';
import { browseProjectFiles, NodeUnreachableError, NotDeployedError, readProjectFile, streamProjectFile } from '@/controllers/fileExplorerController';
import { FileAccessError, listDirectoryLocal, openFileStreamLocal, RawFileStream, readFileLocal } from '@/reconcile/fileAccess';

const routeLog = areaLog('routes');
const fileLog = areaLog('fileExplorer');

// Map a file-explorer error to an HTTP status. Must be called before any streaming begins (once
// headers are sent the status is fixed).
const mapFileError = (res: express.Response, e: unknown): void => {
    if (e instanceof FileAccessError) {
        const status = e.code === 'forbidden' ? 403 : e.code === 'not_found' ? 404 : e.code === 'too_large' ? 413 : 400;
        return void res.status(status).send(e.message);
    }
    if (e instanceof NotDeployedError) return void res.status(409).send('Project is not deployed yet');
    if (e instanceof NodeUnreachableError) return void res.status(502).send('Worker node is unreachable');
    fileLog.error({ action: 'file_explorer_error', err: serializeError(e) }, 'file explorer request failed');
    res.status(500).send();
};

// Filenames flow into a Content-Disposition header; strip characters that could break it.
const safeFilename = (name: string): string => name.replace(/[\r\n"\\]/g, '_');

// Write a local raw file stream to the response with Range/Content-* headers.
const sendRawStream = (res: express.Response, data: RawFileStream): void => {
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', data.mimeType);
    res.setHeader('Content-Length', String(data.end - data.start + 1));
    res.setHeader('Content-Disposition', `inline; filename="${safeFilename(data.name)}"`);
    if (data.partial) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${data.start}-${data.end}/${data.size}`);
    } else {
        res.status(200);
    }
    data.stream.on('error', (err) => {
        fileLog.error({ action: 'raw_stream_error', err: serializeError(err) }, 'error streaming file bytes');
        res.destroy(err);
    });
    data.stream.pipe(res);
};

const publicRouter = express.Router();
const privateRouter = express.Router();
const internalRouter = express.Router();
// Public, API-key-authenticated JSON API (external consumers, e.g. a status website). Auth is per
// route via authenticateApiKey rather than a blanket middleware, so paths can require specific
// permissions.
const apiKeyRouter = express.Router();

// The externally reachable base URL of this node, taken from trusted server config (config.publicUrl)
// rather than request headers: this value is spliced into the root-executed install.sh and the
// join command, so a client-controllable Host/X-Forwarded-Host must never reach it. Returns null if
// the configured URL is malformed, so callers can refuse rather than emit an injectable artifact.
const PUBLIC_URL_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/;
const safePublicUrl = (): string | null => {
    const base = config.publicUrl.replace(/\/+$/, '');
    return PUBLIC_URL_RE.test(base) ? base : null;
};

// Returns false (and forwards to leader) if this node is not the leader. Use in write handlers.
const requireLeader = (req: express.Request, res: express.Response): boolean => {
    if (!cluster.isLeader()) {
        void forwardToLeader(req, res);
        return false;
    }
    return true;
};

// === Auth middlewares ===
privateRouter.use(async (req, res, next) => {
    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    if (!authHeader?.length || typeof authHeader !== 'string') {
        res.status(401).send('Unauthorized');
        return;
    }
    // The browser SPA sends `Authorization: Bearer <token>`; CI/CD and tests send the raw token.
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!(await verifyAuthToken(token))) {
        res.status(403).send('Forbidden');
        return;
    }
    next();
});

// Per-route guard (NOT a blanket router.use): a blanket middleware here would run for every
// request flowing through this router and 403 non-internal requests before they reach the
// private/static routers mounted after it. Applied explicitly to each internal route instead.
const requireClusterSecret = (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const secret = req.headers[CLUSTER_SECRET_HEADER];
    if (secret !== config.clusterSecret) {
        res.status(403).send('Forbidden');
        return;
    }
    next();
};

// === Public ===
publicRouter.get('/healthz', async (_req, res) => {
    res.status(200).json({ ok: true, nodeId: config.nodeId, version: config.version, isLeader: cluster.isLeader(), leader: cluster.leaderAddress() });
});

// Prometheus scrape target (per node). Exposes counters/histograms only.
publicRouter.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', registry.contentType);
    res.status(200).send(await registry.metrics());
});

// Serves the universal installer, templated with this node's URL so followers can join with just
// their cluster secret: `curl -fsSL <leader>/install.sh | sudo bash -s -- --secret <TOKEN>`.
publicRouter.get('/install.sh', async (_req, res) => {
    try {
        const base = safePublicUrl();
        if (!base) {
            routeLog.error({ action: 'install_sh_bad_url', publicUrl: config.publicUrl }, 'refusing to serve install.sh: config.publicUrl is not a valid URL');
            return void res.status(500).send('server misconfigured');
        }
        const script = await fs.promises.readFile(path.join(config.nsmRepoDir, 'install.sh'), 'utf-8');
        const templated = script.replace('NSM_LEADER_DEFAULT="${NSM_LEADER_DEFAULT:-}"', () => `NSM_LEADER_DEFAULT="${base}"`);
        res.setHeader('Content-Type', 'text/x-shellscript');
        res.status(200).send(templated);
    } catch (e) {
        routeLog.error({ action: 'install_sh_error', err: serializeError(e) }, 'error serving install.sh');
        res.status(500).send();
    }
});

publicRouter.get('/auth/github', async (req, res) => {
    try {
        const { code, error, error_description, error_uri } = req.query;
        if (error) {
            res.status(302).redirect(`${process.env.FRONTEND_URL}?error=${error}&error_description=${error_description}&error_uri=${error_uri}`);
            return;
        }
        if (!code || typeof code !== 'string') {
            res.status(400).send('No code provided');
            return;
        }
        const token = await getGithubAuthTokenFromTempCode(code);
        if (!token) {
            res.status(401).send('Unauthorized');
            return;
        }
        res.status(302).redirect(`${process.env.FRONTEND_URL}?token=${token}`);
    } catch (error) {
        routeLog.error({ action: 'auth_github_error', err: serializeError(error) }, 'error handling GitHub auth callback');
        res.status(500).send();
    }
});

// Deploy webhook (CI/CD). Write -> must run on leader.
publicRouter.get(API_ROUTES.GET_DEPLOY, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_DEPLOY];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!params.key) return void res.status(401).send('Unauthorized');
        if (!(await verifyDeploymentKey(params.projectId, params.key, false))) return void res.status(403).send('Forbidden');
        if (!requireLeader(req, res)) return;
        if (!(await requireOwnerInstalledForProject(res, params.projectId))) return;
        await enqueueDeploy(params.projectId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'deploy_webhook_error', err: serializeError(e) }, 'error deploying (webhook)');
        res.status(500).send();
    }
});

// Shared GitHub repository webhook receiver (ingest for CD + notifications). Authenticates the path
// token, dispatches Discord notifications, evaluates the project's CD conditions, and enqueues a
// deploy on a match. Write -> must run on leader.
publicRouter.post(API_ROUTES.POST_GITHUB_WEBHOOK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_GITHUB_WEBHOOK];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        const eventType = req.header('x-github-event');
        const outcome = await handleGithubWebhook(params.projectId, params.token, eventType, req.body);
        if (outcome.deploy) {
            if (!(await requireOwnerInstalledForProject(res, params.projectId))) return;
            await enqueueDeploy(params.projectId);
        }
        res.status(outcome.status).send(outcome.message);
    } catch (e) {
        routeLog.error({ action: 'github_webhook_error', err: serializeError(e) }, 'error handling GitHub webhook');
        res.status(500).send();
    }
});

publicRouter.post(API_ROUTES.POST_GITHUB_LOGIN, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_GITHUB_LOGIN];
    try {
        if (!params.token) return void res.status(400).send('No token');
        if (!requireLeader(req, res)) return; // sign-in writes replicated user state
        const user = await signInUser(params.token);
        if (!user) return void res.status(401).send('Unauthorized');
        res.status(200).json(user);
    } catch (e) {
        routeLog.error({ action: 'github_login_error', err: serializeError(e) }, 'error with GitHub login');
        res.status(500).send();
    }
});

// === Private (user-authenticated) reads ===
// Permission-filtered reads run on the leader (where team/membership resolution and the GitHub App
// live); followers forward via requireLeader.
privateRouter.get(API_ROUTES.GET_PROJECT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    const project = await getProject(params.projectId);
    if (!project) return void res.status(404).send('Project not found');
    const user = await getRequestUser(req);
    const caps = user ? await getEffectiveCapabilitiesForProject(user, { repoOwner: project.repoOwner }) : [];
    res.status(200).json(redactProjectSecrets(project, caps.includes(Capability.CONFIGURE)));
});

privateRouter.get(API_ROUTES.GET_PROJECTS, async (req, res) => {
    try {
        if (!requireLeader(req, res)) return;
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        res.status(200).json(await getVisibleProjects(user));
    } catch (e) {
        routeLog.error({ action: 'list_projects_error', err: serializeError(e) }, 'error listing projects');
        res.status(500).send();
    }
});

privateRouter.get(API_ROUTES.GET_PROJECT_INSTANCE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_INSTANCE];
    if (!requireLeader(req, res)) return;
    const instance = await getProjectInstance(params.projectInstanceId);
    if (!instance) return void res.status(404).send('Project instance not found');
    if (!(await requireProjectCapability(req, res, instance.projectId, Capability.VIEW))) return;
    res.status(200).json(instance);
});

privateRouter.get(API_ROUTES.GET_PROJECT_DEPLOY_AVERAGE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_DEPLOY_AVERAGE];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    const { deployMs, sampleCount } = await getProjectDeployAverage(params.projectId);
    res.status(200).json({ deployMs: deployMs ?? null, sampleCount });
});

privateRouter.get(API_ROUTES.GET_WORKER_NODES, async (_req, res) => {
    const nodes = await getAllNodesModel();
    res.status(200).json(nodes);
});

privateRouter.get(API_ROUTES.GET_WORKER_STATUSES, async (_req, res) => {
    res.status(200).json(undefined);
});

// Everything a new node needs to join: the one-line install command (with this leader's URL and
// the cluster secret baked in) and the shared deploy public key to register on GitHub.
// The command holds the cluster secret, so it is for admins only.
privateRouter.get(API_ROUTES.GET_JOIN_INFO, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    const base = safePublicUrl();
    if (!base) {
        routeLog.error({ action: 'join_info_bad_url', publicUrl: config.publicUrl }, 'cannot build join command: config.publicUrl is not a valid URL');
        return void res.status(500).send('server misconfigured');
    }
    const command = `curl -fsSL ${base}/install.sh | sudo bash -s -- --secret ${config.clusterSecret}`;
    let deployPublicKey: string | null = null;
    try {
        deployPublicKey = (await fs.promises.readFile(`${gitSshKeyPath()}.pub`, 'utf-8')).trim();
    } catch {
        deployPublicKey = null;
    }
    const payload: API_RETURN[API_ROUTES.GET_JOIN_INFO] = { command, deployPublicKey };
    res.status(200).json(payload);
});

privateRouter.get(API_ROUTES.GET_CONTROL_PLANE_STATUS, async (req, res) => {
    const user = await getRequestUser(req);
    res.status(200).json(await getControlPlaneStatus(user));
});

// The permission-aware view driving the UI: the signed-in user's teams, projects and capabilities.
privateRouter.get(API_ROUTES.GET_ME, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        res.status(200).json(await buildMeResponse(user));
    } catch (e) {
        routeLog.error({ action: 'me_error', err: serializeError(e) }, 'error building me response');
        res.status(500).send();
    }
});

// Teams management (admin only): installed teams merged with configured-but-uninstalled ones.
privateRouter.get(API_ROUTES.GET_TEAMS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        res.status(200).json(await listAllTeams());
    } catch (e) {
        routeLog.error({ action: 'list_teams_error', err: serializeError(e) }, 'error listing teams');
        res.status(500).send();
    }
});

// Team detail + dynamic member list. Visible to anyone who can manage the team (admin or owner) or
// is a member; managing/editing is gated separately on the write routes.
privateRouter.get(API_ROUTES.GET_TEAM, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM];
    if (!requireLeader(req, res)) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const detail = await getTeamDetail(user, params.ownerId);
        if (!detail) return void res.status(404).send('Team not found');
        // Only admins/owners/members should see a team's member list.
        if (!detail.canManage && detail.team.installed) {
            const meCaps = await buildMeResponse(user);
            const isMember = meCaps.teams.some((t) => t.ownerId === detail.team.ownerId && t.capabilities.length > 0);
            if (!isMember) return void res.status(403).send('Forbidden');
        } else if (!detail.canManage && !detail.team.installed) {
            return void res.status(403).send('Forbidden');
        }
        res.status(200).json(detail);
    } catch (e) {
        routeLog.error({ action: 'get_team_error', err: serializeError(e) }, 'error getting team detail');
        res.status(500).send();
    }
});

// Admins are viewable by any admin; only the super admin can add or remove them (see write routes).
privateRouter.get(API_ROUTES.GET_ADMINS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    res.status(200).json(await getAdmins());
});

// Observability query proxy (leader-only, where the Loki/Prometheus stack lives). Followers
// forward to the leader via requireLeader.
privateRouter.get(API_ROUTES.GET_OBSERVABILITY_LOGS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { projectInstanceId, serviceInstanceId, projectId, start, end, limit } = req.query as Record<string, string>;
        const selector = await requireLogAccess(req, res, { projectInstanceId, serviceInstanceId, projectId });
        if (!selector) return;
        res.status(200).json(await queryLogs(selector, start, end, Number(limit) || 500));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

privateRouter.get(API_ROUTES.GET_OBSERVABILITY_METRICS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { projectInstanceId, serviceInstanceId, projectId, metric, start, end, step } = req.query as Record<string, string>;
        // The storage metric only exists per project, so it is always checked and queried as one.
        const selector = await requireLogAccess(req, res, metric === 'storage' ? { projectId } : { projectInstanceId, serviceInstanceId, projectId });
        if (!selector) return;
        res.status(200).json(await queryMetric(selector, (metric as MetricKind) || 'cpu', start, end, step || '30s'));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Host-level CPU/mem/net/disk time series for one node (from node_exporter). Leader-only.
privateRouter.get(API_ROUTES.GET_NODE_METRICS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { nodeId, metric, start, end, step } = req.query as Record<string, string>;
        if (!nodeId) return void res.status(400).send('nodeId required');
        res.status(200).json(await queryNodeMetric(nodeId, (metric as NodeMetricKind) || 'cpu', start, end, step || '30s'));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Latest per-node storage spec (filesystems + per-project volume/code breakdown), read from
// Prometheus without triggering a live disk scan. Leader-only.
privateRouter.get(API_ROUTES.GET_NODE_STORAGE, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { nodeId } = req.query as Record<string, string>;
        if (!nodeId) return void res.status(400).send('nodeId required');
        res.status(200).json(await getNodeStorageSpec(nodeId));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Per-project disk usage over time for a node (plus a node-summed series). Leader-only.
privateRouter.get(API_ROUTES.GET_NODE_STORAGE_SERIES, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { nodeId, start, end, step } = req.query as Record<string, string>;
        if (!nodeId) return void res.status(400).send('nodeId required');
        res.status(200).json(await queryNodeStorageSeries(nodeId, start, end, step || '30s'));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// On-demand disk snapshot: run a fresh scan on the target node and return the live storage spec.
// The scan also updates the node's gauge, so the fresh values land in Prometheus at the next scrape.
privateRouter.post(API_ROUTES.POST_NODE_STORAGE_SNAPSHOT, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const { nodeId } = (req.body || {}) as { nodeId?: string };
        if (!nodeId) return void res.status(400).send('nodeId required');
        if (nodeId === config.nodeId) return void res.status(200).json(await collectDiskUsage());
        const node = await getNodeByIdModel(nodeId);
        if (!node) return void res.status(404).send('node not found');
        const spec = await postToNode(node.address, node.apiPort, '/node/disk-snapshot', {}, 120000);
        if (!spec) return void res.status(502).send('failed to reach node for snapshot');
        res.status(200).json(spec);
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Live resource usage for a single project. Visible to anyone with VIEW on the project so team
// members can see usage-vs-allocation on the Logs & Metrics page.
privateRouter.get(API_ROUTES.GET_PROJECT_RESOURCE_USAGE, async (req, res) => {
    const params = req.params as unknown as API_PARAMS[API_ROUTES.GET_PROJECT_RESOURCE_USAGE];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    try {
        res.status(200).json(await getProjectResourceUsage(params.projectId));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Project health/uptime summary: current per-check status, per-window uptime ("nines") and heatmap
// buckets. Visible to anyone with VIEW on the project. Leader-only (samples live in the leader DB).
privateRouter.get(API_ROUTES.GET_PROJECT_HEALTH, async (req, res) => {
    const params = req.params as unknown as API_PARAMS[API_ROUTES.GET_PROJECT_HEALTH];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    try {
        const { window } = req.query as Record<string, string>;
        res.status(200).json(await getProjectHealthSummary(params.projectId, window));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to load project health');
    }
});

// === Container file explorer (Monitoring > Files) ===
// Read-only browse/preview/download of a project's on-disk volume and web directories. Gated on
// CONFIGURE (volumes can hold databases and secret-derived data). Leader-only; the leader resolves
// the owning worker node and reads locally or over the cluster-secret RPC. See fileAccess.ts for the
// symlink-free containment that confines every access to the project's own directories.
privateRouter.get(API_ROUTES.GET_PROJECT_FILES, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_FILES];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    const project = await getProject(params.projectId);
    if (!project) return void res.status(404).send('Project not found');
    const { root, path: relPath } = req.query as Record<string, string>;
    try {
        res.status(200).json(await browseProjectFiles(project, root || undefined, relPath || ''));
    } catch (e) {
        mapFileError(res, e);
    }
});

privateRouter.get(API_ROUTES.GET_PROJECT_FILE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_FILE];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    const project = await getProject(params.projectId);
    if (!project) return void res.status(404).send('Project not found');
    const { root, path: relPath } = req.query as Record<string, string>;
    if (!root) return void res.status(400).send('root is required');
    try {
        res.status(200).json(await readProjectFile(project, root, relPath || ''));
    } catch (e) {
        mapFileError(res, e);
    }
});

// Raw bytes for media rendering and downloads. Streamed (never buffered), Range-aware, and proxied
// from the owning node when the project runs elsewhere. Consumed by an authorized fetch -> Blob.
privateRouter.get(API_ROUTES.GET_PROJECT_FILE_RAW, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_FILE_RAW];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    const project = await getProject(params.projectId);
    if (!project) return void res.status(404).send('Project not found');
    const { root, path: relPath } = req.query as Record<string, string>;
    if (!root) return void res.status(400).send('root is required');
    const range = req.headers['range'] as string | undefined;
    try {
        const dispatch = await streamProjectFile(project, root, relPath || '', range);
        if (dispatch.kind === 'local') return sendRawStream(res, dispatch.data);
        // Proxy-stream from the owning node, forwarding Range and propagating its status/headers.
        const upstream = await fetch(dispatch.url, {
            headers: { [CLUSTER_SECRET_HEADER]: config.clusterSecret, ...(range ? { range } : {}) },
            signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        res.status(upstream.status);
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
            const v = upstream.headers.get(h);
            if (v) res.setHeader(h, v);
        }
        if (!upstream.body) return void res.end();
        Readable.fromWeb(upstream.body as any).pipe(res);
    } catch (e) {
        if (!res.headersSent) mapFileError(res, e);
        else {
            fileLog.error({ action: 'raw_proxy_error', err: serializeError(e) }, 'error proxying raw file stream');
            res.destroy(e as Error);
        }
    }
});

// Set (or clear) a project's advisory resource allocation. Admin-only; the sole writer of the
// project's resourceQuota. Leader-only.
privateRouter.post(API_ROUTES.POST_SET_PROJECT_QUOTA, async (req, res) => {
    const params = req.params as unknown as API_PARAMS[API_ROUTES.POST_SET_PROJECT_QUOTA];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_SET_PROJECT_QUOTA];
        await setProjectQuota(params.projectId, body);
        res.status(200).end();
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// nsmd's own control-plane logs (leader-only, where Loki lives). Optionally filtered to one node.
privateRouter.get(API_ROUTES.GET_NSM_LOGS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        const { nodeId, start, end, limit } = req.query as Record<string, string>;
        res.status(200).json(await queryNsmLogs(nodeId || undefined, start, end, Number(limit) || 500));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Structured log query (Datadog-style viewer): selector + search + field filters + level + paging.
// Leader-only, where the Loki stack lives; followers forward.
privateRouter.post(API_ROUTES.POST_LOG_QUERY, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const body = req.body as API_BODY[API_ROUTES.POST_LOG_QUERY];
        if (!body?.selector || !body.startNs || !body.endNs) return void res.status(400).send('selector, startNs and endNs are required');
        const selector = await requireLogAccess(req, res, body.selector);
        if (!selector) return;
        res.status(200).json(await queryStructuredLogs({ ...body, selector }));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// Facet value counts for the same selector/filters, powering the viewer's facet sidebar.
privateRouter.post(API_ROUTES.POST_LOG_FACETS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const body = req.body as API_BODY[API_ROUTES.POST_LOG_FACETS];
        if (!body?.selector || !body.startNs || !body.endNs || !Array.isArray(body.fields)) return void res.status(400).send('selector, startNs, endNs and fields are required');
        const selector = await requireLogAccess(req, res, body.selector);
        if (!selector) return;
        res.status(200).json(await queryLogFacets({ ...body, selector }));
    } catch (e: any) {
        res.status(400).send(e.message);
    }
});

// GitHub App-backed suggestions for the create-project form. Leader-only (only the leader holds the
// App private key). These degrade to an empty list on any failure so the form's free-text entry
// still works when the App isn't configured or GitHub is unreachable.
privateRouter.get(API_ROUTES.GET_GITHUB_OWNERS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!isGithubAppConfigured()) return void res.status(200).json([]);
    try {
        res.status(200).json(await listInstallationOwners());
    } catch (e) {
        routeLog.error({ action: 'list_github_owners_error', err: serializeError(e) }, 'error listing GitHub App owners');
        res.status(200).json([]);
    }
});

privateRouter.get(API_ROUTES.GET_GITHUB_REPOS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const owner = String((req.query as Record<string, string>).owner || '').trim();
    if (!owner) return void res.status(400).send('owner required');
    if (!isGithubAppConfigured()) return void res.status(200).json([]);
    try {
        res.status(200).json(await listInstallationRepos(owner));
    } catch (e) {
        routeLog.error({ action: 'list_github_repos_error', owner, err: serializeError(e) }, `error listing GitHub repos for ${owner}`);
        res.status(200).json([]);
    }
});

privateRouter.get(API_ROUTES.GET_GITHUB_BRANCHES, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const { owner, repo } = req.query as Record<string, string>;
    if (!owner?.trim() || !repo?.trim()) return void res.status(400).send('owner and repo required');
    if (!isGithubAppConfigured()) return void res.status(200).json([]);
    try {
        res.status(200).json(await listRepoBranches(owner.trim(), repo.trim()));
    } catch (e) {
        routeLog.error({ action: 'list_github_branches_error', owner, repo, err: serializeError(e) }, `error listing GitHub branches for ${owner}/${repo}`);
        res.status(200).json([]);
    }
});

// In-dashboard deploy: capability-gated (session auth), so it does not need the raw deploy key.
privateRouter.get(API_ROUTES.GET_DEPLOY_WEB, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_DEPLOY_WEB];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.DEPLOY))) return;
        if (!(await requireOwnerInstalledForProject(res, params.projectId))) return;
        const logId = await enqueueDeploy(params.projectId);
        res.status(200).json(logId);
    } catch (e) {
        routeLog.error({ action: 'deploy_web_error', err: serializeError(e) }, 'error deploying (web)');
        res.status(500).send();
    }
});

// === Private writes (forwarded to leader when needed) ===
privateRouter.post(API_ROUTES.POST_CREATE_PROJECT, async (req, res) => {
    const body = req.body as API_BODY[API_ROUTES.POST_CREATE_PROJECT];
    try {
        if (!body || !body.id || !body.repoOwner || !body.repoName) return void res.status(400).send('Invalid request body');
        if (!requireLeader(req, res)) return;
        if (!(await requireCreateProjectForOwner(req, res, body.repoOwner))) return;
        res.status(200).json(await createProject(body));
    } catch (e) {
        routeLog.error({ action: 'create_project_error', err: serializeError(e) }, 'error creating project');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_UPDATE_PROJECT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_UPDATE_PROJECT];
    const body = req.body as API_BODY[API_ROUTES.POST_UPDATE_PROJECT];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        await updateProject(params.projectId, body);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'update_project_error', err: serializeError(e) }, 'error updating project');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_DELETE_PROJECT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_DELETE_PROJECT];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.DELETE))) return;
        await deleteProject(params.projectId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'delete_project_error', err: serializeError(e) }, 'error deleting project');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_RESET_DEPLOYMENT_KEY, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_RESET_DEPLOYMENT_KEY];
    try {
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        const newKey = await resetDeploymentKey(params.projectId);
        if (!newKey) return void res.status(404).send('Project not found');
        res.status(200).json(newKey);
    } catch (e) {
        routeLog.error({ action: 'reset_deployment_key_error', err: serializeError(e) }, 'error resetting deployment key');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_UPDATE_ENV_VAR, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_UPDATE_ENV_VAR];
    const body = req.body as API_BODY[API_ROUTES.POST_UPDATE_ENV_VAR];
    try {
        if (!params.projectId || !body.secretName) return void res.status(400).send('Invalid request');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        await updateEnvironmentVariable(params.projectId, body);
        res.status(200).send('Environment variable updated');
    } catch (e) {
        routeLog.error({ action: 'update_env_var_error', err: serializeError(e) }, 'error updating environment variable');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_SYNC_TO_REPO, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_SYNC_TO_REPO];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        const project = await syncProjectToRepoData(params.projectId);
        if (!project) return void res.status(404).send('Project not found');
        res.status(200).json(project);
    } catch (e) {
        routeLog.error({ action: 'sync_to_repo_error', err: serializeError(e) }, 'error syncing project to repo data');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_TEARDOWN_PROJECT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEARDOWN_PROJECT];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.DEPLOY))) return;
        await teardownProjectWithCleanup(params.projectId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'teardown_project_error', err: serializeError(e) }, 'error tearing down project');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_CANCEL_DEPLOY, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_CANCEL_DEPLOY];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.DEPLOY))) return;
        await cancelDeploy(params.projectId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'cancel_deploy_error', err: serializeError(e) }, 'error cancelling deployment');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_SET_PROJECT_ASSIGNMENT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_SET_PROJECT_ASSIGNMENT];
    const body = req.body as API_BODY[API_ROUTES.POST_SET_PROJECT_ASSIGNMENT];
    try {
        if (!params.projectId || !body.nodeId) return void res.status(400).send('Invalid request');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        await setProjectAssignment(params.projectId, body.nodeId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'assign_project_error', err: serializeError(e) }, 'error assigning project');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_CICD_SETUP, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_CICD_SETUP];
    const body = req.body as API_BODY[API_ROUTES.POST_CICD_SETUP];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!body.branch || !body.triggers?.length) return void res.status(400).send('A branch and at least one trigger are required');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        if (!(await requireOwnerInstalledForProject(res, params.projectId))) return;
        const project = await setupManagedCd(params.projectId, body);
        if (!project) return void res.status(404).send('Project not found');
        res.status(200).json(redactProjectSecrets(project, true));
    } catch (e) {
        routeLog.error({ action: 'cicd_setup_error', err: serializeError(e) }, 'error setting up managed CI/CD');
        res.status(500).send((e as any)?.message || 'Failed to set up CI/CD');
    }
});

privateRouter.post(API_ROUTES.POST_CICD_REMOVE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_CICD_REMOVE];
    try {
        if (!params.projectId) return void res.status(400).send('No projectId');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
        if (!(await requireOwnerInstalledForProject(res, params.projectId))) return;
        const project = await removeManagedCd(params.projectId);
        if (!project) return void res.status(404).send('Project not found');
        res.status(200).json(redactProjectSecrets(project, true));
    } catch (e) {
        routeLog.error({ action: 'cicd_remove_error', err: serializeError(e) }, 'error removing managed CI/CD');
        res.status(500).send((e as any)?.message || 'Failed to remove CI/CD');
    }
});

// === Team management writes (team owner or NSM admin) ===
privateRouter.post(API_ROUTES.POST_SET_TEAM_DEFAULTS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_SET_TEAM_DEFAULTS];
    const body = req.body as API_BODY[API_ROUTES.POST_SET_TEAM_DEFAULTS];
    try {
        if (!requireLeader(req, res)) return;
        if (!(await requireTeamManage(req, res, params.ownerId))) return;
        await setTeamDefaults(params.ownerId, body.capabilities || []);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'set_team_defaults_error', err: serializeError(e) }, 'error setting team defaults');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_SET_TEAM_OVERRIDE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_SET_TEAM_OVERRIDE];
    const body = req.body as API_BODY[API_ROUTES.POST_SET_TEAM_OVERRIDE];
    try {
        if (!body?.memberId) return void res.status(400).send('memberId required');
        if (!requireLeader(req, res)) return;
        if (!(await requireTeamManage(req, res, params.ownerId))) return;
        await setTeamOverride(params.ownerId, body.memberId, body.memberLogin || '', body.capabilities || []);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'set_team_override_error', err: serializeError(e) }, 'error setting team override');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_DELETE_TEAM_OVERRIDE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_DELETE_TEAM_OVERRIDE];
    const body = req.body as API_BODY[API_ROUTES.POST_DELETE_TEAM_OVERRIDE];
    try {
        if (!body?.memberId) return void res.status(400).send('memberId required');
        if (!requireLeader(req, res)) return;
        if (!(await requireTeamManage(req, res, params.ownerId))) return;
        await clearTeamOverride(params.ownerId, body.memberId);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'delete_team_override_error', err: serializeError(e) }, 'error deleting team override');
        res.status(500).send();
    }
});

// === Admin management writes (super admin only) ===
privateRouter.post(API_ROUTES.POST_ADD_ADMIN, async (req, res) => {
    const body = req.body as API_BODY[API_ROUTES.POST_ADD_ADMIN];
    try {
        if (!body?.login) return void res.status(400).send('login required');
        if (!requireLeader(req, res)) return;
        if (!(await requireSuperAdmin(req, res))) return;
        const admin = await addAdmin(body.login);
        if (!admin) return void res.status(404).send('GitHub user not found');
        res.status(200).json(admin);
    } catch (e) {
        routeLog.error({ action: 'add_admin_error', err: serializeError(e) }, 'error adding admin');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_REMOVE_ADMIN, async (req, res) => {
    const body = req.body as API_BODY[API_ROUTES.POST_REMOVE_ADMIN];
    try {
        if (!body?.id) return void res.status(400).send('id required');
        if (!requireLeader(req, res)) return;
        if (!(await requireSuperAdmin(req, res))) return;
        await removeAdmin(body.id);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'remove_admin_error', err: serializeError(e) }, 'error removing admin');
        res.status(500).send();
    }
});

privateRouter.post(API_ROUTES.POST_GITHUB_LOGOUT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_GITHUB_LOGOUT];
    try {
        if (!params.token) return void res.status(400).send('No token');
        if (!requireLeader(req, res)) return;
        await signOutUser(params.token);
        res.status(200).send('Logged out');
    } catch (e) {
        routeLog.error({ action: 'github_logout_error', err: serializeError(e) }, 'error with GitHub logout');
        res.status(500).send();
    }
});

// === Web Push ===
// The VAPID public key the browser needs to create a subscription. Only the leader holds the
// authoritative key pair, so forward to it.
privateRouter.get(API_ROUTES.GET_VAPID_PUBLIC_KEY, async (req, res) => {
    if (!requireLeader(req, res)) return;
    res.status(200).json(getVapidPublicKey());
});

// Store a browser push subscription for the signed-in user. Writes replicated user-scoped state,
// so it must land on the leader.
privateRouter.post(API_ROUTES.POST_PUSH_SUBSCRIBE, async (req, res) => {
    try {
        if (!requireLeader(req, res)) return;
        const token = (req.headers['authorization'] || '').toString().replace(/^Bearer\s+/i, '');
        const body = req.body as API_BODY[API_ROUTES.POST_PUSH_SUBSCRIBE];
        const ok = await subscribe(token, body);
        if (!ok) return void res.status(400).send('Invalid subscription');
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'push_subscribe_error', err: serializeError(e) }, 'error saving push subscription');
        res.status(500).send();
    }
});

// Remove a browser push subscription (opt-out / sign-out cleanup).
privateRouter.post(API_ROUTES.POST_PUSH_UNSUBSCRIBE, async (req, res) => {
    try {
        if (!requireLeader(req, res)) return;
        const body = req.body as API_BODY[API_ROUTES.POST_PUSH_UNSUBSCRIBE];
        await unsubscribe(body?.endpoint);
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'push_unsubscribe_error', err: serializeError(e) }, 'error removing push subscription');
        res.status(500).send();
    }
});

// Read whether the signed-in user currently receives notifications for a project (opt-out default).
privateRouter.get(API_ROUTES.GET_PROJECT_NOTIFICATION, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_NOTIFICATION];
    try {
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
        const token = (req.headers['authorization'] || '').toString().replace(/^Bearer\s+/i, '');
        res.status(200).json({ enabled: await getProjectNotificationEnabled(token, params.projectId) });
    } catch (e) {
        routeLog.error({ action: 'get_project_notification_error', err: serializeError(e) }, 'error reading notification preference');
        res.status(500).send();
    }
});

// Enable or mute a project's notifications for the signed-in user.
privateRouter.post(API_ROUTES.POST_SET_PROJECT_NOTIFICATION, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_SET_PROJECT_NOTIFICATION];
    const body = req.body as API_BODY[API_ROUTES.POST_SET_PROJECT_NOTIFICATION];
    try {
        if (typeof body?.enabled !== 'boolean') return void res.status(400).send('enabled required');
        if (!requireLeader(req, res)) return;
        if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
        const token = (req.headers['authorization'] || '').toString().replace(/^Bearer\s+/i, '');
        const ok = await setProjectNotification(token, params.projectId, body.enabled);
        if (!ok) return void res.status(400).send('Could not set preference');
        res.status(200).json(undefined);
    } catch (e) {
        routeLog.error({ action: 'set_project_notification_error', err: serializeError(e) }, 'error setting notification preference');
        res.status(500).send();
    }
});

// Send a test push to the signed-in user's own subscriptions so they can confirm delivery works.
privateRouter.post(API_ROUTES.POST_PUSH_TEST, async (req, res) => {
    try {
        if (!requireLeader(req, res)) return;
        const token = (req.headers['authorization'] || '').toString().replace(/^Bearer\s+/i, '');
        res.status(200).json(await sendTestNotification(token));
    } catch (e) {
        routeLog.error({ action: 'push_test_error', err: serializeError(e) }, 'error sending test notification');
        res.status(500).send();
    }
});

// Ingest structured client-side logs (errors, unhandled rejections, API failures) shipped by the
// frontend logger. Not leader-gated: the entries are written to this node's log stream (and thus
// Loki) tagged service:'client'. Best-effort - always returns 200 so logging never disrupts the SPA.
privateRouter.post(API_ROUTES.POST_CLIENT_LOGS, async (req, res) => {
    try {
        const token = (req.headers['authorization'] || '').toString().replace(/^Bearer\s+/i, '');
        const entries = req.body as API_BODY[API_ROUTES.POST_CLIENT_LOGS];
        res.status(200).json(await ingestClientLogs(token, entries));
    } catch (e) {
        routeLog.error({ action: 'client_logs_ingest_error', err: serializeError(e) }, 'error ingesting client logs');
        res.status(500).send();
    }
});

// === Registrars, DNS + Domains (team-scoped) ===
// Domains, DNS, purchasing, and billing are scoped to a team's registrar account (teams sharing an
// account share its domains). All writes touch Cloudflare/replicated state, so they run on the
// leader. Registrar settings + mutations require team management (owner/admin); viewing requires
// team VIEW. Public-IP (dynamic DNS) is cluster-wide and stays admin-gated (surfaced on Nodes).

// Team registrar settings (secret-free). Readable by anyone who can VIEW the team so members see the
// configured state (and the domains UI below it); the response carries canManage for edit gating and
// never includes secret values. Mutations (save/remove) still require team management.
privateRouter.get(API_ROUTES.GET_TEAM_REGISTRAR, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_REGISTRAR];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    const user = await getRequestUser(req);
    if (!user) return void res.status(401).send('Unauthorized');
    try {
        res.status(200).json(await getTeamRegistrarConfig(user, params.ownerId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to read registrar settings');
    }
});

// Save (create/update) the team's registrar account. Secrets left blank preserve stored values.
privateRouter.post(API_ROUTES.POST_TEAM_REGISTRAR, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_REGISTRAR];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_REGISTRAR];
        res.status(200).json(await saveTeamRegistrar(params.ownerId, body.provider, body.values || {}));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to save registrar settings');
    }
});

// Unlink the team from its registrar account (deletes the account if no other team uses it).
privateRouter.post(API_ROUTES.POST_TEAM_REGISTRAR_REMOVE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_REGISTRAR_REMOVE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        res.status(200).json(await removeTeamRegistrar(params.ownerId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to remove registrar settings');
    }
});

// Domains for the team's registrar account.
privateRouter.get(API_ROUTES.GET_TEAM_DOMAINS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_DOMAINS];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        res.status(200).json(await listTeamDomains(params.ownerId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to list domains');
    }
});

// Purchase requests for the team (owners/admins review these).
privateRouter.get(API_ROUTES.GET_TEAM_DOMAIN_REQUESTS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_DOMAIN_REQUESTS];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    res.status(200).json(await listTeamRequests(params.ownerId));
});

// Per-domain + total renewal cost estimate for the team's account.
privateRouter.get(API_ROUTES.GET_TEAM_DOMAIN_BILLING, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_DOMAIN_BILLING];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        const account = await getRegistrarAccountForTeam(params.ownerId);
        res.status(200).json(account ? await billingSummaryForAccount(account.id) : { entries: [], totalsByCurrency: [] });
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to load billing');
    }
});

// Search the team's registrar for available domains (read-only, no cost). Any team member (VIEW).
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_SEARCH, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_SEARCH];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_SEARCH];
        const { creds } = await requirePurchaseCreds(params.ownerId);
        res.status(200).json(await searchDomains(creds, String(body.query || '')));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Search failed');
    }
});

// Authoritative availability + price check for specific domains on the team's registrar.
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_CHECK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_CHECK];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_CHECK];
        const { creds } = await requirePurchaseCreds(params.ownerId);
        res.status(200).json(await checkDomains(creds, Array.isArray(body.domains) ? body.domains : []));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Check failed');
    }
});

// Owner self-service: buy a domain directly on the team's registrar account (no approval).
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_BUY, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_BUY];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_BUY];
        if (!body.domainName) return void res.status(400).send('domainName is required');
        const team = await resolveTeamById(params.ownerId);
        if (!team) return void res.status(404).send('Team not found');
        const { account, creds } = await requirePurchaseCreds(params.ownerId);
        res.status(200).json(await buyDomain(user, team, account, creds, body.domainName, body));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Purchase failed');
    }
});

// Non-owner team member submits a purchase request (routed to owners for approval).
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_REQUEST, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_REQUEST];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.CREATE_PROJECT))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_REQUEST];
        if (!body.domainName) return void res.status(400).send('domainName is required');
        const team = await resolveTeamById(params.ownerId);
        if (!team) return void res.status(404).send('Team not found');
        res.status(200).json(await createRequest(user, team, body.domainName, body));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Request failed');
    }
});

// Team owner approves (buys) or denies a pending request.
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_REQUEST_DECIDE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_REQUEST_DECIDE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_REQUEST_DECIDE];
        const { account, creds } = await requirePurchaseCreds(params.ownerId);
        res.status(200).json(await decideRequest(user, params.ownerId, account, creds, params.requestId, !!body.approve, body.reason));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Decision failed');
    }
});

// Re-run the registrar mirror for the team's account now. Owner/admin.
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_SYNC, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_SYNC];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const { account } = await requireTeamProvider(params.ownerId);
        res.status(200).json(await syncAccountNow(account));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Registrar sync failed');
    }
});

// Delete a domain at the registrar (typed-name confirmation). Affects every team sharing the account.
privateRouter.post(API_ROUTES.POST_TEAM_DOMAIN_DELETE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DOMAIN_DELETE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DOMAIN_DELETE];
        const { provider, zone } = await requireTeamZoneProvider(params.ownerId, params.zoneId);
        await deleteDomain(provider, zone, String(body.confirmName || ''));
        res.status(200).json(undefined);
    } catch (e: any) {
        res.status(400).send(e?.message || 'Delete failed');
    }
});

// DNS records for a team's domain (from the Cloudflare-authoritative cache). Team VIEW.
privateRouter.get(API_ROUTES.GET_TEAM_DNS_RECORDS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_DNS_RECORDS];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        await requireTeamZoneProvider(params.ownerId, params.zoneId);
        res.status(200).json(await listRecords(params.zoneId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to list records');
    }
});

// Past-week DNS query analytics for a team's domain (per-record traffic + zone total). Team VIEW.
privateRouter.get(API_ROUTES.GET_TEAM_DNS_ANALYTICS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_DNS_ANALYTICS];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    try {
        const { provider, zone } = await requireTeamZoneProvider(params.ownerId, params.zoneId);
        res.status(200).json(await getZoneAnalytics(provider, zone.id));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to load analytics');
    }
});

// Create a DNS record on a team's domain. Owner/admin.
privateRouter.post(API_ROUTES.POST_TEAM_DNS_RECORD_CREATE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DNS_RECORD_CREATE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DNS_RECORD_CREATE];
        const { provider, zone } = await requireTeamZoneProvider(params.ownerId, params.zoneId);
        res.status(200).json(await createRecord(provider, zone, body));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Create record failed');
    }
});

// Update a DNS record on a team's domain. Owner/admin.
privateRouter.post(API_ROUTES.POST_TEAM_DNS_RECORD_UPDATE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DNS_RECORD_UPDATE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const body = (req.body || {}) as API_BODY[API_ROUTES.POST_TEAM_DNS_RECORD_UPDATE];
        const { provider, zone } = await requireTeamZoneProvider(params.ownerId, params.zoneId);
        res.status(200).json(await updateRecord(provider, zone, params.recordId, body));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Update record failed');
    }
});

// Delete a DNS record on a team's domain. Owner/admin.
privateRouter.post(API_ROUTES.POST_TEAM_DNS_RECORD_DELETE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEAM_DNS_RECORD_DELETE];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamManage(req, res, params.ownerId))) return;
    try {
        const { provider, zone } = await requireTeamZoneProvider(params.ownerId, params.zoneId);
        await deleteRecord(provider, zone, params.recordId);
        res.status(200).json(undefined);
    } catch (e: any) {
        res.status(400).send(e?.message || 'Delete record failed');
    }
});

// Admin: the currently-detected public IP (shown on the Nodes page next to the dynamic-IP controls).
privateRouter.get(API_ROUTES.GET_PUBLIC_IP, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    res.status(200).json(await getPublicIp());
});

// Admin: run the public-IP check now and repush dynamic DNS records if the WAN IP changed.
privateRouter.post(API_ROUTES.POST_PUBLIC_IP_REFRESH, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        res.status(200).json(await refreshPublicIp());
    } catch (e: any) {
        res.status(400).send(e?.message || 'Public IP refresh failed');
    }
});

// Admin: read a node's editable env config (secrets are masked to their length, never sent).
privateRouter.get(API_ROUTES.GET_NODE_CONFIG, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_NODE_CONFIG];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        res.status(200).json(await readNodeConfig(params.nodeId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to read node config');
    }
});

// Admin: apply an env config change to a node and restart it. Admin is re-verified here (belt and
// suspenders on top of the router auth middleware) before anything is written to disk.
privateRouter.post(API_ROUTES.POST_NODE_CONFIG, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_NODE_CONFIG];
    const body = req.body as API_BODY[API_ROUTES.POST_NODE_CONFIG];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    const user = await getRequestUser(req);
    if (!user) return void res.status(401).send('Unauthorized');
    try {
        res.status(200).json(await applyNodeConfig(params.nodeId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to apply node config');
    }
});

// Admin: list the port reservations declared on a node.
privateRouter.get(API_ROUTES.GET_NODE_PORT_RESERVATIONS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_NODE_PORT_RESERVATIONS];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    res.status(200).json(await listNodeReservations(params.nodeId));
});

// Admin: every port reservation in the cluster (drives pickers, e.g. the DNS port-binding select).
privateRouter.get(API_ROUTES.GET_PORT_RESERVATIONS, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    res.status(200).json(await listAllReservations());
});

// Port reservations for a project (drives the project node picker star + injected-var info). Anyone
// who can VIEW the project.
privateRouter.get(API_ROUTES.GET_PROJECT_PORT_RESERVATIONS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_PORT_RESERVATIONS];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    res.status(200).json(await listProjectReservations(params.projectId));
});

// Port reservations for a team's own projects (drives the DNS port-binding picker on a team's domain
// detail page). Scoped to the team so an owner never sees other teams' reservations. Team VIEW.
privateRouter.get(API_ROUTES.GET_TEAM_PORT_RESERVATIONS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_TEAM_PORT_RESERVATIONS];
    if (!requireLeader(req, res)) return;
    if (!(await requireTeamCapability(req, res, params.ownerId, Capability.VIEW))) return;
    res.status(200).json(await listTeamReservations(params.ownerId));
});

// Admin: reserve a fixed host port on a node for a project.
privateRouter.post(API_ROUTES.POST_NODE_PORT_RESERVATION, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_NODE_PORT_RESERVATION];
    const body = req.body as API_BODY[API_ROUTES.POST_NODE_PORT_RESERVATION];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        res.status(200).json(await createReservation(params.nodeId, body));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to create port reservation');
    }
});

// Admin: delete a port reservation.
privateRouter.post(API_ROUTES.POST_DELETE_NODE_PORT_RESERVATION, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_DELETE_NODE_PORT_RESERVATION];
    if (!requireLeader(req, res)) return;
    if (!(await requireAdmin(req, res))) return;
    try {
        await deleteReservation(params.reservationId);
        res.status(200).json(undefined);
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to delete port reservation');
    }
});

// Team-scoped list of a project's domains for the config picker. Anyone who can VIEW the project.
privateRouter.get(API_ROUTES.GET_PROJECT_DOMAINS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_DOMAINS];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    res.status(200).json(await listProjectDomains(params.projectId));
});

// === Incidents & scheduled maintenance ===
// Viewing is gated on VIEW; all writes require the MANAGE_INCIDENTS capability. Leader-only (the
// records are replicated state served from the leader's DB).
privateRouter.get(API_ROUTES.GET_PROJECT_INCIDENTS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_INCIDENTS];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.VIEW))) return;
    try {
        res.status(200).json(await listIncidents(params.projectId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to list incidents');
    }
});

privateRouter.post(API_ROUTES.POST_CREATE_INCIDENT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_CREATE_INCIDENT];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.MANAGE_INCIDENTS))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = req.body as API_BODY[API_ROUTES.POST_CREATE_INCIDENT];
        res.status(200).json(await createIncident(params.projectId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to create incident');
    }
});

privateRouter.post(API_ROUTES.POST_ADD_INCIDENT_UPDATE, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_ADD_INCIDENT_UPDATE];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.MANAGE_INCIDENTS))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = req.body as API_BODY[API_ROUTES.POST_ADD_INCIDENT_UPDATE];
        res.status(200).json(await addIncidentUpdate(params.projectId, params.incidentId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to add incident update');
    }
});

privateRouter.post(API_ROUTES.POST_UPDATE_INCIDENT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_UPDATE_INCIDENT];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.MANAGE_INCIDENTS))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = req.body as API_BODY[API_ROUTES.POST_UPDATE_INCIDENT];
        res.status(200).json(await updateIncident(params.projectId, params.incidentId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to update incident');
    }
});

privateRouter.post(API_ROUTES.POST_DELETE_INCIDENT, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_DELETE_INCIDENT];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.MANAGE_INCIDENTS))) return;
    try {
        await deleteIncident(params.projectId, params.incidentId);
        res.status(200).json(undefined);
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to delete incident');
    }
});

// === API key management ===
// A project's keys are gated on CONFIGURE, a team's on managing the team, and admin keys on being an
// NSM admin. Listing returns metadata only (prefixes, never the secret or its hash). Leader-only.
type KeyGate = (req: express.Request, res: express.Response) => Promise<KeyOwner | null>;
const projectKeyGate: KeyGate = async (req, res) => ((await requireProjectCapability(req, res, String(req.params.projectId), Capability.CONFIGURE)) ? projectKeys(String(req.params.projectId)) : null);
const teamKeyGate: KeyGate = async (req, res) => ((await requireTeamManage(req, res, String(req.params.ownerId))) ? teamKeys(String(req.params.ownerId)) : null);
const adminKeyGate: KeyGate = async (req, res) => ((await requireAdmin(req, res)) ? adminKeys : null);

const keyRoutes = (gate: KeyGate, list: API_ROUTES, create: API_ROUTES, revoke: API_ROUTES) => {
    const handle = (run: (owner: KeyOwner, req: express.Request, res: express.Response) => Promise<unknown>) => async (req: express.Request, res: express.Response) => {
        if (!requireLeader(req, res)) return;
        try {
            const owner = await gate(req, res);
            if (!owner) return;
            const result = await run(owner, req, res);
            if (!res.headersSent) res.status(200).json(result);
        } catch (e: any) {
            res.status(400).send(e?.message || 'API key request failed');
        }
    };
    privateRouter.get(list, handle((owner) => listApiKeys(owner)));
    privateRouter.post(
        create,
        handle(async (owner, req, res) => {
            const user = await getRequestUser(req);
            if (!user) return void res.status(401).send('Unauthorized');
            const body = req.body as CreateApiKeyBody;
            // Creators can only hand out what they hold themselves. Managing a team or NSM holds everything.
            if (owner.scope === ApiKeyScope.PROJECT) {
                if (body.permissions?.includes(ApiKeyPermission.DEPLOY) && !(await requireProjectCapability(req, res, owner.projectId, Capability.DEPLOY))) return;
                if (body.permissions?.includes(ApiKeyPermission.MANAGE) && !(await requireProjectCapability(req, res, owner.projectId, Capability.DELETE))) return;
            }
            return createApiKey(owner, body, user.name);
        })
    );
    privateRouter.post(revoke, handle((owner, req) => revokeApiKey(owner, String(req.params.apiKeyId))));
};
keyRoutes(projectKeyGate, API_ROUTES.GET_PROJECT_API_KEYS, API_ROUTES.POST_CREATE_API_KEY, API_ROUTES.POST_REVOKE_API_KEY);
keyRoutes(teamKeyGate, API_ROUTES.GET_TEAM_API_KEYS, API_ROUTES.POST_CREATE_TEAM_API_KEY, API_ROUTES.POST_REVOKE_TEAM_API_KEY);
keyRoutes(adminKeyGate, API_ROUTES.GET_ADMIN_API_KEYS, API_ROUTES.POST_CREATE_ADMIN_API_KEY, API_ROUTES.POST_REVOKE_ADMIN_API_KEY);

// === Project webhooks (project settings) ===
// Managing webhooks is gated on CONFIGURE. Responses redact the webhook URL (a delivery secret).
// Leader-only (replicated state served from the leader's DB).
privateRouter.get(API_ROUTES.GET_PROJECT_WEBHOOKS, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.GET_PROJECT_WEBHOOKS];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    try {
        res.status(200).json(await listWebhooks(params.projectId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to list webhooks');
    }
});

privateRouter.post(API_ROUTES.POST_CREATE_PROJECT_WEBHOOK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_CREATE_PROJECT_WEBHOOK];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = req.body as API_BODY[API_ROUTES.POST_CREATE_PROJECT_WEBHOOK];
        res.status(200).json(await createWebhook(params.projectId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to create webhook');
    }
});

privateRouter.post(API_ROUTES.POST_UPDATE_PROJECT_WEBHOOK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_UPDATE_PROJECT_WEBHOOK];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    try {
        const user = await getRequestUser(req);
        if (!user) return void res.status(401).send('Unauthorized');
        const body = req.body as API_BODY[API_ROUTES.POST_UPDATE_PROJECT_WEBHOOK];
        res.status(200).json(await updateWebhook(params.projectId, params.webhookId, body, user.name));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to update webhook');
    }
});

privateRouter.post(API_ROUTES.POST_DELETE_PROJECT_WEBHOOK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_DELETE_PROJECT_WEBHOOK];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    try {
        await deleteWebhook(params.projectId, params.webhookId);
        res.status(200).json(undefined);
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to delete webhook');
    }
});

privateRouter.post(API_ROUTES.POST_TEST_PROJECT_WEBHOOK, async (req, res) => {
    const params = req.params as API_PARAMS[API_ROUTES.POST_TEST_PROJECT_WEBHOOK];
    if (!requireLeader(req, res)) return;
    if (!(await requireProjectCapability(req, res, params.projectId, Capability.CONFIGURE))) return;
    try {
        res.status(200).json(await testWebhook(params.projectId, params.webhookId));
    } catch (e: any) {
        res.status(400).send(e?.message || 'Failed to test webhook');
    }
});

// === Public API-key-authenticated JSON API (/api/v1) ===
// The rest of /api/v1 lives in projectApiRoutes.ts.

// Current status + uptime + recent incidents for the key's project. Requires the GET_STATUS
// permission. Leader-only (health samples and incidents live in the leader DB); followers forward.
apiKeyRouter.get('/api/v1/status', async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const auth = await authenticateApiKey(extractApiKey(req.headers));
        if (!auth) return void res.status(401).json({ error: 'Invalid or revoked API key' });
        if (!auth.permissions.includes(ApiKeyPermission.GET_STATUS)) return void res.status(403).json({ error: 'API key lacks the get_status permission' });
        if (auth.scope !== ApiKeyScope.PROJECT) return void res.status(400).json({ error: 'Name a project: /api/v1/projects/<id>/status' });
        const { window } = req.query as Record<string, string>;
        const health = await getProjectHealthSummary(auth.projectId, window);
        const incidents = await getRecentIncidents(auth.projectId, 10);
        res.status(200).json({ projectId: auth.projectId, health, incidents });
    } catch (e: any) {
        res.status(400).json({ error: e?.message || 'Failed to load status' });
    }
});

// === Internal cluster routes (cluster-secret authenticated) ===
// A node announces itself (and its current IP) to the leader; returns the registry snapshot.
internalRouter.post('/cluster/register', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        await registerNode(req.body);
        res.status(200).json(await getRegistry());
    } catch (e: any) {
        res.status(400).json({ ok: false, error: e.message });
    }
});

internalRouter.post('/cluster/deregister', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    await deregisterNode(req.body?.nodeId);
    res.status(200).json({ ok: true });
});

// Streams the leader's NSM source tree so a joining follower can install without cloning from
// GitHub. Secret-gated; excludes secrets and build artifacts.
internalRouter.get('/install/bundle.tgz', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const excludes = ['node_modules', '.git', '.env', '.env.local', '.devdata', 'coverage', 'dist'];
    const args = ['czf', '-', ...excludes.flatMap((e) => ['--exclude', e]), '-C', config.nsmRepoDir, '.'];
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', 'attachment; filename="bundle.tgz"');
    const tar = spawn('tar', args);
    tar.stdout.pipe(res);
    tar.stderr.on('data', (d) => routeLog.error({ action: 'bundle_tar_stderr', out: d.toString() }, 'bundle tar stderr'));
    tar.on('error', (e) => {
        routeLog.error({ action: 'bundle_tar_spawn_failed', err: serializeError(e) }, 'failed to spawn tar for bundle');
        if (!res.headersSent) res.status(500);
        res.end();
    });
});

// Mints a short-lived, repo-scoped GitHub App installation token for a follower to clone a private
// app repo. Leader-only (only the leader holds the App private key); secret-gated. The token is
// never logged.
internalRouter.post('/cluster/git-token', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    if (!isGithubAppConfigured()) return void res.status(501).send('GitHub App not configured');
    const { repoOwner, repoName } = req.body || {};
    if (!repoOwner || !repoName) return void res.status(400).send('repoOwner + repoName required');
    try {
        res.status(200).json(await mintInstallationToken(String(repoOwner), String(repoName)));
    } catch (e: any) {
        routeLog.error({ action: 'git_token_mint_failed', repoOwner, repoName, err: serializeError(e) }, `failed to mint git token for ${repoOwner}/${repoName}`);
        res.status(502).send('failed to mint installation token');
    }
});

// Hands the shared git deploy private key to a joining follower so it can clone app repos. This is
// deliberately secret-gated: the cluster secret is the join credential.
internalRouter.get('/cluster/deploy-key', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    try {
        const key = await fs.promises.readFile(gitSshKeyPath(), 'utf-8');
        res.setHeader('Content-Type', 'text/plain');
        res.status(200).send(key);
    } catch (e) {
        routeLog.error({ action: 'read_deploy_key_error', err: serializeError(e) }, 'error reading deploy key');
        res.status(404).send('deploy key not found');
    }
});

// Follower pull: returns the desired deployments assigned to a node + the registry snapshot.
internalRouter.post('/node/desired', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const nodeId = String(req.body?.nodeId || '');
    const deployments = await getDesiredDeploymentsAssignedToModel(nodeId);
    res.status(200).json({ deployments, registry: (await getRegistry()).nodes });
});

// Deployment log updates reported by owning nodes -> stored by the leader.
internalRouter.post('/cluster/log', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const { logId, status, log } = req.body || {};
    if (logId) await updateDeploymentLog(logId, status, log || '');
    res.status(200).json(undefined);
});

// A node reports its new (blue) generation ready -> leader promotes it (flips nginx to the new
// ports) and deactivates superseded instances.
internalRouter.post('/cluster/deploy-ready', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const { projectId, generation, nodeId } = req.body || {};
    if (!projectId || typeof generation !== 'number') return void res.status(400).send('projectId + generation required');
    await promoteDeployment(String(projectId), generation, String(nodeId || ''));
    res.status(200).json(undefined);
});

// Status gossip from nodes -> cached by the leader.
internalRouter.post('/cluster/status-report', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    await ingestReport(req.body as NodeStatusReport);
    res.status(200).json(undefined);
});

// Leader asks a node to allocate ports + ensure directories for a deployment.
internalRouter.post('/node/plan', requireClusterSecret, async (req, res) => {
    const { proxyCount, dirs, excludePorts } = req.body || {};
    res.status(200).json(await planLocally(proxyCount || 0, dirs || {}, excludePorts || []));
});

// Leader asks a node to purge a deleted project: tear down containers + deploy dir, then archive
// (rename) the persistent dir. Fire-and-forget: teardown can take minutes, past the RPC timeout.
internalRouter.post('/node/purge-project', requireClusterSecret, async (req, res) => {
    const { projectId } = req.body || {};
    res.status(200).json(undefined);
    if (projectId) void purgeProjectLocal(String(projectId));
});

// Leader asks a node to tear down a project without archiving its persistent dir (teardown, not
// delete). Fire-and-forget: teardown can take minutes, past the RPC timeout.
internalRouter.post('/node/teardown-project', requireClusterSecret, async (req, res) => {
    const { projectId } = req.body || {};
    res.status(200).json(undefined);
    if (projectId) void teardownProjectLocal(String(projectId));
});

// Leader asks a node to run a fresh disk-usage scan now and return its storage spec. The scan also
// refreshes this node's Prometheus gauge so the on-demand snapshot lands in the time series.
internalRouter.post('/node/disk-snapshot', requireClusterSecret, async (_req, res) => {
    try {
        res.status(200).json(await collectDiskUsage());
    } catch (e: any) {
        routeLog.error({ action: 'disk_snapshot_error', err: serializeError(e) }, 'error collecting disk snapshot');
        res.status(500).send(e?.message);
    }
});

// === File explorer node-side RPCs (cluster-secret gated) ===
// Invoked only by the leader for a project whose worker node is this node. They accept a root id +
// relative path (never an absolute path); fileAccess.ts enforces symlink-free containment. The JSON
// ops answer 200 with a {ok,...} envelope so a FileAccessError code survives the leader's RPC client.
internalRouter.post('/node/files-list', requireClusterSecret, async (req, res) => {
    const { projectId, root, path: relPath } = req.body || {};
    const parsed = parseRootId(String(root || ''));
    if (!parsed) return void res.status(200).json({ ok: false, code: 'not_found' });
    try {
        const result = await listDirectoryLocal(String(projectId), parsed, String(relPath || ''));
        res.status(200).json({ ok: true, result });
    } catch (e) {
        if (e instanceof FileAccessError) return void res.status(200).json({ ok: false, code: e.code });
        fileLog.error({ action: 'node_files_list_error', err: serializeError(e) }, 'node files-list failed');
        res.status(500).send();
    }
});

internalRouter.post('/node/file-read', requireClusterSecret, async (req, res) => {
    const { projectId, root, path: relPath } = req.body || {};
    const parsed = parseRootId(String(root || ''));
    if (!parsed) return void res.status(200).json({ ok: false, code: 'not_found' });
    try {
        const result = await readFileLocal(String(projectId), parsed, String(relPath || ''));
        res.status(200).json({ ok: true, result });
    } catch (e) {
        if (e instanceof FileAccessError) return void res.status(200).json({ ok: false, code: e.code });
        fileLog.error({ action: 'node_file_read_error', err: serializeError(e) }, 'node file-read failed');
        res.status(500).send();
    }
});

// Raw byte stream for the leader's proxy. Streams with Range support and real HTTP status codes
// (403/404/413) which the leader forwards verbatim.
internalRouter.get('/node/file-raw', requireClusterSecret, async (req, res) => {
    const { projectId, root, path: relPath } = req.query as Record<string, string>;
    const parsed = parseRootId(String(root || ''));
    if (!parsed) return void res.status(404).send('unknown root');
    try {
        const data = await openFileStreamLocal(String(projectId), parsed, String(relPath || ''), req.headers['range'] as string | undefined);
        sendRawStream(res, data);
    } catch (e) {
        mapFileError(res, e);
    }
});

// Leader asks the owning node to cancel an in-flight deployment: SIGKILL the build so it stops
// immediately (its failure/rollback path then tears down the partial generation).
internalRouter.post('/node/cancel-deploy', requireClusterSecret, async (req, res) => {
    const { projectId } = req.body || {};
    if (projectId) cancelLocalDeployment(String(projectId));
    res.status(200).json(undefined);
});

// Leader reads this node's editable env config (secrets masked to length). Cluster-secret gated;
// runs on the target node so its own env file is the source. POST (with empty body) to match the
// postToNode RPC client.
internalRouter.post('/node/config-values', requireClusterSecret, async (_req, res) => {
    try {
        res.status(200).json(readLocalConfig());
    } catch (e: any) {
        routeLog.error({ action: 'node_config_read_error', err: serializeError(e) }, 'failed to read local node config');
        res.status(500).send(e?.message);
    }
});

// Leader instructs this node to write its env file and restart. Validated locally, then the restart
// is scheduled after the response flushes.
internalRouter.post('/node/config-apply', requireClusterSecret, async (req, res) => {
    try {
        applyLocalConfig(req.body);
        res.status(200).json({ ok: true });
    } catch (e: any) {
        routeLog.error({ action: 'node_config_apply_error', err: serializeError(e) }, 'failed to apply local node config');
        res.status(400).send(e?.message || 'Failed to apply config');
    }
});

// Lightweight liveness probe used by the leader to confirm a node restarted. Reports process uptime
// so a restart is detectable as an uptime reset.
internalRouter.post('/node/ping', requireClusterSecret, async (_req, res) => {
    res.status(200).json({ ok: true, version: config.commit || config.version, uptimeMs: Math.round(process.uptime() * 1000) });
});

// CI/CD sets the desired NSM version (leader records it; rollout is orchestrated).
internalRouter.post('/cluster/self-update', requireClusterSecret, async (req, res) => {
    if (!requireLeader(req, res)) return;
    const { version, artifactRef } = req.body || {};
    if (!version || !artifactRef) return void res.status(400).send('version + artifactRef required');
    await setDesiredNsmVersion(version, artifactRef);
    res.status(200).json(undefined);
});

// A node is instructed to upgrade itself.
internalRouter.post('/cluster/apply-update', requireClusterSecret, async (req, res) => {
    const { artifactRef } = req.body || {};
    res.status(200).json(undefined);
    if (artifactRef) void applyUpdateInstruction(artifactRef);
});

// === Dev/test-only helpers (disabled in production) ===
internalRouter.post('/cluster/dev-propose', requireClusterSecret, async (req, res) => {
    if (config.production) return void res.status(404).send();
    if (!requireLeader(req, res)) return;
    try {
        await cluster.propose(req.body);
        res.status(200).json({ ok: true });
    } catch (e: any) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

internalRouter.get('/cluster/dev-dump', requireClusterSecret, async (_req, res) => {
    if (config.production) return void res.status(404).send();
    const projects = await getAllProjects();
    const nodes = await getAllNodesModel();
    res.status(200).json({ nodeId: config.nodeId, isLeader: cluster.isLeader(), leader: cluster.leaderAddress(), projectIds: projects.map((p) => p.id), nodeIds: nodes.map((n) => n.nodeId) });
});

export { publicRouter, privateRouter, internalRouter, apiKeyRouter };
