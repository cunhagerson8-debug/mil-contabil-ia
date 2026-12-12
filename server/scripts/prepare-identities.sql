-- PostgreSQL 18. Run only as the DDL owner after migration 047.
-- No password or LOGIN until ACL hardening and separate provisioning.
BEGIN;
DO $check$
BEGIN
  IF (SELECT count(*) FROM public.schema_migrations) <> 47
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mil_context_owner'
        AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb))
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mil_app'
        AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb))
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mil_platform_admin'
        AND rolbypassrls AND NOT (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb))
     OR EXISTS (SELECT FROM pg_auth_members WHERE member IN
        ('mil_app'::regrole,'mil_platform_admin'::regrole,'mil_context_owner'::regrole))
  THEN RAISE EXCEPTION 'Unexpected migration history or role configuration';
  END IF;
END $check$;
CREATE ROLE mil_app_login NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE mil_platform_login NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT mil_app TO mil_app_login WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;
GRANT mil_platform_admin TO mil_platform_login WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;
DO $connect$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO mil_app_login, mil_platform_login',current_database());
END $connect$;
COMMIT;
