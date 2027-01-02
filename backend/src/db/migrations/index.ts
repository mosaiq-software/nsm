import * as addSecretComment from './0001-secrets-add-comment';
import * as addProjectColumns from './0002-projects-add-additive-columns';
import * as migrateAdmins from './0003-access-control-migrate-admins';
import * as addProjectCicdColumn from './0004-projects-add-cicd-column';
import * as addProjectResourceQuotaColumn from './0005-projects-add-resource-quota-column';
import * as dropServiceInstanceCollectLogs from './0006-service-instances-drop-collect-logs';
import * as dnsRecordsAddPortReservation from './0007-dns-records-add-port-reservation';
import * as projectInstancesAddDeployTiming from './0008-project-instances-add-deploy-timing';
import * as webhooksAndHashedSecrets from './0009-webhooks-and-hashed-secrets';
import * as dnsZonesAddRegistrarAccount from './0010-dns-zones-add-registrar-account';
import * as apiKeysAddExpiry from './0011-api-keys-add-expiry';
import * as apiKeysAddScope from './0012-api-keys-add-scope';

// Ordered list of migrations. Statically imported (rather than glob-loaded) so module resolution
// is identical under tsx, the test runner, and production. Append new migrations to the end.
export const migrations = [addSecretComment, addProjectColumns, migrateAdmins, addProjectCicdColumn, addProjectResourceQuotaColumn, dropServiceInstanceCollectLogs, dnsRecordsAddPortReservation, projectInstancesAddDeployTiming, webhooksAndHashedSecrets, dnsZonesAddRegistrarAccount, apiKeysAddExpiry, apiKeysAddScope].map((m) => ({
    name: m.name,
    up: m.up,
    down: m.down,
}));
