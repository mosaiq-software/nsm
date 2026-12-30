import express from 'express';
import { Capability, LogSelector } from '@mosaiq/nsm-common/types';
import { requireAdmin, requireProjectCapability } from './authz';
import { getProjectInstanceByIdModel } from '@/persistence/projectInstancePersistence';
import { getServiceInstanceByIdModel } from '@/persistence/serviceInstancePersistence';

// Logs and metrics are selected by a project, deployment or service ID that the caller sends. This
// works out which project that really is and checks the caller may see its logs, as the dashboard's
// "Deploy & logs" capability promises. NSM's own logs cover every team, so they are for admins.
//
// Returns the selector to query with, or null once a refusal has been sent. The returned selector
// holds only the one ID that was checked, so a permitted ID can't carry another project's along.
export const requireLogAccess = async (req: express.Request, res: express.Response, wanted: LogSelector): Promise<LogSelector | null> => {
    if (wanted.source === 'nsmd') return (await requireAdmin(req, res)) ? { source: 'nsmd' } : null;

    let selector: LogSelector;
    let projectId: string | undefined;
    if (wanted.serviceInstanceId) {
        const service = await getServiceInstanceByIdModel(String(wanted.serviceInstanceId));
        const instance = service && (await getProjectInstanceByIdModel(service.projectInstanceId));
        projectId = instance?.projectId;
        selector = { serviceInstanceId: service?.instanceId };
    } else if (wanted.projectInstanceId) {
        const instance = await getProjectInstanceByIdModel(String(wanted.projectInstanceId));
        projectId = instance?.projectId;
        selector = { projectInstanceId: instance?.id };
    } else if (wanted.projectId) {
        projectId = String(wanted.projectId);
        selector = { projectId };
    } else {
        res.status(400).send('a selector is required (source | serviceInstanceId | projectInstanceId | projectId)');
        return null;
    }
    if (!projectId) {
        res.status(404).send('Deployment not found');
        return null;
    }
    return (await requireProjectCapability(req, res, projectId, Capability.DEPLOY)) ? selector : null;
};
