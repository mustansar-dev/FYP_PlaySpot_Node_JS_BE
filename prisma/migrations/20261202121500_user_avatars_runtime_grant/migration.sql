-- The migrator role owns user_avatars, but some local databases run the API as a role that
-- owns the older tables (or holds explicit grants on them) without default privileges for new
-- tables. Give user_avatars the same reach as public.users: grant it to the owner of users and to
-- every role with INSERT on users, other than the migrating role. Elsewhere this is a no-op.
DO $$
DECLARE runtime_role name;
BEGIN
  FOR runtime_role IN
    SELECT pg_get_userbyid(class.relowner)
    FROM pg_class AS class
    WHERE class.oid = 'public.users'::regclass
    UNION
    SELECT role.rolname
    FROM pg_class AS class
    CROSS JOIN LATERAL aclexplode(class.relacl) AS acl
    JOIN pg_roles AS role ON role.oid = acl.grantee
    WHERE class.oid = 'public.users'::regclass
      AND acl.privilege_type = 'INSERT'
  LOOP
    IF runtime_role <> current_user THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON TABLE public.user_avatars TO %I', runtime_role);
    END IF;
  END LOOP;
END $$;
