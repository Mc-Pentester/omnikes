-- Keep every existing organization ADMIN synchronized with the complete tenant permission catalogue.
-- This is additive: it never removes custom grants or changes non-ADMIN roles.
INSERT INTO "role_permissions" ("id", "roleId", "permissionId", "createdAt")
SELECT
  'rp-admin-catalog-' || md5(r."id" || ':' || p."id"),
  r."id",
  p."id",
  CURRENT_TIMESTAMP
FROM "roles" r
CROSS JOIN "permissions" p
WHERE r."name" = 'ADMIN'
  AND r."isGlobal" = TRUE
  AND r."storeId" IS NULL
  AND p."module" <> 'test'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
