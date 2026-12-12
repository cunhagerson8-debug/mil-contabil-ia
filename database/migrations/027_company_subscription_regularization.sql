-- Preserve the 026 triggers and grants. Existing installations only need the new predicate.
CREATE OR REPLACE FUNCTION app_private.company_operations_restricted(target_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT COALESCE((
        SELECT s.status IN ('expired', 'past_due', 'paused', 'cancelled')
            OR (s.status IN ('trialing', 'pending') AND s.trial_ends_at <= statement_timestamp())
            OR (s.status IN ('pending', 'trialing') AND EXISTS (
                SELECT 1
                FROM public.company_subscriptions previous
                WHERE previous.firm_id = s.firm_id
                  AND previous.company_id = s.company_id
                  AND previous.status IN ('expired', 'past_due', 'paused', 'cancelled')
                  AND (previous.created_at, previous.id) < (s.created_at, s.id)
            ))
            OR (s.status = 'pending' AND EXISTS (
                SELECT 1
                FROM public.company_subscription_history h
                WHERE h.subscription_id = s.id
                  AND h.firm_id = s.firm_id
                  AND h.company_id = s.company_id
                  AND h.event_type = 'subscription_paused'
            ))
        FROM public.company_subscriptions s
        WHERE s.company_id = target_company_id
          AND s.firm_id = public.app_current_firm_id()
          AND public.app_user_can_access_company(s.company_id)
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1
    ), false);
$$;
