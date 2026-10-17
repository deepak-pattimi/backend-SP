require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
prisma.$runCommandRaw({ ping: 1 })
  .then(() => console.log('Database connection OK'))
  .catch(() => { console.error('Database connection failed'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
