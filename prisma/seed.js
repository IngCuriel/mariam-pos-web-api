import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const MIN_PASSWORD_LENGTH = 8;

/** Devuelve la contraseña de la variable de entorno, o null (con aviso) si falta o es corta. */
function readSeedPassword(envName) {
  const value = process.env[envName];
  if (!value) {
    console.log(`ℹ️  ${envName} no definida: se omite este usuario.`);
    return null;
  }
  if (value.length < MIN_PASSWORD_LENGTH) {
    console.warn(`⚠️  ${envName} debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres: se omite este usuario.`);
    return null;
  }
  return value;
}

async function main() {
  console.log('🌱 Iniciando seed de base de datos...');

  // Crear usuarios admin por defecto (solo si DEFAULT_ADMIN_PASSWORD está definida)
  const adminPassword = readSeedPassword('DEFAULT_ADMIN_PASSWORD');
  const defaultAdmins = [
    { email: 'admin@minisupercuriel.com', name: 'Administrador' },
    { email: 'superadmin@minisupercuriel.com', name: 'Super Administrador' },
  ];

  const hashedAdminPassword = adminPassword ? await bcrypt.hash(adminPassword, 10) : null;

  for (const adminUser of hashedAdminPassword ? defaultAdmins : []) {
    const existingAdmin = await prisma.user.findUnique({
      where: { email: adminUser.email },
    });

    if (!existingAdmin) {
      const admin = await prisma.user.create({
        data: {
          email: adminUser.email,
          name: adminUser.name,
          password: hashedAdminPassword,
          role: 'ADMIN',
          isActive: true,
        },
      });

      console.log(`✅ Usuario admin creado: ${adminUser.email} (ID: ${admin.id})`);
    } else {
      console.log(`ℹ️  Usuario admin ya existe: ${adminUser.email}`);
    }
  }

  // Crear usuario cliente de prueba (solo si SEED_CLIENT_PASSWORD está definida)
  const clientEmail = 'cliente@test.com';
  const clientPassword = readSeedPassword('SEED_CLIENT_PASSWORD');

  const existingClient = clientPassword
    ? await prisma.user.findUnique({ where: { email: clientEmail } })
    : undefined;

  if (clientPassword && !existingClient) {
    const hashedPassword = await bcrypt.hash(clientPassword, 10);
    
    const client = await prisma.user.create({
      data: {
        email: clientEmail,
        name: 'Cliente de Prueba',
        password: hashedPassword,
        role: 'CLIENTE',
        isActive: true
      }
    });

    console.log(`✅ Usuario cliente de prueba creado: ${clientEmail} (ID: ${client.id})`);
  } else if (existingClient) {
    console.log('ℹ️  Usuario cliente ya existe');
  }

  console.log('✨ Seed completado!');
}

main()
  .catch((e) => {
    console.error('❌ Error en seed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

