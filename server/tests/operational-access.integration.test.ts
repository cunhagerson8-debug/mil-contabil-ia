import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";

const port = process.env.RLS_DISPOSABLE_PORT;
test("047: identities, history and all 54 ENABLE-only tables", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const matrix = new Map(readFileSync(new URL("../../docs/seguranca-rls-54.md", import.meta.url), "utf8")
    .split("\n").filter(line => /^\| \d+ /.test(line)).map(line => {
      const [, , table, policies, grants] = line.split("|").map(value => value.trim());
      return [table.slice(1,-1), { policies, grants }] as const;
    }));
  assert.equal(matrix.size,54);
  for (const role of ["mil_app", "mil_platform_admin"]) {
    const admin = role === "mil_platform_admin";
    const user = admin ? "mil_platform_login" : "mil_app_login";
    const db = new Client({host:"127.0.0.1", port:Number(port), user, database:"mil_contabil_teste"});
    await db.connect();
    t.after(() => db.end());
    const query = async (sql:string) => (await db.query(sql)).rows;
    const denied = async (sql:string) => assert.rejects(query(sql), {code:"42501"});
    await denied("SELECT 1 FROM schema_migrations");
    await denied("SET ROLE mil_context_owner");
    await denied("SET ROLE " + (admin ? "mil_app" : "mil_platform_admin"));
    assert.deepEqual(await query(`SELECT rolname FROM pg_roles WHERE
      (rolname=current_user AND (rolinherit OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb))
      OR (rolname='mil_context_owner' AND (rolcanlogin OR rolsuper OR rolbypassrls))
      OR (rolsuper AND pg_has_role(oid,'SET'))`), []);
    await query("SET ROLE "+role);
    await denied("SELECT 1 FROM app_private.rls_context_secrets");
    await denied("UPDATE schema_migrations SET filename=filename WHERE false");
    await denied("DELETE FROM schema_migrations WHERE false");
    await denied("INSERT INTO schema_migrations(filename) SELECT 'invalid' WHERE false");
    assert.equal((await query(`SELECT has_table_privilege('public.schema_migrations',
      'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN') OR
      has_sequence_privilege('public.schema_migrations_id_seq','USAGE,UPDATE') AS unsafe`))[0].unsafe,false);
    if (admin) assert.equal((await query("SELECT count(*)::int n FROM schema_migrations"))[0].n,47);
    else await denied("SELECT 1 FROM schema_migrations");
    const tables = await query(`SELECT relname, pg_get_userbyid(relowner) AS owner,
      pg_has_role(relowner,'SET') AS assumable, row_security_active(oid) AS active,
      has_any_column_privilege(oid,'SELECT') AS readable,
      has_table_privilege(oid,'TRUNCATE,TRIGGER,MAINTAIN') AS elevated,
      ARRAY(SELECT privilege_type FROM aclexplode(c.relacl)
         WHERE grantee='mil_app'::regrole
         UNION ALL SELECT privilege_type || '(' || attname || ')' FROM pg_attribute a,
         LATERAL aclexplode(a.attacl) WHERE a.attrelid=c.oid AND grantee='mil_app'::regrole) AS grants,
      (SELECT string_agg(polname,',' ORDER BY polname) FROM pg_policy WHERE polrelid=c.oid) policies
      FROM pg_class c WHERE relnamespace='public'::regnamespace AND relkind='r'
      AND relrowsecurity AND NOT relforcerowsecurity ORDER BY relname`);
    assert.equal(tables.length,54);
    for (const row of tables) {
      const expected = matrix.get(row.relname);
      assert.ok(expected,row.relname);
      const sorted = (s:string) => s.split(/, */).sort();
      assert.deepEqual(sorted(row.policies || "Nenhuma"),sorted(expected.policies),row.relname);
      assert.deepEqual(row.grants.length ? row.grants.sort() : ["Nenhum"],sorted(expected.grants),row.relname);
      assert.equal(row.owner,"postgres",row.relname);
      assert.equal(row.assumable,false,row.relname);
      assert.equal(row.active,!admin,row.relname);
      assert.equal(row.elevated,false,row.relname);
      const sql='SELECT 1 FROM public."'+row.relname.replaceAll('"','""')+'" LIMIT 1';
      if (row.readable) {
        const rows=await query(sql);
        if (!admin && row.relname === "plans") {
          assert.equal(rows.length,1);
          assert.deepEqual(await query("SELECT 1 FROM plans WHERE is_active IS NOT TRUE"),[]);
          await denied("UPDATE plans SET is_active=false WHERE false");
        } else if (!admin) assert.equal(rows.length,0,row.relname);
      } else await denied(sql);
      t.diagnostic([role,row.relname,row.readable,row.elevated,row.policies].join(" "));
    }
  }
});
