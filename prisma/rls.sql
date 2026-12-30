-- ==============================================================================
-- SillitasApp — PostgreSQL Row-Level Security (RLS) & App Role Setup
-- Ejecutar después de aplicar el esquema Prisma.
-- ==============================================================================

-- 1. Crear rol de aplicación SIN privilegio BYPASSRLS
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'sillitas_app') THEN
    CREATE ROLE sillitas_app LOGIN PASSWORD 'sillitas_app_dev_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO sillitas_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sillitas_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sillitas_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sillitas_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO sillitas_app;

-- 2. Habilitar y forzar RLS en todas las tablas con tenant_id
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'users',
    'customers',
    'products',
    'packages',
    'package_items',
    'shipping_zones',
    'quotes',
    'orders',
    'order_items',
    'order_modification_requests',
    'vehicles',
    'fulfillments',
    'evidences',
    'inventory_logs',
    'ai_conversations',
    'ai_messages',
    'audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I
       FOR ALL
       USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
       WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid);',
      tbl
    );
  END LOOP;
END
$$;

-- 3. Función SECURITY DEFINER segura para login por teléfono (sin desactivar RLS)
DROP FUNCTION IF EXISTS auth_lookup_user(TEXT);
CREATE OR REPLACE FUNCTION auth_lookup_user(p_phone TEXT)
RETURNS TABLE (
  id UUID,
  tenant_id UUID,
  name TEXT,
  phone TEXT,
  email TEXT,
  password_hash TEXT,
  role "UserRole",
  active BOOLEAN,
  tenant_name TEXT,
  tenant_slug TEXT,
  tenant_official_phone TEXT,
  subscription_status TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.id,
    u.tenant_id,
    u.name,
    u.phone,
    u.email,
    u.password_hash,
    u.role,
    u.active,
    t.name AS tenant_name,
    t.slug AS tenant_slug,
    t.official_phone AS tenant_official_phone,
    t.subscription_status
  FROM users u
  INNER JOIN tenants t ON t.id = u.tenant_id
  WHERE u.phone = p_phone
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION auth_lookup_user(TEXT) TO sillitas_app;
