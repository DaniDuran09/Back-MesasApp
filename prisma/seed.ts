import "dotenv/config";
import { hashPassword } from "../src/shared/crypto/crypto.js";
import { closeDbPools, prismaAdmin } from "../src/shared/db/prisma.js";

async function seed(): Promise<void> {
  console.log("[seed] Inicializando datos de prueba (Tenant Piloto + Tenant B para pruebas RLS)...");

  const tenantA = await prismaAdmin.tenant.upsert({
    where: { slug: "eventos-la-estrella" },
    update: {},
    create: {
      slug: "eventos-la-estrella",
      name: "Eventos La Estrella",
      legalName: "Eventos La Estrella S.A. de C.V.",
      officialPhone: "+5215512345678",
      originAddress: "Av. Reforma 100, Centro, CDMX",
      phoneNumberId: "TEST_PHONE_NUMBER_ID_A",
      wabaId: "TEST_WABA_ID_A",
      preReserveHours: 2,
      monthlyTokenLimit: 500000,
    },
  });

  const tenantB = await prismaAdmin.tenant.upsert({
    where: { slug: "renta-express-b" },
    update: {},
    create: {
      slug: "renta-express-b",
      name: "Renta Express (Tenant B)",
      officialPhone: "+5215599998888",
      originAddress: "Col. Norte 45, Monterrey",
      phoneNumberId: "TEST_PHONE_NUMBER_ID_B",
      wabaId: "TEST_WABA_ID_B",
    },
  });

  const adminPass = await hashPassword("Admin123!");
  const empPass = await hashPassword("Chofer123!");

  const adminA = await prismaAdmin.user.upsert({
    where: { phone: "+525512345678" },
    update: {},
    create: {
      tenantId: tenantA.id,
      name: "Carlos Mendoza (Admin)",
      phone: "+525512345678",
      email: "admin@laestrella.test",
      passwordHash: adminPass,
      role: "admin",
    },
  });

  const driverA = await prismaAdmin.user.upsert({
    where: { phone: "+525512345679" },
    update: {},
    create: {
      tenantId: tenantA.id,
      name: "Luis Hernández (Chofer)",
      phone: "+525512345679",
      email: "chofer@laestrella.test",
      passwordHash: empPass,
      role: "employee",
    },
  });

  await prismaAdmin.user.upsert({
    where: { phone: "+525599998888" },
    update: {},
    create: {
      tenantId: tenantB.id,
      name: "Sofía Ruiz (Admin B)",
      phone: "+525599998888",
      email: "admin@rentaexpress.test",
      passwordHash: adminPass,
      role: "admin",
    },
  });

  const existingProductsA = await prismaAdmin.product.count({ where: { tenantId: tenantA.id } });
  if (existingProductsA === 0) {
    await prismaAdmin.product.createMany({
      data: [
        {
          tenantId: tenantA.id,
          sku: "SIL-TIF-01",
          name: "Silla Tiffany Blanca",
          model: "Tiffany Resina",
          category: "Sillas",
          description: "Silla elegante para eventos con cojín blanco incluido.",
          totalQty: 100,
          dailyPrice: "35.00",
          extraDayRate: "0.50",
          bufferHours: 4,
        },
        {
          tenantId: tenantA.id,
          sku: "SIL-PLE-01",
          name: "Silla Plegable Negra",
          model: "Plegable Reforzada",
          category: "Sillas",
          description: "Silla plegable de acero y polietileno de alta densidad.",
          totalQty: 200,
          dailyPrice: "15.00",
          extraDayRate: "0.50",
          bufferHours: 3,
        },
        {
          tenantId: tenantA.id,
          sku: "MES-RED-10",
          name: "Mesa Redonda 10 Personas",
          model: "1.50m Fibra de Vidrio",
          category: "Mesas",
          description: "Mesa redonda estándar para 10 comensales.",
          totalQty: 25,
          dailyPrice: "120.00",
          extraDayRate: "0.50",
          bufferHours: 4,
        },
        {
          tenantId: tenantA.id,
          sku: "MAN-BLA-01",
          name: "Mantel Redondo Blanco",
          model: "Tergal 3m",
          category: "Mantelería",
          description: "Mantel blanco lavable para mesa redonda de 10 personas.",
          totalQty: 40,
          dailyPrice: "65.00",
          extraDayRate: "0.40",
          bufferHours: 12,
        },
      ],
    });
  }

  const existingZonesA = await prismaAdmin.shippingZone.count({ where: { tenantId: tenantA.id } });
  if (existingZonesA === 0) {
    await prismaAdmin.shippingZone.createMany({
      data: [
        {
          tenantId: tenantA.id,
          name: "Zona Centro",
          postalCodes: ["06000", "06010", "06500", "06600"],
          neighborhoods: ["Centro", "Juárez", "Cuauhtémoc", "Roma"],
          flatFee: "250.00",
          extraKmFee: "25.00",
          maneuverFee: "150.00",
        },
        {
          tenantId: tenantA.id,
          name: "Zona Sur",
          postalCodes: ["04000", "04100", "04300"],
          neighborhoods: ["Coyoacán", "Del Carmen", "Pedregal"],
          flatFee: "400.00",
          extraKmFee: "30.00",
          maneuverFee: "200.00",
        },
      ],
    });
  }

  const existingVehiclesA = await prismaAdmin.vehicle.count({ where: { tenantId: tenantA.id } });
  if (existingVehiclesA === 0) {
    await prismaAdmin.vehicle.create({
      data: {
        tenantId: tenantA.id,
        plates: "ABC-123-A",
        model: "Nissan NP300 Estacas",
        capacityNotes: "Hasta 150 sillas y 15 mesas",
        defaultDriverId: driverA.id,
      },
    });
  }

  const existingProductsB = await prismaAdmin.product.count({ where: { tenantId: tenantB.id } });
  if (existingProductsB === 0) {
    await prismaAdmin.product.create({
      data: {
        tenantId: tenantB.id,
        sku: "B-CARPA-01",
        name: "Carpa 6x6 Blanca",
        category: "Carpas",
        totalQty: 5,
        dailyPrice: "1500.00",
        bufferHours: 6,
      },
    });
  }

  console.log("[seed] Listo:");
  console.log(`  Tenant A (${tenantA.slug}): ${tenantA.id}`);
  console.log(`    Admin:  ${adminA.email} / Admin123!`);
  console.log(`    Chofer: ${driverA.email} / Chofer123!`);
  console.log(`  Tenant B (${tenantB.slug}): ${tenantB.id}`);
  console.log(`    Admin:  admin@rentaexpress.test / Admin123!`);
}

seed()
  .catch((err) => {
    console.error("[seed] Error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDbPools();
  });
