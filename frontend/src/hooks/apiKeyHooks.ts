import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_ROUTES } from '@mosaiq/nsm-common/routes';
import { ApiKeyScope, CreateApiKeyBody } from '@mosaiq/nsm-common/types';
import { queryKeys } from '@/query/keys';
import { useAPI } from '@/utils/api';

// What the keys belong to. `id` is the project or team, and is empty for NSM itself.
export interface ApiKeyOwner {
    scope: ApiKeyScope;
    id: string;
}

export const useApiKeys = ({ scope, id }: ApiKeyOwner) => {
    const api = useAPI();
    return useQuery({
        queryKey: queryKeys.apiKeys(scope, id),
        queryFn: async () => {
            if (scope === ApiKeyScope.ADMIN) return (await api.get(API_ROUTES.GET_ADMIN_API_KEYS, {})) ?? [];
            if (scope === ApiKeyScope.TEAM) return (await api.get(API_ROUTES.GET_TEAM_API_KEYS, { ownerId: id })) ?? [];
            return (await api.get(API_ROUTES.GET_PROJECT_API_KEYS, { projectId: id })) ?? [];
        },
        enabled: !!api.token && (scope === ApiKeyScope.ADMIN || !!id),
    });
};

export const useCreateApiKey = ({ scope, id }: ApiKeyOwner) => {
    const api = useAPI();
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async (body: CreateApiKeyBody) => {
            if (scope === ApiKeyScope.ADMIN) return api.post(API_ROUTES.POST_CREATE_ADMIN_API_KEY, {}, body);
            if (scope === ApiKeyScope.TEAM) return api.post(API_ROUTES.POST_CREATE_TEAM_API_KEY, { ownerId: id }, body);
            return api.post(API_ROUTES.POST_CREATE_API_KEY, { projectId: id }, body);
        },
        onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys(scope, id) }),
    });
};

export const useRevokeApiKey = ({ scope, id }: ApiKeyOwner) => {
    const api = useAPI();
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async (apiKeyId: string) => {
            if (scope === ApiKeyScope.ADMIN) return api.post(API_ROUTES.POST_REVOKE_ADMIN_API_KEY, { apiKeyId }, {});
            if (scope === ApiKeyScope.TEAM) return api.post(API_ROUTES.POST_REVOKE_TEAM_API_KEY, { ownerId: id, apiKeyId }, {});
            return api.post(API_ROUTES.POST_REVOKE_API_KEY, { projectId: id, apiKeyId }, {});
        },
        onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys(scope, id) }),
    });
};
