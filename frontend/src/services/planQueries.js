import axios from 'axios';

/**
 * The plan catalogue, as one shared query. Every place that shows plans (the
 * landing page pricing, the dashboard plans page, the auth context) reads this
 * same cache entry, so the list is fetched once per session, not once per
 * component.
 */
export const plansQuery = {
  queryKey: ['plans'],
  queryFn: async () => {
    const response = await axios.get('/api/plans', { timeout: 10000 });
    if (!response.data?.plans) throw new Error('Invalid API response format');
    return response.data.plans.map((plan) => ({ ...plan, _id: plan.code }));
  },
  staleTime: 30 * 60 * 1000 // The catalogue rarely changes
};
