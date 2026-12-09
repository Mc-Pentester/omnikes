/* Real PostgreSQL upgrade/recovery proof for installer/initialize-rbac.cjs.
 * Run only against a disposable, migrated CI database.
 */
let spawnSync;
let prisma;

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
const suffix = Date.now().toString();
const createdOrganizationIds = [];

async function createOrganization(name) {
  const organization = await prisma.organization.create({
    data: {
      name: `RBAC recovery ${name} ${suffix}`,
      slug: `rbac-recovery-${name.toLowerCase()}-${suffix}`,
      country: 'HT',
      currency: 'HTG',
      users: {
        create: {
          email: `rbac-${name.toLowerCase()}-${suffix}@omnikes.test`,
          password: 'not-a-real-login-password',
          isActive: true,
        },
      },
    },
    include: { users: true },
  });
  createdOrganizationIds.push(organization.id);
  return organization;
}

function runInitializer() {
  const result = spawnSync(process.execPath, ['installer/initialize-rbac.cjs'], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    throw new Error(`RBAC initializer failed with exit code ${result.status}`);
  }
}

async function main() {
  const [childProcess, prismaClient, prismaAdapter] = await Promise.all([
    import('node:child_process'),
    import('@prisma/client'),
    import('@prisma/adapter-pg'),
  ]);
  spawnSync = childProcess.spawnSync;
  prisma = new prismaClient.PrismaClient({
    adapter: new prismaAdapter.PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });

  const single = await createOrganization('single');
  const multi = await createOrganization('multi');
  const assigned = await createOrganization('assigned');

  await prisma.user.create({
    data: {
      organizationId: multi.id,
      email: `rbac-multi-pending-${suffix}@omnikes.test`,
      password: 'not-a-real-login-password',
      isActive: false,
    },
  });

  const customPermission = await prisma.permission.create({
    data: {
      code: `test.rbac-recovery.custom-${suffix}`,
      description: 'Custom permission preservation integration test',
      module: 'test',
    },
  });
  const customRole = await prisma.role.create({
    data: {
      organizationId: assigned.id,
      name: `CUSTOM_KEEP_${suffix}`,
      description: 'Must survive RBAC initializer',
      isGlobal: true,
    },
  });
  await prisma.rolePermission.create({
    data: { roleId: customRole.id, permissionId: customPermission.id },
  });
  await prisma.userRole.create({
    data: { userId: assigned.users[0].id, roleId: customRole.id },
  });

  runInitializer();

  const singleAssignments = await prisma.userRole.findMany({
    where: { userId: single.users[0].id },
    include: { role: true },
  });
  if (singleAssignments.length !== 1 || singleAssignments[0].role.name !== 'ADMIN') {
    throw new Error('Single active user was not assigned exactly one ADMIN role.');
  }

  const multiAssignments = await prisma.userRole.count({
    where: { user: { organizationId: multi.id } },
  });
  if (multiAssignments !== 0) {
    throw new Error('Initializer promoted a user in an organization with an additional inactive account.');
  }

  const preservedAssignment = await prisma.userRole.findUnique({
    where: { userId_roleId: { userId: assigned.users[0].id, roleId: customRole.id } },
  });
  const preservedGrant = await prisma.rolePermission.findUnique({
    where: { roleId_permissionId: { roleId: customRole.id, permissionId: customPermission.id } },
  });
  const preservedRole = await prisma.role.findUnique({ where: { id: customRole.id } });
  if (!preservedAssignment || !preservedGrant || !preservedRole) {
    throw new Error('Existing custom role, assignment, or permission grant was not preserved.');
  }

  runInitializer();
  const rerunAssignments = await prisma.userRole.count({
    where: { userId: single.users[0].id },
  });
  if (rerunAssignments !== 1) {
    throw new Error(`Initializer is not idempotent: expected 1 ADMIN assignment after rerun, got ${rerunAssignments}.`);
  }

  console.log('PASS: real PostgreSQL RBAC upgrade/recovery scenarios (single-user, idempotency, inactive extra user, custom-role preservation).');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (!prisma) return;
    if (createdOrganizationIds.length) {
      await prisma.organization.deleteMany({
        where: { id: { in: createdOrganizationIds } },
      });
    }
    await prisma.permission.deleteMany({
      where: { code: { startsWith: `test.rbac-recovery.custom-${suffix}` } },
    });
    await prisma.$disconnect();
  });
