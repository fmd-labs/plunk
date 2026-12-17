import type {ApiKeyList} from '@plunk/types';
import useSWR from 'swr';

/** A project's secret keys. Pass `undefined` as the status to hold the request back. */
export function useApiKeys(projectId: string, status: 'active' | 'revoked' | undefined = 'active') {
  const {data, mutate, isLoading} = useSWR<{data: ApiKeyList}>(
    status ? `/projects/${projectId}/api-keys?status=${status}` : null,
  );

  return {keys: data?.data.keys ?? [], counts: data?.data.counts, mutate, isLoading};
}

/** A scoped API key as `GET /api-keys` returns it, without its secret (fork D37). */
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

/** The active project's scoped API keys, revoked ones included (fork D37); none fetched while `enabled` is false. */
export function useScopedApiKeys(enabled = true) {
  return useSWR<ApiKey[]>(enabled ? '/api-keys' : null, {revalidateOnFocus: false});
}
