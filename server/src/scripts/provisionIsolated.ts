/**
 * Provision a Private Isolated Cloud instance (server/docs/DEPLOYMENT_MODELS.md, P1).
 *
 * A fresh isolated instance has an empty database after `prisma migrate deploy`.
 * This script makes it usable: it creates the ONE tenant this instance serves and
 * its first admin user, then seeds connector defaults. It is idempotent — running
 * it again creates nothing new, so provision-isolated.sh can re-run it safely.
 *
 * It reads its inputs from the environment so no secret is ever passed on the
 * command line (where it would land in shell history / the process table):
 *
 *   ISOLATED_CLIENT_NUMBER   e.g. ACME-0001   (format: 2-5 letters, hyphen, 4 digits)
 *   ISOLATED_CLIENT_NAME     e.g. "Acme Ltd"
 *   ISOLATED_ADMIN_EMAIL     the first admin's login email
 *   ISOLATED_ADMIN_PASSWORD  the first admin's password (set once, change on first login)
 *   ISOLATED_ADMIN_NAME      the admin's display name        (optional, defaults to the email)
 *   ISOLATED_ADMIN_EMPCODE   the admin's employee code       (optional, defaults to ADMIN)
 *
 * Usage (from server/, inside the container or on the box):
 *   node dist/scripts/provisionIsolated.js
 */
import prisma from '../db/prisma';
import { createTenant } from '../services/tenantService';
import { createUser } from '../services/authService';
import { bootstrapTenant } from '../services/tenantBootstrap';

function required(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`[provision-isolated] missing required env var: ${name}`);
    process.exit(1);
  }
  return v.trim();
}

async function main() {
  // Only ever on a Private Cloud instance: on the shared platform this would create a tenant and an admin by accident.
  if (process.env.DEPLOYMENT_MODE !== 'isolated') {
    console.error('[provision-isolated] refused: DEPLOYMENT_MODE is not "isolated" (this script runs only on a Private Cloud instance)');
    process.exit(1);
  }
  const clientNumber = required('ISOLATED_CLIENT_NUMBER');
  const clientName = required('ISOLATED_CLIENT_NAME');
  const adminEmail = required('ISOLATED_ADMIN_EMAIL');
  const adminPassword = required('ISOLATED_ADMIN_PASSWORD');
  const adminName = (process.env.ISOLATED_ADMIN_NAME || '').trim() || adminEmail;
  const adminEmpcode = (process.env.ISOLATED_ADMIN_EMPCODE || '').trim() || 'ADMIN';

  if (adminPassword.length < 8) {
    console.error('[provision-isolated] ISOLATED_ADMIN_PASSWORD must be at least 8 characters');
    process.exit(1);
  }

  // 1. The one tenant. createTenant rejects a duplicate client number, so when it
  //    already exists we treat that as "already provisioned" and carry on.
  const existingTenant = await prisma.tenant.findUnique({ where: { clientNumber } });
  if (existingTenant) {
    console.log(`[provision-isolated] tenant ${clientNumber} already exists — leaving it as is`);
  } else {
    await createTenant(clientName, clientNumber);
    console.log(`[provision-isolated] created tenant ${clientNumber} (${clientName})`);
  }

  // createTenant seeds connectors fire-and-forget; call it directly too so the
  // result is deterministic whether or not the tenant was new.
  await bootstrapTenant(clientNumber);

  // 2. The first admin. Idempotent on the email: if a user with that email already
  //    exists we do not touch it (never reset a live admin's password by re-running).
  const existingAdmin = await prisma.user.findFirst({ where: { email: adminEmail } });
  if (existingAdmin) {
    console.log(`[provision-isolated] admin ${adminEmail} already exists — leaving it as is`);
  } else {
    const admin = await createUser({
      clientNumber,
      empcode: adminEmpcode,
      name: adminName,
      email: adminEmail,
      password: adminPassword,
      userType: 'AD',
    });
    console.log(`[provision-isolated] created admin ${adminEmail} (id ${admin.id}) for ${clientNumber}`);
  }

  console.log('[provision-isolated] done.');
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('[provision-isolated] failed:', err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
