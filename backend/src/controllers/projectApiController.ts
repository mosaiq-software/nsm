import {
    ConfigLocation,
    DeploymentState,
    DynamicEnvVariableFields,
    NginxConfigLocationType,
    Project,
    ProjectInstance,
    ProxyConfigLocation,
    RedirectConfigLocation,
    Secret,
    ServerConfig,
    StaticConfigLocation,
} from '@mosaiq/nsm-common/types';
import { parseDynamicVariablePath, stringifyDynamicVariablePath } from '@mosaiq/nsm-common/secretUtil';
import { getProject, setProjectAssignment, syncProjectToRepoData, updateProject } from './projectController';
import { updateEnvironmentVariable } from './secretController';
import { cancelDeploy } from './deployController';
import { enqueueDeploy } from './deployQueue';
import { getProjectInstance } from './projectInstanceController';
import { listProjectDomains } from './domainsController';
import { queryStructuredLogs } from './observabilityController';
import { isOwnerInstalled } from './authz';
import { getAllProjectsModel } from '@/persistence/projectPersistence';
import { getAllNodesModel } from '@/persistence/nodePersistence';
import { getAllCertsModel } from '@/persistence/certPersistence';
import { dashboardDomain } from '@/reconcile/dashboardIngress';

// What an API key can see and do to its one project. Everything a caller sends ends up in nginx
// config or a .env file, so it is all checked here, and no secret value is ever returned.

export class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string
    ) {
        super(message);
    }
}
const bad = (message: string): ApiError => new ApiError(400, message);

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/;
const URL_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const REDIRECT = /^https?:\/\/[A-Za-z0-9._~:/?#@!&*+,=%-]{1,500}$/;

const load = async (projectId: string): Promise<Project> => {
    const project = await getProject(projectId);
    if (!project) throw new ApiError(404, 'Project not found');
    return project;
};

// === Hiding secrets ===

// Replaces any typed-in value with its name. Linked values (ports, domains, paths) aren't secret,
// and very short ones would blank out ordinary words.
export const maskSecrets = (text: string, secrets: Secret[] = []): string =>
    secrets
        .filter((s) => !s.variable && s.secretValue.length >= 6)
        .sort((a, b) => b.secretValue.length - a.secretValue.length)
        .reduce((out, s) => out.split(s.secretValue).join(`[${s.secretName}]`), text);

// === Reading ===

const describeLink = (value: string, project: Project): { from: string; domain?: string; path?: string } | null => {
    try {
        const v = parseDynamicVariablePath(value);
        const server = project.nginxConfig?.servers.find((s) => s.serverId === v.serverId);
        const location = server?.locations.find((l) => l.locationId === v.locationId);
        const from = Object.entries(LINKS).find(([, field]) => field === v.field)?.[0] ?? v.field;
        return { from, ...(server ? { domain: server.domain } : {}), ...(location ? { path: location.path } : {}) };
    } catch {
        return null;
    }
};

export const describeProject = async (projectId: string) => {
    const project = await load(projectId);
    const certs = new Set((await getAllCertsModel()).map((c) => c.domain));
    const secrets = project.secrets || [];
    return {
        id: project.id,
        repo: `${project.repoOwner}/${project.repoName}`,
        branch: project.repoBranch,
        state: project.state,
        changedSinceDeploy: !!project.dirtyConfig,
        hasDockerCompose: !!project.hasDockerCompose,
        node: project.workerNodeId || null,
        nodes: (await getAllNodesModel()).map((n) => n.nodeId),
        services: (project.services || []).map((s) => s.serviceName),
        env: secrets.map((s) => ({
            name: s.secretName,
            set: !!s.secretValue,
            link: s.variable ? describeLink(s.secretValue, project) : undefined,
            hint: s.secretPlaceholder,
            comment: s.comment,
        })),
        missingEnv: secrets.filter((s) => !s.secretValue).map((s) => s.secretName),
        domains: (project.nginxConfig?.servers || []).map((s) => ({
            domain: s.domain,
            hasCertificate: certs.has(s.domain),
            routes: s.locations.map((l) => ({
                path: l.path,
                type: l.type,
                ...(l.type === NginxConfigLocationType.PROXY ? { readinessPath: l.readinessPath, websocketSupport: l.websocketSupport, timeout: l.timeout, maxClientBodySizeMb: l.maxClientBodySizeMb } : {}),
                ...(l.type === NginxConfigLocationType.STATIC ? { spa: l.spa } : {}),
                ...(l.type === NginxConfigLocationType.REDIRECT ? { target: l.target } : {}),
            })),
        })),
    };
};

// === Configuring ===

export const syncProject = async (projectId: string) => {
    await load(projectId);
    await syncProjectToRepoData(projectId);
    return describeProject(projectId);
};

const LINKS: Record<string, DynamicEnvVariableFields> = {
    volume: DynamicEnvVariableFields.VOLUME,
    node: DynamicEnvVariableFields.WORKER_NODE_ID,
    domain: DynamicEnvVariableFields.DOMAIN,
    url: DynamicEnvVariableFields.URL,
    path: DynamicEnvVariableFields.PATH,
    port: DynamicEnvVariableFields.PORT,
    directory: DynamicEnvVariableFields.DIRECTORY,
    target: DynamicEnvVariableFields.TARGET,
};
const LINK_ROUTE: Record<string, NginxConfigLocationType> = {
    port: NginxConfigLocationType.PROXY,
    directory: NginxConfigLocationType.STATIC,
    target: NginxConfigLocationType.REDIRECT,
};

const resolveLink = (name: string, link: Record<string, unknown>, project: Project): string => {
    const from = String(link.from ?? '');
    const field = Object.prototype.hasOwnProperty.call(LINKS, from) ? LINKS[from] : undefined;
    if (!field) throw bad(`${name}: "from" must be one of ${Object.keys(LINKS).join(', ')}`);
    if (from === 'volume' || from === 'node') return stringifyDynamicVariablePath(project.id, undefined, undefined, field);
    const server = project.nginxConfig?.servers.find((s) => s.domain === link.domain);
    if (!server) throw bad(`${name}: this project has no domain "${String(link.domain)}"`);
    if (from === 'domain') return stringifyDynamicVariablePath(project.id, server.serverId, undefined, field);
    const path = link.path ?? '/';
    const location = server.locations.find((l) => l.path === path);
    if (!location) throw bad(`${name}: ${server.domain} has no route "${String(path)}"`);
    if (LINK_ROUTE[from] && location.type !== LINK_ROUTE[from]) throw bad(`${name}: "${from}" needs a ${LINK_ROUTE[from]} route`);
    return stringifyDynamicVariablePath(project.id, server.serverId, location.locationId, field);
};

export const setEnv = async (projectId: string, values: unknown): Promise<{ set: string[] }> => {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw bad('Send { "values": { "NAME": "value" } }');
    const project = await load(projectId);
    // Check everything before writing anything, so a bad entry never leaves half of them set.
    const updates = Object.entries(values as Record<string, unknown>).map(([name, value]): Secret => {
        const current = project.secrets?.find((s) => s.secretName === name);
        if (!ENV_NAME.test(name) || !current) throw bad(`${name} isn't a variable in this repo. Add it to .env.sample, push, then sync.`);
        if (typeof value === 'string') {
            // eslint-disable-next-line no-control-regex
            if (/[\u0000-\u001f\u007f]/.test(value)) throw bad(`${name}: a value must be a single line`);
            if (value.length > 8192) throw bad(`${name}: that value is too long`);
            return { ...current, secretValue: value, variable: false };
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) return { ...current, secretValue: resolveLink(name, value as Record<string, unknown>, project), variable: true };
        throw bad(`${name}: a value must be text, or a link like { "from": "volume" }`);
    });
    for (const secret of updates) await updateEnvironmentVariable(projectId, secret);
    return { set: updates.map((s) => s.secretName) };
};

const wholeNumber = (value: unknown, name: string, max: number): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw bad(`${name} must be a whole number from 1 to ${max}`);
    return value;
};

const buildRoute = (route: Record<string, unknown>, existing: ServerConfig | undefined): ConfigLocation => {
    const path = route?.path;
    if (typeof path !== 'string' || !URL_PATH.test(path)) throw bad('Each route needs a path like "/" or "/api"');
    const old = existing?.locations.find((l) => l.path === path && l.type === route.type);
    // Keeping the ID keeps any variables linked to this route.
    const base = { locationId: old?.locationId ?? crypto.randomUUID(), path };
    if (route.type === NginxConfigLocationType.PROXY) {
        const readinessPath = route.readinessPath ?? undefined;
        if (readinessPath !== undefined && (typeof readinessPath !== 'string' || !URL_PATH.test(readinessPath))) throw bad('readinessPath must look like "/healthz"');
        const proxy: ProxyConfigLocation = {
            ...base,
            type: NginxConfigLocationType.PROXY,
            proxyPass: '', // filled in at deploy
            websocketSupport: route.websocketSupport === true,
            timeout: wholeNumber(route.timeout, 'timeout', 3600),
            maxClientBodySizeMb: wholeNumber(route.maxClientBodySizeMb, 'maxClientBodySizeMb', 10_000),
            readinessPath,
        };
        return proxy;
    }
    if (route.type === NginxConfigLocationType.STATIC) {
        const fixed: StaticConfigLocation = { ...base, type: NginxConfigLocationType.STATIC, serveDir: '', spa: route.spa === true, explicitCors: route.explicitCors === true };
        return fixed;
    }
    if (route.type === NginxConfigLocationType.REDIRECT) {
        if (typeof route.target !== 'string' || !REDIRECT.test(route.target)) throw bad('A redirect needs a target like "https://example.com"');
        const redirect: RedirectConfigLocation = { ...base, type: NginxConfigLocationType.REDIRECT, target: route.target };
        return redirect;
    }
    throw bad('A route type must be proxy, static or redirect. Custom nginx config can only be written in the dashboard.');
};

const claimed = (conf: { servers?: ServerConfig[] }, domain: string): boolean =>
    (conf.servers || []).some((s) => {
        const other = s.domain.toLowerCase();
        return other === domain || (s.wildcardSubdomain && domain.endsWith(`.${other}`));
    });

export const setDomain = async (projectId: string, rawDomain: string, routes: unknown) => {
    const domain = rawDomain.toLowerCase();
    if (!HOSTNAME.test(domain)) throw bad(`"${rawDomain}" isn't a domain name`);
    if (!Array.isArray(routes) || !routes.length || routes.length > 50) throw bad('Send { "routes": [{ "path": "/", "type": "proxy" }] }');
    const project = await load(projectId);

    if (dashboardDomain()?.toLowerCase() === domain) throw new ApiError(409, 'The NSM dashboard uses that domain');
    for (const other of await getAllProjectsModel()) {
        if (other.id !== projectId && claimed(JSON.parse(other.nginxConfigJson || '{}'), domain)) throw new ApiError(409, 'Another project uses that domain');
    }
    const owned = await listProjectDomains(projectId);
    if (owned.length && !owned.some((zone) => domain === zone.toLowerCase() || domain.endsWith(`.${zone.toLowerCase()}`))) throw new ApiError(403, `That domain isn't one of this team's: ${owned.join(', ')}`);

    const servers = project.nginxConfig?.servers || [];
    const existing = servers.find((s) => s.domain.toLowerCase() === domain);
    if (existing?.locations.some((l) => l.type === NginxConfigLocationType.CUSTOM)) throw new ApiError(409, 'That domain has custom nginx config, so change it in the dashboard');
    const locations = routes.map((r) => buildRoute(r as Record<string, unknown>, existing));
    if (new Set(locations.map((l) => l.path)).size !== locations.length) throw bad('Two routes have the same path');

    const server: ServerConfig = { serverId: existing?.serverId ?? crypto.randomUUID(), domain, wildcardSubdomain: existing?.wildcardSubdomain ?? false, locations };
    await updateProject(projectId, { nginxConfig: { servers: existing ? servers.map((s) => (s === existing ? server : s)) : [...servers, server] } });
    return describeProject(projectId);
};

export const setNode = async (projectId: string, nodeId: unknown) => {
    const project = await load(projectId);
    if (!(await getAllNodesModel()).some((n) => n.nodeId === nodeId)) throw bad('There is no node with that ID');
    // A project's stored data stays on its machine, so moving it is left to a person.
    if (project.workerNodeId && project.workerNodeId !== nodeId) throw new ApiError(409, `This project is on ${project.workerNodeId}. Move it in the dashboard, because its data won't move with it.`);
    if (!project.workerNodeId) await setProjectAssignment(projectId, nodeId as string);
    return describeProject(projectId);
};

// === Deploying ===

const RUNNING = [DeploymentState.QUEUED, DeploymentState.DEPLOYING];

const summarize = (i: Pick<ProjectInstance, 'id' | 'state' | 'created' | 'lastUpdated' | 'deployDurationMs'>) => ({
    id: i.id,
    state: i.state,
    finished: !RUNNING.includes(i.state),
    created: i.created,
    lastUpdated: i.lastUpdated,
    durationMs: i.deployDurationMs,
});

export const startDeploy = async (projectId: string): Promise<{ deployId: string }> => {
    const project = await load(projectId);
    if (!project.workerNodeId) throw new ApiError(409, 'Pick a node first');
    if (!(await isOwnerInstalled(project.repoOwner))) throw new ApiError(409, `The NSM GitHub App is not installed on ${project.repoOwner}`);
    const deployId = await enqueueDeploy(projectId);
    if (!deployId) throw new ApiError(500, 'The deploy could not be queued');
    return { deployId };
};

export const stopDeploy = async (projectId: string): Promise<{ cancelled: boolean }> => {
    const project = await load(projectId);
    // With nothing in flight, cancelDeploy clears the live deployment and takes the project offline.
    const latest = project.instances?.[0];
    if (!latest || !RUNNING.includes(latest.state)) return { cancelled: false };
    await cancelDeploy(projectId);
    return { cancelled: true };
};

export const listDeploys = async (projectId: string) => (await load(projectId)).instances?.slice(0, 20).map(summarize) ?? [];

export const getDeploy = async (projectId: string, deployId: string, after: number) => {
    const instance = await getProjectInstance(deployId);
    if (!instance || instance.projectId !== projectId) throw new ApiError(404, 'Deploy not found');
    const project = await load(projectId);
    const log = maskSecrets(instance.deploymentLog || '', project.secrets);
    const start = Number.isInteger(after) && after > 0 ? Math.min(after, log.length) : 0;
    return {
        ...summarize(instance),
        log: log.slice(start),
        next: log.length, // pass back as ?after= to get only what's new
        services: instance.services.map((s) => ({ name: s.serviceName, state: s.actualContainerState, expected: s.expectedContainerState })),
    };
};

export const getAppLogs = async (projectId: string, query: { minutes?: string; limit?: string; search?: string }) => {
    const project = await load(projectId);
    const minutes = Math.min(Math.max(Math.floor(Number(query.minutes)) || 15, 1), 24 * 60);
    const limit = Math.min(Math.max(Math.floor(Number(query.limit)) || 200, 1), 1000);
    const now = Date.now();
    const { entries } = await queryStructuredLogs({ selector: { projectId }, startNs: `${now - minutes * 60_000}000000`, endNs: `${now}000000`, limit });
    // Search what the caller is allowed to see. Searching the raw lines would let a key guess secrets.
    const search = query.search?.toLowerCase();
    return entries
        .map((e) => ({ ts: e.ts, service: e.labels.serviceName ?? e.labels.service, line: maskSecrets(e.line, project.secrets) }))
        .filter((e) => !search || e.line.toLowerCase().includes(search))
        .reverse(); // oldest first, like a terminal
};
