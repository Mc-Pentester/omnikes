/* eslint-disable @typescript-eslint/no-require-imports */
// Idempotent, data-preserving RBAC catalogue initializer for Windows installs.
// Safe to run again on an existing installation; creates no users, organizations,
// or demo data. It adds only missing standard tenant roles and never rewrites existing roles.
const path = require('node:path');
const fs = require('node:fs');
const packagedApp = path.resolve(__dirname, '..', 'app');
const sourceApp = path.resolve(__dirname, '..');
const app = fs.existsSync(path.join(packagedApp, 'node_modules', '@prisma', 'client'))
  ? packagedApp
  : sourceApp;

require(path.join(app, 'node_modules', 'dotenv')).config({ path: path.join(app, '.env') });
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required to initialize the RBAC catalogue.');

const { PrismaClient } = require(path.join(app, 'node_modules', '@prisma', 'client'));
const { PrismaPg } = require(path.join(app, 'node_modules', '@prisma', 'adapter-pg'));

const catalogCandidates = [
  path.join(app, 'config', 'rbac-catalog.json'),
  path.join(__dirname, 'rbac-catalog.json'),
  path.join(path.dirname(__dirname), 'config', 'rbac-catalog.json'),
];
const catalogPath = catalogCandidates.find((candidate) => fs.existsSync(candidate));
if (!catalogPath) {
  throw new Error('RBAC initialization failed: config/rbac-catalog.json was not found in the source or packaged application.');
}
const rbacCatalog = require(catalogPath);
const permissionCodes = rbacCatalog.permissionCodes;
const standardRoles = rbacCatalog.standardRoles;

function moduleFromCode(code) {
  const prefix = code.split('.')[0];
  if (prefix === 'sale' || prefix === 'payment') return 'sales';
  if (prefix === 'report') return 'reports';
  return prefix;
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
  log: ['error'],
});

async function main() {
  await prisma.$transaction(async (tx) => {
    for (const code of permissionCodes) {
      await tx.permission.upsert({
        where: { code },
        update: {},
        create: {
          code,
          description: 'Permission ' + code,
          module: moduleFromCode(code),
        },
      });
    }

    for (const definition of rbacCatalog.platformPermissions || []) {
      await tx.platformPermission.upsert({ where: { code: definition.code }, update: {}, create: definition });
    }

    // Platform authorization is separate from tenant RBAC. Keep the
    // subscription operator role available on fresh and upgraded installs.
    const platformRole = await tx.platformRole.upsert({
      where: { name: 'OMNIKES_PLATFORM_OPERATOR' },
      // Preserve an existing operator-role suspension during routine installs.
      // Only a newly created role is active by default; explicit bootstrap may
      // activate it after the operator setup has been deliberately requested.
      update: {
        description: 'Opérateur OmniKès autorisé à gérer les abonnements de la plateforme',
      },
      create: {
        name: 'OMNIKES_PLATFORM_OPERATOR',
        description: 'Opérateur OmniKès autorisé à gérer les abonnements de la plateforme',
        isActive: true,
      },
      select: { id: true },
    });
    const platformPermissions = await tx.platformPermission.findMany({
      where: { code: { in: (rbacCatalog.platformPermissions || []).map((item) => item.code) } },
      select: { id: true },
    });
    if ((rbacCatalog.platformPermissions || []).length > 0 && platformPermissions.length === 0) {
      throw new Error('RBAC initialization failed: platform permission catalogue is empty.');
    }
    await tx.platformRolePermission.createMany({
      data: platformPermissions.map((permission) => ({
        platformRoleId: platformRole.id,
        platformPermissionId: permission.id,
      })),
      skipDuplicates: true,
    });
  });

  const count = await prisma.permission.count();
  if (count === 0) throw new Error('RBAC initialization failed: permission catalogue is empty.');

  // Upgrade-safe tenant bootstrap: provision any missing standard roles.
  // Existing roles and permissions are never overwritten or deleted.
  const organizations = await prisma.organization.findMany({ select: { id: true } });
  for (const organization of organizations) {
    await prisma.$transaction(async (tx) => {
      // Test-only permissions are never granted to organization roles.
      const catalog = await tx.permission.findMany({
        where: { module: { not: 'test' } },
        select: { id: true, code: true },
      });

      let adminRoleId = null;
      for (const definition of standardRoles) {
        const existing = await tx.role.findFirst({
          where: { organizationId: organization.id, name: definition.name, isGlobal: true, storeId: null },
          select: { id: true },
        });
        const selectedPermissions = definition.permissionCodes === null
          ? catalog
          : definition.permissionCodes.map((code) => {
              const permission = catalog.find((item) => item.code === code);
              if (!permission) throw new Error('RBAC initialization failed: missing permission ' + code + ' for role ' + definition.name);
              return permission;
            });

        if (existing) {
          // ADMIN is the organization superuser: add newly catalogued tenant
          // permissions without removing existing/custom grants.
          if (definition.name === 'ADMIN' && definition.permissionCodes === null) {
            await tx.rolePermission.createMany({
              data: selectedPermissions.map((permission) => ({ roleId: existing.id, permissionId: permission.id })),
              skipDuplicates: true,
            });
            adminRoleId = existing.id;
          }
          // Preserve all existing non-ADMIN role customizations.
          continue;
        }

        const role = await tx.role.create({
          data: {
            organizationId: organization.id,
            name: definition.name,
            description: definition.description,
            isGlobal: true,
            storeId: null,
          },
          select: { id: true },
        });
        await tx.rolePermission.createMany({
          data: selectedPermissions.map((permission) => ({ roleId: role.id, permissionId: permission.id })),
          skipDuplicates: true,
        });
        if (definition.name === 'ADMIN') adminRoleId = role.id;
      }

      // Recover a locked-out, genuinely single-user organization without
      // granting ADMIN to an arbitrary account in a multi-user organization.
      // Only act when nobody has a tenant role and exactly one active user exists in total.
      if (adminRoleId) {
        const [organizationUsers, existingAssignments] = await Promise.all([
          tx.user.findMany({
            where: { organizationId: organization.id },
            select: { id: true, isActive: true },
          }),
          tx.userRole.findMany({
            where: { user: { organizationId: organization.id } },
            select: { userId: true },
            take: 1,
          }),
        ]);
        // Require exactly one user in total, not merely one active user:
        // inactive/pending accounts must prevent automatic privilege recovery.
        if (
          organizationUsers.length === 1 &&
          organizationUsers[0].isActive &&
          existingAssignments.length === 0
        ) {
          await tx.userRole.create({
            data: { userId: organizationUsers[0].id, roleId: adminRoleId },
          });
          console.log('Recovered initial ADMIN assignment for organization ' + organization.id + '.');
        }
      }
    });
  }

  console.log('OmniKès RBAC catalogue initialized: ' + permissionCodes.length + ' tenant permissions defined; ' + count + ' present; missing cashier roles repaired without overwriting existing roles.');
}

main()
  .catch((error) => {
    console.error('OmniKès RBAC catalogue initialization failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
