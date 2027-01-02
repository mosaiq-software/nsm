import { DockerCompose } from './dockerComposeTypes';

export interface Project {
    id: string;
    repoOwner: string;
    repoName: string;
    repoBranch?: string;
    state?: DeploymentState;
    // The raw deploy key. Only ever populated in the one-time create/rotate response; general reads
    // never include it (only the hash is stored at rest).
    deploymentKey?: string;
    // SHA-256 hex of the deploy key. Server-only: present on the in-memory project so update
    // round-trips preserve it, but stripped from every client response by redactProjectSecrets.
    deploymentKeyHash?: string;
    createdAt?: string;
    updatedAt?: string;
    allowCICD?: boolean;
    secrets?: Secret[];
    instances?: ProjectInstanceHeader[];
    timeout?: number;
    dirtyConfig?: boolean;
    nginxConfig?: ProjectNginxConfig;
    dockerCompose?: DockerCompose;
    services?: ProjectService[];
    workerNodeId?: string;
    hasDockerCompose?: boolean;
    hasDotenv?: boolean;
    // Per-project opt-out for zero-downtime (blue-green) deploys. Undefined inherits the global
    // default (ZERO_DOWNTIME_DEPLOYS, on by default); set to false to force in-place recreation.
    zeroDowntime?: boolean;
    // Snapshot of the managed CD configuration NSM provisioned for this project. Absent when no
    // managed CD exists.
    cicd?: CdConfig;
    // The shared GitHub repository webhook NSM registered for this project (ingest for CD and
    // notifications). Absent when no consumer has provisioned it. Never exposes the raw token.
    githubWebhook?: GithubWebhookRef;
    // Per-project resource allocation set by NSM admins. Advisory only (never enforced/blocked);
    // exceeding it notifies admins and team members. Absent means no allocation configured.
    resourceQuota?: ProjectResourceQuota;
}

// The single shared GitHub repository webhook NSM registers per project. It subscribes to every
// event; NSM decides per delivery whether to deploy, notify, or ignore. Inbound deliveries are
// authenticated by a URL path token whose SHA-256 hash is the only thing stored at rest.
export interface GithubWebhookRef {
    // Numeric id of the GitHub repository webhook (for update/removal).
    hookId: number;
    // SHA-256 hex of the delivery path token. The raw token is shown once at provisioning time.
    tokenHash: string;
}

// Admin-set advisory resource allocation for a project. Any subset may be set; an unset field means
// that resource is not capped. Canonical units: CPU cores, bytes for memory and storage.
export interface ProjectResourceQuota {
    cpuCores?: number;
    memoryBytes?: number;
    storageBytes?: number;
}

// Current measured resource usage for a project (CPU cores, bytes for memory and storage).
export interface ProjectResourceUsage {
    cpuCores: number;
    memoryBytes: number;
    storageBytes: number;
}
// Trigger types managed CD can react to. PUSH/PR_MERGE/RELEASE/TAG map to GitHub webhook events;
// SCHEDULE is driven by an NSM-side cron job on the leader (no webhook equivalent).
export enum CdTrigger {
    PUSH = 'push',
    PR_MERGE = 'pr_merge',
    RELEASE = 'release',
    TAG = 'tag',
    SCHEDULE = 'schedule',
}

// Snapshot of the managed CD that NSM provisioned for a project: a GitHub repository webhook (plus an
// optional internal schedule). Stored on the project so the UI can render current state and the
// backend can clean up on removal.
export interface CdConfig {
    managed: boolean;
    // Branch watched for PUSH triggers and, together with `branches`, the base branch for PR_MERGE.
    branch: string;
    triggers: CdTrigger[];
    // Branches watched for PUSH / PR_MERGE triggers. Defaults to [branch] when omitted.
    branches?: string[];
    // Glob for TAG triggers (e.g. "v*").
    tagPattern?: string;
    // Cron expression for SCHEDULE triggers.
    cron?: string;
    setupAt: number;
}

// Body for POST /project/:projectId/cicd/setup.
export interface CdSetupRequest {
    branch: string;
    triggers: CdTrigger[];
    branches?: string[];
    tagPattern?: string;
    cron?: string;
}

export interface Secret {
    projectId: string;
    secretName: string;
    secretValue: string;
    secretPlaceholder: string;
    variable: boolean;
    // Comments scraped from the project's .env file: the `#` lines directly above the variable plus
    // any inline trailing `#` comment. Shown as a subtitle in the UI. Only set for .env-sourced vars.
    comment?: string;
}

export interface ProjectInstanceHeader {
    id: string;
    projectId: string;
    workerNodeId: string;
    state: DeploymentState;
    created: number;
    lastUpdated: number;
    active: boolean;
    directories: FullDirectoryMap;
    // Epoch ms when this instance entered DEPLOYING (build start). Set by the leader on the
    // QUEUED -> DEPLOYING transition; used to compute deployDurationMs on success.
    deployStartedAt?: number;
    // Wall-clock build duration in ms (deployStartedAt -> DEPLOYED). Only set on a successful deploy,
    // so per-project rolling averages reflect real deploy time.
    deployDurationMs?: number;
}
export interface ProjectInstance extends ProjectInstanceHeader {
    deploymentLog: string;
    services: ProjectServiceInstance[];
}

export enum DeploymentState {
    READY = 'ready',
    QUEUED = 'queued',
    DEPLOYING = 'deploying',
    FAILED = 'failed',
    DEPLOYED = 'deployed',
    HEALTHY = 'healthy',
    DESTROYING = 'destroying',
    DESTROYED = 'destroyed',
    CANCELLED = 'cancelled',
}

export interface DeployableProject {
    projectId: string;
    repoOwner: string;
    repoName: string;
    repoBranch: string | undefined;
    timeout: number;
    logId: string;
    dotenv: string;
    compose: string;
    services: ProjectServiceInstance[];
}
export interface DeployableControlPlaneConfig {
    projectId: string;
    nginxConf: string;
    domainsToCertify: string[];
    logId: string;
}

export interface DeploymentLogUpdate {
    logId: string;
    status: DeploymentState;
    log: string;
}

// === Cluster membership / status (leader-hosted registry, no raft/VIP) ===
export interface ClusterNode {
    nodeId: string;
    address: string;
    apiPort: number;
    lastSeen: number;
    isLeader: boolean;
}

export enum NodeRole {
    LEADER = 'leader',
    FOLLOWER = 'follower',
}

// Transport protocol for a directly-forwarded (non-proxied) port reservation.
export enum PortProtocol {
    TCP = 'tcp',
    UDP = 'udp',
}

// A fixed host port on a specific node, reserved for exactly one project. Declared by an admin on a
// node's page to assert "this port+protocol is forwarded to this node for this project." NSM keeps
// the reserved port out of the dynamic proxy-port pool, injects `envVarName=port` into the project's
// deploy .env when it runs on this node, and can bind the port into DNS records (e.g. SRV data.port).
export interface PortReservation {
    id: string;
    nodeId: string;
    port: number;
    protocol: PortProtocol;
    projectId: string;
    envVarName: string;
    label?: string;
    created: number;
}

// Body for creating a port reservation on a node (node comes from the route path).
export interface CreatePortReservationBody {
    port: number;
    protocol: PortProtocol;
    projectId: string;
    envVarName: string;
    label?: string;
}

export interface NodeHealth {
    nodeId: string;
    reachable: boolean;
    nsmVersion: string;
    isLeader: boolean;
    lastSeen: number;
}

// A single project waiting in (or actively being processed by) the leader's deploy queue. Only the
// leader deploys, so the queue is leader-local; `instanceId` is the ProjectInstance/log id created
// at enqueue time so the UI can watch a deploy from the moment it is queued.
//
// When served to a user who lacks access to the entry's project, the entry is redacted to a
// placeholder that keeps only its position: `hidden` is true and `projectId`/`instanceId`/timestamps
// are cleared. This lets the UI show honest queue counts without leaking other teams' project ids.
export interface DeployQueueEntry {
    projectId: string;
    instanceId: string;
    enqueuedAt: number;
    hidden?: boolean;
    // Estimates derived from per-project rolling averages of recent successful deploys. All optional:
    // absent when the project has no deploy history yet (or the entry is redacted).
    //   estimatedDeployMs - how long this item's own deploy is expected to take.
    //   estimatedWaitMs   - time until this item reaches the top of the queue and begins deploying
    //                       (0 for the item that is currently deploying).
    //   avgSampleCount    - how many past deploys the estimate is based on (0 = fell back to a default).
    estimatedDeployMs?: number;
    estimatedWaitMs?: number;
    avgSampleCount?: number;
}

// Snapshot of the leader's deploy queue: at most one entry occupies the leader's planning slot
// (`active`), the rest wait in `queued` order. `deploying` lists the instances actually being built
// on their assigned nodes (ProjectInstances in DEPLOYING state) - this outlives the brief planning
// slot, so the UI can pin a "Deploying" row for the whole build.
export interface DeployQueueState {
    active: (DeployQueueEntry & { startedAt: number }) | null;
    queued: DeployQueueEntry[];
    deploying: (DeployQueueEntry & { startedAt: number })[];
}

export interface ClusterStatus {
    leaderId: string | null;
    nodes: ClusterNode[];
    health: NodeHealth[];
    desiredNsmVersion: string | null;
    deployQueue?: DeployQueueState;
}

export interface NodeContainerStatus {
    serviceInstanceId: string;
    state: DockerStatus;
    containerId?: string;
}

export interface NodeStatusReport {
    nodeId: string;
    nsmVersion: string;
    healthy: boolean;
    currentAddress: string;
    apiPort: number;
    containers: NodeContainerStatus[];
    ts: number;
}

export enum NginxConfigLocationType {
    STATIC = 'static',
    PROXY = 'proxy',
    REDIRECT = 'redirect',
    CUSTOM = 'custom',
}

export interface StaticConfigLocation {
    locationId: string;
    type: NginxConfigLocationType.STATIC;
    path: string;
    serveDir: string;
    spa: boolean;
    explicitCors: boolean;
}
export interface ProxyConfigLocation {
    locationId: string;
    type: NginxConfigLocationType.PROXY;
    path: string;
    proxyPass: string;
    websocketSupport: boolean;
    timeout?: number;
    maxClientBodySizeMb?: number;
    replications?: number;
    // Optional HTTP path probed on the newly allocated port during a zero-downtime deploy to decide
    // the new generation is ready before nginx is flipped to it. When unset, a TCP connect is used.
    readinessPath?: string;
}
export interface RedirectConfigLocation {
    locationId: string;
    type: NginxConfigLocationType.REDIRECT;
    path: string;
    target: string;
}
export interface CustomConfigLocation {
    locationId: string;
    type: NginxConfigLocationType.CUSTOM;
    path: string;
    content: string;
}
export type ConfigLocation = StaticConfigLocation | ProxyConfigLocation | RedirectConfigLocation | CustomConfigLocation;
export interface ServerConfig {
    serverId: string;
    domain: string;
    wildcardSubdomain: boolean;
    locations: ConfigLocation[];
}

export interface ProjectNginxConfig {
    servers: ServerConfig[];
}

export enum UpperDynamicEnvVariableType {
    GENERAL = 'general',
    DOMAIN = 'domain',
}
export type DynamicEnvVariableType = UpperDynamicEnvVariableType | NginxConfigLocationType;
export enum DynamicEnvVariableFields {
    WORKER_NODE_ID = 'WorkerNodeId',
    DOMAIN = 'Domain',
    URL = 'URL',
    PATH = 'Path',
    DIRECTORY = 'Directory',
    PORT = 'Port',
    TARGET = 'Target',
    VOLUME = 'Volume',
}
export interface DynamicEnvVariable {
    path: string;
    type: DynamicEnvVariableType;
    placeholder?: string;
}

export type DirectoryBase = 'persistent' | 'deploy';
export interface RelativeDirectoryMap {
    [dynVarPath: string]: { relPath: string; base?: DirectoryBase };
}
export interface FullDirectoryMap {
    [dynVarPath: string]: { fullPath: string };
}

// === Container file explorer (Monitoring > Files) ===
// A browse/read is scoped to one of a project's roots, identified by a serialized id (never an
// absolute path). The worker node resolves the id to an on-disk base itself, so the client can
// never address anything outside the project's own directories.
export type FileRootKind = 'volume' | 'web';
export interface FileRootInfo {
    id: string; // 'volume' | `web:${serverId}:${locationId}`
    kind: FileRootKind;
    label: string; // e.g. 'Volume' or 'Web: example.com /assets'
}

// 'symlink' entries are surfaced for visibility only; they are NEVER navigable or readable
// (symlinks are disallowed outright because they can escape the project's directories).
export type FileEntryType = 'file' | 'dir' | 'symlink' | 'other';
export interface FileEntry {
    name: string;
    type: FileEntryType;
    size: number; // bytes; 0 for dirs and symlinks
    mtimeMs: number;
}

export interface DirectoryListing {
    rootId: string;
    path: string; // normalized relative path within root ('' = root top)
    entries: FileEntry[];
    truncated: boolean; // entries capped at MAX_DIR_ENTRIES
}

// Always returns the available roots; `listing` is null at the virtual top level (root picker).
export interface FileBrowseResult {
    projectId: string;
    workerNodeId: string | null; // null when the project is not yet deployed anywhere
    roots: FileRootInfo[];
    listing: DirectoryListing | null;
}

export type FileClass = 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'binary';
export interface FileContent {
    rootId: string;
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    fileClass: FileClass;
    mimeType: string;
    // Text files only (<= TEXT_PREVIEW_MAX): inline UTF-8 content.
    text?: string;
    truncated?: boolean; // text clipped at the cap
    language?: string; // derived from extension, for syntax highlighting
    // True when the file can be shown (text inline, or media/pdf fetched via the raw endpoint).
    // False for unreadable/oversize binaries, which the UI offers as a download only.
    previewAvailable: boolean;
}

export enum UriStatus {
    UNKNOWN = 'unknown', // initial state, not yet checked
    REACHABLE = 'reachable', // last check was successful, 100-300
    UNREACHABLE = 'unreachable', // last check failed
    ERROR = 'error', // last check resulted in an error 400-599
}
export enum DockerStatus {
    UNKNOWN = 'unknown', // initial state, not yet checked
    CREATED = 'created', // A container that has never been started.
    RUNNING = 'running', // A running container, started by either docker start or docker run.
    PAUSED = 'paused', // A paused container. See docker pause.
    RESTARTING = 'restarting', // A container which is starting due to the designated restart policy for that container.
    EXITED = 'exited', // A container which is no longer running. For example, the process inside the container completed or the container was stopped using the docker stop command.
    REMOVING = 'removing', // A container which is in the process of being removed. See docker rm.
    DEAD = 'dead', // A "defunct" container; for example, a container that was only partially removed because resources were kept busy by an external process. dead containers cannot be (re)started, only removed.
}

export interface ProjectService {
    serviceName: string;
    expectedContainerState: DockerStatus;
}
export interface ProjectServiceInstance extends ProjectService {
    instanceId: string;
    projectInstanceId: string;
    containerId: string | undefined;
    actualContainerState: DockerStatus;
    containerLogs: string;
    created: number;
    lastUpdated: number;
}

// === Project health / uptime tracking ===
// Deliberately generic (not tied to a single consumer) so the same samples can later drive
// deploy-readiness in addition to the status page and public API.
export enum HealthCheckType {
    URL = 'url', // HTTP/TLS probe of a public URL the project serves
    CONTAINER = 'container', // container actual-vs-expected state (from status gossip)
}

export enum HealthStatus {
    UP = 'up', // serving normally
    DEGRADED = 'degraded', // answering but impaired (e.g. TLS cert problem)
    DOWN = 'down', // not serving
    UNKNOWN = 'unknown', // no data yet
}

// One recorded observation of a single check target at a point in time.
export interface ProjectHealthSample {
    id: string;
    projectId: string;
    checkType: HealthCheckType;
    target: string; // full URL for URL checks; service name for container checks
    status: HealthStatus;
    latencyMs?: number;
    detail?: string;
    ts: number;
}

// A downsampled aggregate of many raw samples for one check target over a fixed time bucket
// (hourly). Raw samples are kept only short-term; closed hours are rolled up into these compact
// rows for long-term retention. `upSamples` uses the same "not DOWN/UNKNOWN" rule as live uptime,
// so aggregated ratios match the raw calculation.
export interface ProjectHealthRollup {
    id: string; // deterministic: `${projectId}|${checkType}|${target}|${bucketStart}`
    projectId: string;
    checkType: HealthCheckType;
    target: string;
    bucketStart: number; // epoch ms of the bucket's start (aligned to granularityMs)
    granularityMs: number;
    total: number;
    upSamples: number;
    degradedSamples: number;
    downSamples: number;
    sumLatencyMs: number;
    latencyCount: number;
}

// The latest observed state of a single check target (drives the current-status cards).
export interface ProjectHealthCheck {
    checkType: HealthCheckType;
    target: string;
    status: HealthStatus;
    latencyMs?: number;
    detail?: string;
    ts: number;
}

export type UptimeWindowKey = '24h' | '7d' | '30d' | '90d';

// Uptime ratio ("nines") over a rolling window.
export interface UptimeWindowSummary {
    window: UptimeWindowKey;
    uptimeRatio: number; // 0..1 (fraction of samples not DOWN)
    sampleCount: number;
}

// One heatmap cell: aggregated health over a contiguous time bucket.
export interface UptimeBucket {
    start: number;
    end: number;
    status: HealthStatus;
    upRatio: number; // 0..1
    sampleCount: number;
}

// Everything the status page and public API need for one project.
export interface ProjectHealthSummary {
    projectId: string;
    overall: HealthStatus;
    checks: ProjectHealthCheck[];
    windows: UptimeWindowSummary[];
    buckets: UptimeBucket[];
    bucketWindow: UptimeWindowKey;
    generatedAt: number;
}

// === Incidents & scheduled maintenance ===
// An incident is an unplanned disruption; a maintenance is a planned (often future-dated) one.
export enum IncidentKind {
    INCIDENT = 'incident',
    MAINTENANCE = 'maintenance',
}

// Incident lifecycle mirrors incident.io-style status pages. The first four apply to incidents; the
// last three to scheduled maintenance.
export enum IncidentStatus {
    INVESTIGATING = 'investigating',
    IDENTIFIED = 'identified',
    MONITORING = 'monitoring',
    RESOLVED = 'resolved',
    SCHEDULED = 'scheduled',
    IN_PROGRESS = 'in_progress',
    COMPLETED = 'completed',
}

export enum IncidentImpact {
    NONE = 'none',
    MINOR = 'minor',
    MAJOR = 'major',
    CRITICAL = 'critical',
}

export interface Incident {
    id: string;
    projectId: string;
    kind: IncidentKind;
    title: string;
    status: IncidentStatus;
    impact: IncidentImpact;
    startedAt: number;
    resolvedAt?: number;
    // Planned maintenance window (only for kind === MAINTENANCE).
    scheduledStart?: number;
    scheduledEnd?: number;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
}

// A timeline entry appended to an incident (status change + human-readable note).
export interface IncidentUpdate {
    id: string;
    incidentId: string;
    status: IncidentStatus;
    body: string;
    createdBy: string;
    createdAt: number;
}

export interface IncidentWithUpdates {
    incident: Incident;
    updates: IncidentUpdate[];
}

export interface CreateIncidentBody {
    kind: IncidentKind;
    title: string;
    impact: IncidentImpact;
    status: IncidentStatus;
    body?: string; // optional initial timeline note
    startedAt?: number;
    scheduledStart?: number;
    scheduledEnd?: number;
}

export interface AddIncidentUpdateBody {
    status: IncidentStatus;
    body: string;
}

export interface UpdateIncidentBody {
    title?: string;
    impact?: IncidentImpact;
    status?: IncidentStatus;
    scheduledStart?: number;
    scheduledEnd?: number;
}

// === Project webhooks ===
// Outbound webhooks fire on important project events (deploys, incidents, health, quota). Each
// webhook targets one delivery type; the type decides how the event is formatted for the receiver.
// Discord is the only type today, but the backend renders payloads through a per-type formatter
// registry so new types (Slack, generic JSON, ...) are additive.
export enum ProjectWebhookType {
    DISCORD = 'discord',
}

// The concrete project events a webhook can subscribe to. String values are stable wire identifiers
// (domain.action) shared by the UI, persistence, and delivered payloads.
export enum ProjectEventType {
    DEPLOY_STARTED = 'deploy.started',
    DEPLOY_SUCCEEDED = 'deploy.succeeded',
    DEPLOY_FAILED = 'deploy.failed',
    DEPLOY_CANCELLED = 'deploy.cancelled',
    INCIDENT_CREATED = 'incident.created',
    INCIDENT_UPDATED = 'incident.updated',
    INCIDENT_RESOLVED = 'incident.resolved',
    HEALTH_DEGRADED = 'health.degraded',
    HEALTH_DOWN = 'health.down',
    HEALTH_RECOVERED = 'health.recovered',
    QUOTA_BREACHED = 'quota.breached',
}

// Every subscribable event, for UI enumeration.
export const ALL_PROJECT_EVENT_TYPES: ProjectEventType[] = [
    ProjectEventType.DEPLOY_STARTED,
    ProjectEventType.DEPLOY_SUCCEEDED,
    ProjectEventType.DEPLOY_FAILED,
    ProjectEventType.DEPLOY_CANCELLED,
    ProjectEventType.INCIDENT_CREATED,
    ProjectEventType.INCIDENT_UPDATED,
    ProjectEventType.INCIDENT_RESOLVED,
    ProjectEventType.HEALTH_DEGRADED,
    ProjectEventType.HEALTH_DOWN,
    ProjectEventType.HEALTH_RECOVERED,
    ProjectEventType.QUOTA_BREACHED,
];

// Coarse severity used by formatters to color/style the delivered message.
export enum ProjectEventSeverity {
    INFO = 'info',
    SUCCESS = 'success',
    WARNING = 'warning',
    ERROR = 'error',
}

// High-level GitHub notification scenarios a Discord webhook can subscribe to. Each maps one or more
// raw GitHub webhook event types into a user-facing situation with its own sub-events and lifecycle.
export enum GithubScenario {
    PULL_REQUEST = 'pull_request',
    ISSUE = 'issue',
    RELEASE = 'release',
    PUSH = 'push',
    WORKFLOW_RUN = 'workflow_run',
}

export const ALL_GITHUB_SCENARIOS: GithubScenario[] = [GithubScenario.PULL_REQUEST, GithubScenario.ISSUE, GithubScenario.RELEASE, GithubScenario.PUSH, GithubScenario.WORKFLOW_RUN];

// How repeated notifications about the same subject (a specific PR, issue, workflow run, ...) are
// delivered to Discord:
// - 'new': every sub-event posts a fresh message.
// - 'update': the first sub-event posts a message; later ones edit that same message in place.
// - 'update_then_delete': like 'update', but a terminal sub-event (e.g. PR merged/closed) deletes
//   the message to clear it from the channel.
export type GithubScenarioLifecycle = 'new' | 'update' | 'update_then_delete';

// The selectable sub-events per scenario. Stable wire identifiers shared by the UI, validation, and
// the notification dispatcher (which maps raw GitHub payloads onto these).
export const GITHUB_SCENARIO_SUBEVENTS: Record<GithubScenario, string[]> = {
    [GithubScenario.PULL_REQUEST]: ['opened', 'approved', 'changes_requested', 'merged', 'closed'],
    [GithubScenario.ISSUE]: ['opened', 'closed'],
    [GithubScenario.RELEASE]: ['published'],
    [GithubScenario.PUSH]: ['pushed'],
    [GithubScenario.WORKFLOW_RUN]: ['failed', 'succeeded'],
};

// Sub-events that terminate a subject's lifecycle. Under 'update_then_delete' these delete the
// tracked message; under 'update' they still edit it (e.g. to its final merged/closed state).
export const GITHUB_TERMINAL_SUBEVENTS: Partial<Record<GithubScenario, string[]>> = {
    [GithubScenario.PULL_REQUEST]: ['merged', 'closed'],
    [GithubScenario.ISSUE]: ['closed'],
};

// One scenario subscription on a Discord webhook: which sub-events to notify on, how the message
// lifecycle behaves, and an optional branch filter (PR base branch / push branch).
export interface GithubScenarioConfig {
    scenario: GithubScenario;
    on: string[];
    lifecycle: GithubScenarioLifecycle;
    branches?: string[];
}

// A configured outbound webhook on a project. `url` is a delivery secret (anyone holding it can post
// to the channel), so it is redacted (masked) in API responses.
export interface ProjectWebhook {
    id: string;
    projectId: string;
    type: ProjectWebhookType;
    name: string;
    url: string;
    events: ProjectEventType[];
    // GitHub-to-Discord scenario subscriptions (Discord webhooks only). Independent of `events`
    // (NSM-native events); a webhook may subscribe to either or both.
    githubScenarios?: GithubScenarioConfig[];
    enabled: boolean;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
}

// Tracks a Discord message NSM created for a specific GitHub subject, so later sub-events can edit or
// delete it. Keyed by (webhookId, scenario, externalKey). Replicated via cluster ops like webhooks.
export interface DiscordMessageRef {
    id: string;
    projectId: string;
    webhookId: string;
    scenario: GithubScenario;
    // Stable subject key within (webhook, scenario), e.g. 'pr:123', 'issue:45', 'run:deploy'.
    externalKey: string;
    // The Discord message id returned at creation (used to edit/delete via the webhook token URL).
    channelMessageId: string;
    createdAt: number;
    updatedAt: number;
}

// The normalized internal event a hook point emits. Formatters turn this into a provider payload, so
// it is deliberately provider-agnostic (title/description/fields rather than Discord embeds).
export interface ProjectEvent {
    type: ProjectEventType;
    projectId: string;
    severity: ProjectEventSeverity;
    title: string;
    description: string;
    // Deep link back into NSM for this event (e.g. the deploy/status page), when applicable.
    url?: string;
    fields?: { name: string; value: string }[];
    timestamp: number;
}

export interface CreateProjectWebhookBody {
    type: ProjectWebhookType;
    name: string;
    url: string;
    events: ProjectEventType[];
    githubScenarios?: GithubScenarioConfig[];
    enabled?: boolean;
}

// Partial edit of a webhook. A `url` equal to the masked placeholder (or omitted) leaves the stored
// URL unchanged, so the UI never needs to round-trip the secret.
export interface UpdateProjectWebhookBody {
    name?: string;
    url?: string;
    events?: ProjectEventType[];
    githubScenarios?: GithubScenarioConfig[];
    enabled?: boolean;
}

// === API keys ===
// How far a key reaches: one project, every project in one team, or all of NSM.
export enum ApiKeyScope {
    PROJECT = 'project',
    TEAM = 'team',
    ADMIN = 'admin',
}

// What a key can do within its scope.
export enum ApiKeyPermission {
    GET_STATUS = 'get_status', // uptime and recent incidents
    READ = 'read', // settings, deploys and logs, never secret values
    CONFIGURE = 'configure', // environment, domains, first node, repo sync
    DEPLOY = 'deploy', // start and cancel deploys
    MANAGE = 'manage', // create, move, take offline and delete projects, and edit DNS records
}

// Keys that can change something, or reach past one project, must expire within this many days.
export const API_KEY_MAX_DAYS = 90;
export const API_KEY_WRITE_PERMISSIONS: ApiKeyPermission[] = [ApiKeyPermission.CONFIGURE, ApiKeyPermission.DEPLOY, ApiKeyPermission.MANAGE];

// Stored API key. The raw secret is never persisted - only a SHA-256 hash and a short display
// prefix. The full key is shown to the creator exactly once.
export interface ApiKey {
    id: string;
    scope: ApiKeyScope;
    projectId: string; // '' unless scope is PROJECT
    teamId: string; // the team's ownerId, '' unless scope is TEAM
    name: string;
    prefix: string;
    hashedKey: string;
    permissions: ApiKeyPermission[];
    createdBy: string;
    createdAt: number;
    lastUsedAt?: number;
    revokedAt?: number;
    // Epoch ms. Absent on read-only keys that never expire.
    expiresAt?: number;
}

// Safe projection sent to the UI (never includes the hash).
export type ApiKeyView = Omit<ApiKey, 'hashedKey'>;

export interface CreateApiKeyBody {
    name: string;
    permissions: ApiKeyPermission[];
    expiresInDays?: number;
}

// Returned once on creation: the metadata plus the plaintext secret to copy.
export interface CreateApiKeyResult {
    key: ApiKeyView;
    secret: string;
}

// The public JSON payload served to authenticated API-key holders.
export interface PublicProjectStatus {
    projectId: string;
    health: ProjectHealthSummary;
    incidents: IncidentWithUpdates[];
}

export interface DockerContainerData {
    Command: string;
    CreatedAt: string;
    ID: string;
    Image: string;
    Labels: { [key: string]: string };
    LocalVolumes: string;
    Mounts: string;
    Names: string;
    Networks: string;
    Ports: string;
    RunningFor: string;
    Size: string;
    State: string;
    Status: string;
}

export interface User {
    name: string;
    githubId: string;
    avatarUrl: string;
    authToken: string;
    created: number;
    signedIn: boolean;
}

// A browser Web Push subscription, as produced by PushManager.subscribe().toJSON() on the client.
// Stored per user so the leader can push deploy notifications to every opted-in browser.
export interface PushSubscriptionJSON {
    endpoint: string;
    keys: {
        p256dh: string;
        auth: string;
    };
}

export enum AllowedEntityType {
    USER = 'user',
    ORGANIZATION = 'organization',
}
export interface AllowedGithubEntity {
    id: string;
    type: AllowedEntityType;
    avatarUrl: string;
}

// A user/org that has installed the NSM GitHub App, surfaced as create-project suggestions.
export interface GithubOwner {
    id: string; // GitHub numeric account id (stable across login renames)
    login: string;
    type: string; // 'User' | 'Organization'
    avatarUrl: string;
}

// === Access control (admins, teams, capabilities) ===

// The set of actions a member can be granted within a team. Simple checkbox capabilities (no role
// builder). CREATE_PROJECT is team-scoped; the rest are evaluated per project. Any non-empty grant
// implies VIEW (you cannot act on something you cannot see).
export enum Capability {
    VIEW = 'view',
    DEPLOY = 'deploy', // see logs + trigger deploy/teardown/cancel
    CONFIGURE = 'configure', // edit config + env vars + repo settings
    DELETE = 'delete', // delete the project
    CREATE_PROJECT = 'create_project', // create a project within the team
    MANAGE_INCIDENTS = 'manage_incidents', // create/update incidents + scheduled maintenance
}

// Every capability, granted to admins / owners (absolute power).
export const ALL_CAPABILITIES: Capability[] = [Capability.VIEW, Capability.DEPLOY, Capability.CONFIGURE, Capability.DELETE, Capability.CREATE_PROJECT, Capability.MANAGE_INCIDENTS];

export enum TeamType {
    ORGANIZATION = 'organization',
    USER = 'user',
}

// Reserved synthetic team that holds projects whose repo owner has no current App installation and
// no stored config. Visible to the super admin only.
export const ORPHAN_TEAM_ID = '__orphan__';

// Stored team configuration, keyed by the owner's stable GitHub account id. Never deleted when the
// App is uninstalled; `login` is refreshed from installations for display.
export interface TeamConfig {
    ownerId: string;
    login: string;
    type: TeamType;
    defaultCapabilities: Capability[];
}

// Stored per-member permission override, keyed by (ownerId, memberId) using stable GitHub ids so it
// survives a member leaving and rejoining the org. Additive-only: unioned with the team default.
export interface TeamMemberOverride {
    ownerId: string;
    memberId: string;
    memberLogin: string;
    capabilities: Capability[];
}

// A stored NSM admin (individual GitHub user). The super admin (env) is implicit and not stored.
export interface Admin {
    id: string; // GitHub account id
    login: string;
    avatarUrl: string;
}

// Derived team view = installation state merged with stored config.
export interface Team {
    ownerId: string;
    login: string;
    type: TeamType;
    installed: boolean;
    defaultCapabilities: Capability[];
}

// A team member surfaced in the team-detail editor.
export interface TeamMember {
    id: string;
    login: string;
    avatarUrl: string;
    isOwner: boolean; // org owner -> absolute permissions
    override: Capability[] | null; // null = no explicit override
    effective: Capability[];
}

// Full team detail for the admin/owner editor.
export interface TeamDetail {
    team: Team;
    members: TeamMember[];
    canManage: boolean; // whether the requester may edit defaults/overrides
}

// One team as seen by the signed-in user, driving the sidebar.
export interface MeTeam {
    ownerId: string;
    login: string;
    type: TeamType;
    installed: boolean;
    isOwner: boolean;
    capabilities: Capability[];
    projects: { id: string; capabilities: Capability[] }[];
}

// GET /me: everything the UI needs to render permission-aware navigation.
export interface MeResponse {
    user: User;
    isSuperAdmin: boolean;
    isAdmin: boolean;
    teams: MeTeam[];
}

// === Registrars ===

// The registrar providers NSM can integrate with. The field specs below let the UI render
// provider-specific credential forms, and the capability flags let it hide features a provider does
// not support (e.g. Porkbun has no proxying, DNS analytics, or NSM-driven zone deletion/purchasing).
export enum RegistrarProvider {
    CLOUDFLARE = 'cloudflare',
    PORKBUN = 'porkbun',
}

// Which optional registrar features a provider supports, used to gate UI (and reject unsupported
// server operations). DNS record management is supported by every provider and is not listed here.
export interface RegistrarProviderCapabilities {
    purchase: boolean; // domain search/buy/registration from within NSM
    analytics: boolean; // per-zone DNS query analytics
    proxy: boolean; // proxied (orange-cloud) records
    deleteZone: boolean; // deleting a whole domain/zone from NSM
}

// A single credential/config field a registrar requires. `secret: true` fields are stored
// server-side and never returned to the UI once saved (only their configured state is exposed).
export interface RegistrarFieldSpec {
    key: string;
    label: string;
    description?: string;
    secret: boolean;
    required: boolean;
}

export interface RegistrarProviderSpec {
    label: string;
    capabilities: RegistrarProviderCapabilities;
    fields: RegistrarFieldSpec[];
}

// Declarative per-provider credential schema driving the registrar settings form.
export const REGISTRAR_PROVIDER_SPECS: Record<RegistrarProvider, RegistrarProviderSpec> = {
    [RegistrarProvider.CLOUDFLARE]: {
        label: 'Cloudflare',
        capabilities: { purchase: true, analytics: true, proxy: true, deleteZone: true },
        fields: [
            {
                key: 'apiToken',
                label: 'API token',
                description: 'Cloudflare API token with DNS + registrar permissions. Stored as a secret server-side and never shown again after saving.',
                secret: true,
                required: true,
            },
            {
                key: 'accountId',
                label: 'Account ID',
                description: 'Cloudflare account ID. Any team configured with the same account ID shares the same set of domains.',
                secret: false,
                required: true,
            },
        ],
    },
    [RegistrarProvider.PORKBUN]: {
        label: 'Porkbun',
        capabilities: { purchase: false, analytics: false, proxy: false, deleteZone: false },
        fields: [
            {
                key: 'apiKey',
                label: 'API key',
                description: 'Porkbun API key (pk1_...). Stored as a secret server-side and never shown again after saving.',
                secret: true,
                required: true,
            },
            {
                key: 'secretApiKey',
                label: 'Secret API key',
                description: 'Porkbun secret API key (sk1_...). Enable API access per domain in Porkbun. Any team configured with the same Porkbun account shares the same set of domains.',
                secret: true,
                required: true,
            },
        ],
    },
};

// Secret-free view of a registrar account for the UI. Secret values are never serialized; only the
// keys of configured secrets are listed so the form can render a "configured" state.
export interface RegistrarAccountSummary {
    id: string;
    provider: RegistrarProvider;
    label?: string;
    nonSecretValues: Record<string, string>;
    configuredSecrets: string[];
}

// A team's registrar configuration: the (possibly shared) account it points at, or null, plus
// whether the requester may edit it. Editing a shared account affects every team pointing at it.
export interface TeamRegistrarConfig {
    account: RegistrarAccountSummary | null;
    canManage: boolean;
}

// === Cloudflare DNS + Domains ===

// The DNS record types NSM offers rich editing for. The backend passes `type` straight through to
// Cloudflare, so any type Cloudflare accepts still works even if it is not in this list.
export type DnsRecordType =
    | 'A'
    | 'AAAA'
    | 'CNAME'
    | 'MX'
    | 'TXT'
    | 'SRV'
    | 'NS'
    | 'CAA'
    | 'PTR'
    | 'CERT'
    | 'DNSKEY'
    | 'DS'
    | 'HTTPS'
    | 'LOC'
    | 'NAPTR'
    | 'SMIMEA'
    | 'SSHFP'
    | 'SVCB'
    | 'TLSA'
    | 'URI';

export const DNS_RECORD_TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'NS', 'CAA', 'PTR', 'CERT', 'DNSKEY', 'DS', 'HTTPS', 'LOC', 'NAPTR', 'SMIMEA', 'SSHFP', 'SVCB', 'TLSA', 'URI'];

// Record types whose value Cloudflare represents as a structured `data` object rather than flat
// `content` (SRV/CAA/etc.). Simple types (A/AAAA/CNAME/TXT/NS/MX...) use `content`.
export const DNS_STRUCTURED_TYPES: DnsRecordType[] = ['SRV', 'CAA', 'LOC', 'NAPTR', 'SSHFP', 'TLSA', 'SMIMEA', 'DS', 'CERT', 'HTTPS', 'SVCB'];

// A DNS record mirrored from Cloudflare (Cloudflare is authoritative). `data` carries structured
// fields for record types that use them; `content` is the flat value for simple types.
export interface DnsRecord {
    id: string;
    zoneId: string;
    type: DnsRecordType;
    name: string; // full record name (FQDN)
    content: string;
    proxied?: boolean;
    ttl: number; // 1 = automatic
    priority?: number;
    data?: Record<string, unknown>;
    comment?: string;
    // True when NSM manages this record's content as the dynamic public IP (tagged via the CF
    // record comment, so the flag lives in Cloudflare and survives re-sync).
    dynamic?: boolean;
    // When set, NSM drives this record's port (e.g. SRV data.port) from the given port reservation.
    // Like `dynamic`, the binding is tagged in the CF record comment so Cloudflare stays authoritative.
    portReservationId?: string;
}

// The registrar/billing side of a domain, present when the zone is a Cloudflare Registrar domain.
export interface DomainBilling {
    expiresAt?: string;
    autoRenew?: boolean;
    registrationCost?: string;
    renewalCost?: string;
    currency?: string;
    registrationStatus?: string; // active | registration_pending | expired | ...
}

// A DNS zone (domain) on the Cloudflare account, mirrored into NSM plus its NSM-side associations.
export interface DnsZone {
    id: string;
    name: string;
    status: string; // active | pending | moved | ...
    paused: boolean;
    billing?: DomainBilling;
    // The registrar account (Cloudflare account) this zone belongs to. Zones are keyed to an
    // account, not a team; teams sharing an account share its zones.
    registrarAccountId?: string;
    recordCount?: number;
    lastSyncedAt?: number;
    // Cloudflare dashboard overview URL for this zone; set when the account id is configured.
    dashboardUrl?: string;
}

// A single day's DNS query count in an analytics series.
export interface DnsAnalyticsPoint {
    date: string; // YYYY-MM-DD
    count: number;
}

// Per-query-name DNS traffic over the analytics window.
export interface DnsNameAnalytics {
    name: string; // normalized query name (lowercased, no trailing dot)
    total: number;
    series: DnsAnalyticsPoint[]; // one point per day in the window, chronological
}

// Zone-wide DNS analytics for a fixed window (default: the past 7 days), sourced from Cloudflare's
// GraphQL dnsAnalyticsAdaptiveGroups. `byName` lets the UI attribute traffic to individual records.
export interface DnsZoneAnalytics {
    since: string; // YYYY-MM-DD (inclusive)
    until: string; // YYYY-MM-DD (inclusive)
    days: string[]; // ordered day labels covering the window
    total: number; // sum of all queries across every name
    totalSeries: DnsAnalyticsPoint[]; // zone-wide per-day totals
    byName: DnsNameAnalytics[];
}

// A domain-search suggestion (non-authoritative, from Cloudflare's registrar search endpoint).
export interface DomainSearchResult {
    name: string;
    registrable: boolean;
    tier?: 'standard' | 'premium';
    currency?: string;
    registrationCost?: string;
    renewalCost?: string;
    reason?: string;
}

// An authoritative availability/price check for a single domain (from registrar domain-check).
export type DomainCheckResult = DomainSearchResult;

export enum DomainRequestStatus {
    PENDING = 'pending',
    DENIED = 'denied',
    PURCHASING = 'purchasing',
    PURCHASED = 'purchased',
    FAILED = 'failed',
}

// A request by a non-owner team member to purchase a domain. A team owner (or NSM admin) may approve
// (buy) or deny it. Price is snapshotted at request time so the approver sees what was quoted.
export interface DomainRequest {
    id: string;
    domainName: string;
    requesterId: string; // github id
    requesterLogin: string;
    ownerId?: string; // target team the purchase is scoped to (its registrar account is used)
    ownerLogin?: string;
    priceCurrency?: string;
    priceRegistration?: string;
    priceRenewal?: string;
    status: DomainRequestStatus;
    decidedById?: string;
    decidedByLogin?: string;
    reason?: string; // denial reason or failure detail
    createdAt: number;
    updatedAt: number;
}

// Billing rollup for the domains page. Totals are grouped by currency since domains may bill in
// different currencies.
export interface DomainBillingEntry {
    zoneId: string;
    name: string;
    renewalCost?: string;
    currency?: string;
    expiresAt?: string;
    autoRenew?: boolean;
}
export interface DomainBillingSummary {
    entries: DomainBillingEntry[];
    totalsByCurrency: { currency: string; monthly: number; yearly: number }[];
}

export type ClientLogLevel = 'debug' | 'info' | 'warn' | 'error';

// A structured log line produced by the frontend and shipped to the leader for ingestion. The
// backend stamps `service: 'client'` and the authenticated user, then writes it through pino so
// client-side logs land in Loki alongside server logs (see POST_CLIENT_LOGS).
export interface ClientLogEntry {
    ts: number; // client epoch millis
    level: ClientLogLevel;
    area: string; // subsystem tag, mirrors backend areaLog (e.g. 'api', 'push', 'window')
    msg: string;
    err?: unknown; // serialized error shape { message, name, stack, ... } when present
    url?: string; // location.href at emit time
    userAgent?: string;
    appVersion?: string;
    fields?: Record<string, unknown>; // arbitrary extra context
}

// === Observability query results (proxied from Loki / Prometheus by the leader) ===
export interface ObservabilityLogLine {
    ts: string; // nanosecond epoch string from Loki
    line: string;
    labels: { [k: string]: string };
}
export interface ObservabilityLogsResult {
    lines: ObservabilityLogLine[];
}
export interface ObservabilityMetricSample {
    t: number; // unix seconds
    v: number;
}
export interface ObservabilityMetricsResult {
    metric: string;
    series: { labels: { [k: string]: string }; values: ObservabilityMetricSample[] }[];
}

// === Per-node storage spec ===
// Host-level metric kinds charted per node. 'disk' is total used bytes across real filesystems.
export type NodeMetricKind = 'cpu' | 'mem' | 'net' | 'disk';

// One mounted filesystem ("hard drive") on a node and its capacity/usage.
export interface NodeFilesystemUsage {
    device: string;
    mountpoint: string;
    fstype: string;
    sizeBytes: number;
    usedBytes: number;
    availBytes: number;
}

// A single project's disk footprint on one filesystem, split into its persistent volume and its
// deployed code. totalBytes is volumeBytes + codeBytes.
export interface ProjectDiskUsage {
    projectId: string;
    device: string;
    mountpoint: string;
    volumeBytes: number;
    codeBytes: number;
    totalBytes: number;
}

// Full storage picture for one node: every filesystem plus the per-project breakdown on each.
export interface NodeStorageSpec {
    nodeId: string;
    capturedAt: number; // unix ms
    filesystems: NodeFilesystemUsage[];
    projects: ProjectDiskUsage[];
}

// === Structured log query (Datadog-style viewer) ===
// Identifies which log stream to query. `source: 'nsmd'` targets the control-plane (pino JSON) logs;
// the project selectors target a deployment's app-container logs (raw text). Mutually exclusive in
// practice - the most specific one provided wins (see labelSelector precedence in the backend).
export interface LogSelector {
    source?: 'nsmd';
    projectId?: string;
    projectInstanceId?: string;
    serviceInstanceId?: string;
}

// A structured filter applied to a parsed field after `| json` (e.g. area="reconcile"). `field` is a
// pino/JSON field name or a Loki label; `op` maps to LogQL label-filter operators.
export interface LogFilter {
    field: string;
    op: 'eq' | 'neq' | 'match' | 'nmatch';
    value: string;
}

export interface LogQueryRequest {
    selector: LogSelector;
    startNs: string;
    endNs: string;
    // Free-text search -> LogQL line filter (|=).
    search?: string;
    // Structured field filters -> LogQL label filters after `| json`.
    filters?: LogFilter[];
    // Minimum pino numeric level (10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal).
    levelMin?: number;
    // Page size.
    limit?: number;
    // Backward pagination cursor: return entries strictly older than this nanosecond timestamp.
    cursorNs?: string;
}

// A single log entry. `fields` is the parsed JSON object for pino/nsmd logs (absent for raw text).
export interface LogEntry {
    ts: string;
    line: string;
    labels: { [k: string]: string };
    fields?: { [k: string]: unknown };
}

export interface LogQueryResult {
    entries: LogEntry[];
    // Cursor to pass as `cursorNs` to fetch the next (older) page; absent when no more entries.
    nextCursorNs?: string;
}

export interface LogFacetsRequest {
    selector: LogSelector;
    startNs: string;
    endNs: string;
    search?: string;
    filters?: LogFilter[];
    levelMin?: number;
    // Fields to compute value counts for (e.g. ['level','area','action','nodeId']).
    fields: string[];
}

export interface LogFacetValue {
    value: string;
    count: number;
}

export interface LogFacet {
    field: string;
    values: LogFacetValue[];
}

export interface LogFacetsResult {
    facets: LogFacet[];
    total: number;
}
