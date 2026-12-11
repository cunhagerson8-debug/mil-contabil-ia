CREATE TABLE commercial_teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id uuid NOT NULL REFERENCES firms(id),
  leader_id uuid NOT NULL REFERENCES commercial_lead_sellers(user_id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 100),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id, firm_id)
);
CREATE UNIQUE INDEX commercial_team_leader ON commercial_teams(leader_id) WHERE status <> 'rejected';
ALTER TABLE commercial_lead_sellers ADD CONSTRAINT commercial_seller_firm_key UNIQUE(user_id, firm_id);
ALTER TABLE commercial_teams ADD FOREIGN KEY(leader_id, firm_id) REFERENCES commercial_lead_sellers(user_id, firm_id);
CREATE TABLE commercial_team_members (
  team_id uuid NOT NULL,
  firm_id uuid NOT NULL,
  seller_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','blocked','rejected','transferred')),
  PRIMARY KEY(team_id, seller_id),
  FOREIGN KEY(team_id, firm_id) REFERENCES commercial_teams(id, firm_id),
  FOREIGN KEY(seller_id, firm_id) REFERENCES commercial_lead_sellers(user_id, firm_id)
);
CREATE UNIQUE INDEX commercial_seller_one_team ON commercial_team_members(seller_id) WHERE status = 'active';
CREATE TABLE commercial_team_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id uuid NOT NULL REFERENCES commercial_teams(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  seller_id uuid REFERENCES commercial_lead_sellers(user_id),
  action text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE commercial_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_team_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY commercial_teams_own ON commercial_teams FOR SELECT TO mil_app
USING (firm_id = public.app_current_firm_id() AND leader_id = public.app_current_user_id());
CREATE POLICY commercial_members_own ON commercial_team_members FOR SELECT TO mil_app
USING (firm_id = public.app_current_firm_id() AND (seller_id = public.app_current_user_id()
  OR EXISTS (SELECT 1 FROM commercial_teams t WHERE t.id = team_id AND t.status = 'approved')));
GRANT SELECT ON commercial_teams, commercial_team_members TO mil_app;
GRANT SELECT, INSERT, UPDATE ON commercial_teams, commercial_team_members TO mil_platform_admin;
GRANT SELECT, INSERT ON commercial_team_events TO mil_platform_admin;
GRANT USAGE ON SEQUENCE commercial_team_events_id_seq TO mil_platform_admin;

CREATE TABLE commercial_presence (
  session_id uuid PRIMARY KEY,
  seller_id uuid NOT NULL REFERENCES commercial_lead_sellers(user_id),
  firm_id uuid NOT NULL REFERENCES firms(id),
  session_version integer NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  absent boolean NOT NULL DEFAULT false,
  browser text,
  FOREIGN KEY(seller_id, firm_id) REFERENCES commercial_lead_sellers(user_id, firm_id)
);
CREATE INDEX commercial_presence_seller_time ON commercial_presence(seller_id, last_seen_at DESC);
ALTER TABLE commercial_presence ENABLE ROW LEVEL SECURITY;
CREATE POLICY commercial_presence_own ON commercial_presence FOR SELECT TO mil_app
USING (seller_id = public.app_current_user_id() AND firm_id = public.app_current_firm_id());
GRANT SELECT ON commercial_presence TO mil_app;
GRANT SELECT, INSERT, UPDATE ON commercial_presence TO mil_platform_admin;
CREATE FUNCTION app_private.close_commercial_presence_on_revoke() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.commercial_presence SET ended_at=clock_timestamp()
    WHERE seller_id=NEW.id AND ended_at IS NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.close_commercial_presence_on_revoke() FROM PUBLIC;
CREATE TRIGGER close_commercial_presence_on_revoke
AFTER UPDATE OF session_version,status ON users FOR EACH ROW
WHEN (OLD.session_version IS DISTINCT FROM NEW.session_version OR (OLD.status='active' AND NEW.status<>'active'))
EXECUTE FUNCTION app_private.close_commercial_presence_on_revoke();
