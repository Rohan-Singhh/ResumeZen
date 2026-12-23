import { useQuery } from '@tanstack/react-query';
import { resumeHistoryQuery } from '../services/resumeService';
import { useAuth } from '../context/AuthContext';

export function useResumeHistory() {
  const { hasSession } = useAuth();

  return useQuery({
    ...resumeHistoryQuery,
    // Gated on the session token, not on the profile. AuthContext also
    // prefetches this query as soon as a session exists, so by the time a
    // dashboard page mounts the data is usually already in the cache.
    enabled: hasSession,
  });
}
