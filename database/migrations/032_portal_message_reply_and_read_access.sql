LOCK TABLE public.portal_messages IN ACCESS EXCLUSIVE MODE;

-- Preserve every message and valid reply. Record legacy repairs without
-- copying another client's message identifier into the audit log.
WITH detached AS (
  UPDATE public.portal_messages m
  SET resposta_id = NULL
  WHERE m.resposta_id IS NOT NULL
    AND (m.resposta_id = m.id OR NOT EXISTS (
      SELECT 1 FROM public.portal_messages original
      WHERE original.id = m.resposta_id AND original.client_id = m.client_id
    ))
  RETURNING m.id, m.client_id
)
INSERT INTO public.audit_logs (firm_id, action, entity_table, entity_id, metadata)
SELECT c.firm_id, 'update', 'portal_messages', d.id,
       jsonb_build_object('operation', 'detach_invalid_portal_reply')
FROM detached d JOIN public.clients c ON c.id = d.client_id;

ALTER TABLE public.portal_messages
  ADD CONSTRAINT uq_portal_messages_id_client UNIQUE (id, client_id),
  ADD CONSTRAINT chk_portal_messages_reply_not_self CHECK (resposta_id <> id),
  DROP CONSTRAINT portal_messages_resposta_id_fkey,
  ADD CONSTRAINT fk_portal_messages_reply_client
    FOREIGN KEY (resposta_id, client_id) REFERENCES public.portal_messages(id, client_id)
    ON DELETE SET NULL (resposta_id);

REVOKE UPDATE ON public.portal_messages FROM mil_app;
GRANT UPDATE (status) ON public.portal_messages TO mil_app;

CREATE POLICY portal_messages_mark_read_by_recipient
ON public.portal_messages FOR UPDATE TO mil_app
USING (
  status IN ('enviada', 'aguardando', 'lida')
  AND (
    (remetente = 'cliente' AND public.app_current_role() IN ('firm_owner', 'accountant'))
    OR (remetente = 'escritorio' AND public.app_current_role() IN ('company_manager', 'company_user'))
  )
  AND EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = portal_messages.client_id
      AND c.firm_id = public.app_current_firm_id()
      AND public.app_user_can_access_company(c.company_id)
  )
)
WITH CHECK (status = 'lida');
