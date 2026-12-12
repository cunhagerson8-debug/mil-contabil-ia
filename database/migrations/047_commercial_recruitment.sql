-- One shareable random code per recruiter. Applications retain the original team.
CREATE TABLE commercial_recruitment_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{43}$'),
  firm_id uuid NOT NULL,
  recruiter_id uuid NOT NULL,
  team_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (id, firm_id, recruiter_id, team_id),
  FOREIGN KEY (recruiter_id, firm_id) REFERENCES commercial_lead_sellers(user_id, firm_id),
  FOREIGN KEY (team_id, firm_id) REFERENCES commercial_teams(id, firm_id)
);
CREATE UNIQUE INDEX recruitment_current_link ON commercial_recruitment_links(recruiter_id)
  WHERE revoked_at IS NULL;

CREATE TABLE commercial_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL,
  firm_id uuid NOT NULL,
  recruiter_id uuid NOT NULL,
  team_id uuid NOT NULL,
  full_name text NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 120),
  email citext NOT NULL,
  whatsapp text NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_at timestamptz,
  decided_by uuid REFERENCES users(id),
  seller_id uuid UNIQUE,
  FOREIGN KEY (link_id, firm_id, recruiter_id, team_id)
    REFERENCES commercial_recruitment_links(id, firm_id, recruiter_id, team_id),
  FOREIGN KEY (seller_id, firm_id) REFERENCES commercial_lead_sellers(user_id, firm_id),
  CHECK ((status='pending') = (decided_at IS NULL)),
  CHECK ((status='pending') = (decided_by IS NULL)),
  CHECK ((status='approved') = (seller_id IS NOT NULL))
);
CREATE UNIQUE INDEX recruitment_email ON commercial_applications(email) WHERE status <> 'rejected';
CREATE UNIQUE INDEX recruitment_phone ON commercial_applications(whatsapp) WHERE status <> 'rejected';
CREATE INDEX recruitment_history ON commercial_applications(recruiter_id, consented_at DESC);
CREATE INDEX recruitment_queue ON commercial_applications(status, consented_at DESC);

ALTER TABLE commercial_recruitment_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_recruitment_links FORCE ROW LEVEL SECURITY;
ALTER TABLE commercial_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON commercial_recruitment_links, commercial_applications FROM PUBLIC, mil_app;
GRANT SELECT, INSERT ON commercial_recruitment_links, commercial_applications TO mil_platform_admin;
GRANT UPDATE (revoked_at) ON commercial_recruitment_links TO mil_platform_admin;
GRANT UPDATE (status, decided_at, decided_by, seller_id) ON commercial_applications TO mil_platform_admin;
-- A recruiter sees progress only. No candidate contact details or share codes.
GRANT SELECT (id, status, consented_at, decided_at) ON commercial_applications TO mil_app;
CREATE POLICY recruiter_history ON commercial_applications FOR SELECT TO mil_app
  USING (public.app_current_role()='commercial_seller'
    AND firm_id=public.app_current_firm_id() AND recruiter_id=public.app_current_user_id()
    AND EXISTS (SELECT 1 FROM commercial_lead_sellers s
                WHERE s.user_id=recruiter_id AND s.firm_id=commercial_applications.firm_id AND s.active));
