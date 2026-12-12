-- Evaluate entitlement at write time without changing the status used by reconciliation.
CREATE OR REPLACE FUNCTION app_private.company_operations_restricted(target_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT COALESCE((
        SELECT CASE
            WHEN s.status = 'active' THEN NOT (
                COALESCE(
                    s.last_payment_status = 'approved'
                    AND s.last_payment_id IS NOT NULL
                    AND s.current_period_start <= statement_timestamp()
                    AND statement_timestamp() < s.current_period_end,
                    false
                )
                OR COALESCE(
                    s.current_period_start > statement_timestamp()
                    AND s.last_payment_status = 'approved'
                    AND s.last_payment_id IS NOT NULL
                    AND s.trial_started_at <= statement_timestamp()
                    AND statement_timestamp() < s.trial_ends_at,
                    false
                )
            )
            WHEN s.status IN ('pending', 'trialing') THEN
                NOT COALESCE(
                    s.trial_started_at <= statement_timestamp()
                    AND statement_timestamp() < s.trial_ends_at,
                    false
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.company_subscriptions previous
                    WHERE previous.firm_id = s.firm_id
                      AND previous.company_id = s.company_id
                      AND previous.status IN ('expired', 'past_due', 'paused', 'cancelled')
                      AND (previous.created_at, previous.id) < (s.created_at, s.id)
                )
                OR (s.status = 'pending' AND EXISTS (
                    SELECT 1
                    FROM public.company_subscription_history h
                    WHERE h.subscription_id = s.id
                      AND h.firm_id = s.firm_id
                      AND h.company_id = s.company_id
                      AND h.event_type = 'subscription_paused'
                ))
            ELSE true
        END
        FROM public.company_subscriptions s
        WHERE s.company_id = target_company_id
          AND s.firm_id = public.app_current_firm_id()
          AND public.app_user_can_access_company(s.company_id)
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1
    ), false);
$$;
