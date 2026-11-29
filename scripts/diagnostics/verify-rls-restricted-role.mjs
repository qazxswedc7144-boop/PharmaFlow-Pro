import pg from "pg";
import { randomUUID } from "node:crypto";

const { Client } = pg;
const adminUrl = process.env.DATABASE_URL;
const role = "pharmaflow_rls_app";
const password = "ci-rls-" + randomUUID() + "-" + randomUUID();
const tenantId = randomUUID();
const policyId = randomUUID();
let admin;
let app;
let roleCreated = false;
let tenantCreated = false;
let policyCreated = false;

const fail = (message) => { throw new Error("[RLS restricted-role] " + message); };
const literal = (value) => "'" + String(value).replaceAll("'", "''") + "'";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.NODE_ENV !== "test" || !adminUrl) {
  fail("CI-only diagnostic: NODE_ENV=test, GITHUB_ACTIONS=true and DATABASE_URL are required.");
}
const parsed = new URL(adminUrl);
if (!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
    parsed.pathname !== "/pharmaflow_test" || decodeURIComponent(parsed.username) !== "postgres") {
  fail("Refusing connection: DATABASE_URL must be local pharmaflow_test as postgres.");
}

admin = new Client({ connectionString: adminUrl });
try {
  await admin.connect();
  const identity = (await admin.query(
    "SELECT current_database() AS db, current_user AS role"
  )).rows[0];
  if (identity.db !== "pharmaflow_test" || identity.role !== "postgres") {
    fail("Unexpected admin connection identity: " + JSON.stringify(identity));
  }

  const inventory = (await admin.query(
    "SELECT c.relname AS table_name, c.relrowsecurity AS enabled, " +
    "c.relforcerowsecurity AS forced, owner.rolname AS owner, " +
    "COALESCE(json_agg(json_build_object('name', p.policyname, 'command', p.cmd, " +
    "'roles', p.roles, 'using', p.qual, 'with_check', p.with_check)) " +
    "FILTER (WHERE p.policyname IS NOT NULL), '[]'::json) AS policies " +
    "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace " +
    "JOIN pg_roles owner ON owner.oid=c.relowner " +
    "LEFT JOIN pg_policies p ON p.schemaname=n.nspname AND p.tablename=c.relname " +
    "WHERE n.nspname='public' AND c.relkind IN ('r','p') " +
    "GROUP BY c.relname,c.relrowsecurity,c.relforcerowsecurity,owner.rolname ORDER BY c.relname"
  )).rows;
  const target = inventory.find((t) => t.table_name === "tenant_sales_policies");
  if (!target || !target.enabled || target.forced || target.policies.length !== 0) {
    fail("Current tenant_sales_policies RLS state differs from expected ENABLE/no FORCE/no policies: " +
      JSON.stringify(target));
  }
  console.log("[RLS catalog] ENABLE:", JSON.stringify(inventory.filter(t => t.enabled).map(t => t.table_name)));
  console.log("[RLS catalog] FORCE:", JSON.stringify(inventory.filter(t => t.forced).map(t => t.table_name)));
  console.log("[RLS catalog] Policies:", JSON.stringify(inventory.filter(t => t.policies.length).map(t => ({
    table: t.table_name, policies: t.policies
  }))));
  console.log("[RLS catalog] Tables without RLS:", JSON.stringify(inventory.filter(t => !t.enabled).map(t => t.table_name)));
  console.log("[RLS catalog] Full inventory:", JSON.stringify(inventory));

  if ((await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) {
    fail("Role already exists; refusing to alter it.");
  }
  await admin.query("CREATE ROLE " + role + " LOGIN PASSWORD " + literal(password) +
    " NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT");
  roleCreated = true;
  await admin.query("GRANT CONNECT ON DATABASE pharmaflow_test TO " + role);
  await admin.query("GRANT USAGE ON SCHEMA public TO " + role);
  await admin.query("GRANT SELECT,INSERT,UPDATE,DELETE ON public.tenant_sales_policies TO " + role);

  await admin.query('INSERT INTO public.tenants ("id","name","createdAt","updatedAt") VALUES ($1,$2,NOW(),NOW())', [tenantId, "RLS fixture " + tenantId]);
  tenantCreated = true;
  await admin.query(
    'INSERT INTO public.tenant_sales_policies ' +
    '("id","tenantId","maxDiscountPercent","taxRatePercent","taxMode","createdAt","updatedAt") ' +
    "VALUES ($1,$2,5.00,0.00,'NONE',NOW(),NOW())", [policyId, tenantId]
  );
  policyCreated = true;

  const owner = (await admin.query(
    "SELECT r.rolname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace " +
    "JOIN pg_roles r ON r.oid=c.relowner WHERE n.nspname='public' AND c.relname='tenant_sales_policies'"
  )).rows[0].rolname;
  if (owner === role) fail("Restricted role owns the RLS table.");

  const appUrl = new URL(adminUrl);
  appUrl.username = role;
  appUrl.password = password;
  app = new Client({ connectionString: appUrl.toString() });
  await app.connect();

  const attrs = (await app.query(
    "SELECT current_user AS role, r.rolsuper, r.rolbypassrls, r.rolcreatedb, " +
    "r.rolcreaterole, current_database() AS db, " +
    "current_setting('app.current_tenant_id',true) AS tenant_context " +
    "FROM pg_roles r WHERE r.rolname=current_user"
  )).rows[0];
  if (attrs.role !== role || attrs.rolsuper || attrs.rolbypassrls ||
      attrs.rolcreatedb || attrs.rolcreaterole || attrs.db !== "pharmaflow_test") {
    fail("Connected role is not restricted: " + JSON.stringify(attrs));
  }
  if (attrs.tenant_context !== null) fail("Tenant context unexpectedly present: " + attrs.tenant_context);

  const ownership = (await app.query(
    "SELECT r.rolname AS owner, r.rolname=current_user AS is_owner " +
    "FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace " +
    "JOIN pg_roles r ON r.oid=c.relowner WHERE n.nspname='public' AND c.relname='tenant_sales_policies'"
  )).rows[0];
  if (ownership.is_owner) fail("Restricted connection is table owner.");

  const selected = await app.query('SELECT id FROM public.tenant_sales_policies');
  if (selected.rowCount !== 0) fail("SELECT leaked rows: " + selected.rowCount);

  let insertDenied = false;
  try {
    await app.query(
      'INSERT INTO public.tenant_sales_policies ' +
      '("id","tenantId","maxDiscountPercent","taxRatePercent","taxMode","createdAt","updatedAt") ' +
      "VALUES ($1,$2,10.00,0.00,'NONE',NOW(),NOW())", [randomUUID(), tenantId]
    );
  } catch (error) {
    if (error.code !== "42501") throw error;
    insertDenied = true;
  }
  if (!insertDenied) fail("INSERT succeeded despite no applicable policy.");

  const updated = await app.query(
    'UPDATE public.tenant_sales_policies SET "maxDiscountPercent"=99 WHERE id=$1', [policyId]
  );
  const deleted = await app.query(
    "DELETE FROM public.tenant_sales_policies WHERE id=$1", [policyId]
  );
  if (updated.rowCount !== 0 || deleted.rowCount !== 0) {
    fail("RLS allowed UPDATE/DELETE: " + JSON.stringify({ updated: updated.rowCount, deleted: deleted.rowCount }));
  }
  const preserved = await admin.query(
    'SELECT "maxDiscountPercent"::text AS value FROM public.tenant_sales_policies WHERE id=$1', [policyId]
  );
  if (preserved.rowCount !== 1 || preserved.rows[0].value !== "5.00") {
    fail("Owner verification: fixture row changed or deleted.");
  }
  const noTenant = await app.query("SELECT count(*)::int AS count FROM public.tenant_sales_policies");
  if (noTenant.rows[0].count !== 0) fail("Query without tenant_id predicate/context leaked rows.");

  console.log("[RLS restricted-role] PASS:", JSON.stringify({
    role: attrs.role, rolsuper: attrs.rolsuper, rolbypassrls: attrs.rolbypassrls,
    rolcreatedb: attrs.rolcreatedb, rolcreaterole: attrs.rolcreaterole,
    tableOwner: owner, tenantContextAtConnect: attrs.tenant_context,
    selectRows: selected.rowCount, insertDeniedWith42501: insertDenied,
    updateRowsAffected: updated.rowCount, deleteRowsAffected: deleted.rowCount,
    ownerConfirmedRowPreserved: true, noTenantContextRows: noTenant.rows[0].count
  }));
} finally {
  if (app) await app.end().catch(() => {});
  if (admin) {
    try {
      if (policyCreated) await admin.query("DELETE FROM public.tenant_sales_policies WHERE id=$1", [policyId]);
      if (tenantCreated) await admin.query('DELETE FROM public.tenants WHERE id=$1', [tenantId]);
      if (roleCreated) {
        await admin.query("DROP OWNED BY " + role);
        await admin.query("DROP ROLE IF EXISTS " + role);
      }
      const residue = (await admin.query(
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$1) AS role_exists, " +
        "EXISTS (SELECT 1 FROM public.tenant_sales_policies WHERE id=$2) AS policy_exists, " +
        "EXISTS (SELECT 1 FROM public.tenants WHERE id=$3) AS tenant_exists",
        [role, policyId, tenantId]
      )).rows[0];
      if (residue.role_exists || residue.policy_exists || residue.tenant_exists) {
        fail("Cleanup left temporary objects behind: " + JSON.stringify(residue));
      }
      console.log("[RLS restricted-role] Cleanup verified: temporary role and fixture rows removed.");
    } finally {
      await admin.end().catch(() => {});
    }
  }
}
