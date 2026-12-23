import { useQuery } from '@tanstack/react-query';
import { resumeHistoryQuery } from '../services/resumeService';
import { useAuth } from '../context/AuthContext';

const FILE_PENDING_POLL_MS = 4000;

export function useResumeHistory() {
  const { hasSession } = useAuth();

  return useQuery({
    ...resumeHistoryQuery,
    // Gated on the session token, not on the profile. AuthContext also
    // prefetches this query as soon as a session exists, so by the time a
    // dashboard page mounts the data is usually already in the cache.
    enabled: hasSession,
    // A report can be shown before its file has finished uploading. While any
    // report is in that state, check back so the link appears on its own.
    refetchInterval: (query) =>
      (query.state.data?.some((record) => record.fileStatus === 'pending') ? FILE_PENDING_POLL_MS : false),
  });
}
