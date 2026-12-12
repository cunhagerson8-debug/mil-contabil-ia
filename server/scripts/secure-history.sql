BEGIN;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, mil_app, mil_platform_admin, mil_app_login, mil_platform_login;
REVOKE ALL ON SEQUENCE public.schema_migrations_id_seq FROM PUBLIC, mil_app, mil_platform_admin, mil_app_login, mil_platform_login;
GRANT SELECT ON TABLE public.schema_migrations TO mil_platform_admin;
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON ALL TABLES IN SCHEMA public FROM mil_platform_admin, mil_app;
COMMIT;
