import type { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { prisma } from '../db/prisma';

const JWT_SECRET = process.env.JWT_SECRET || 'supersecret123';

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Registra un nuevo negocio y su dueño (SaaS)
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - businessName
 *               - adminName
 *               - adminEmail
 *               - adminPassword
 *             properties:
 *               businessName:
 *                 type: string
 *               adminName:
 *                 type: string
 *               adminEmail:
 *                 type: string
 *               adminPassword:
 *                 type: string
 *     responses:
 *       201:
 *         description: Negocio y administrador creados
 */
export const registerBusiness = async (req: Request, res: Response) => {
  try {
    const { businessName, adminName, adminEmail, adminPassword } = req.body;

    // Verificar si el correo ya existe
    const existingUser = await prisma.user.findUnique({
      where: { email: adminEmail },
    });
    if (existingUser) {
      return res.status(400).json({ error: 'El correo electrónico ya está en uso' });
    }

    // Hashear contraseña
    const hashedPassword = await bcrypt.hash(adminPassword, 10);

    // Crear negocio y admin en una sola transacción
    const business = await prisma.business.create({
      data: {
        name: businessName,
        users: {
          create: {
            name: adminName,
            email: adminEmail,
            password: hashedPassword,
            role: 'ADMIN',
          },
        },
      },
      include: {
        users: true, // Para obtener el user creado y retornar info
      },
    });

    const adminUser = business.users[0]!;

    // Generar Token
    const token = jwt.sign(
      { id: adminUser.id, businessId: business.id, role: adminUser.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      message: 'Negocio registrado exitosamente',
      token,
      business: { id: business.id, name: business.name },
      user: { id: adminUser.id, name: adminUser.name, role: adminUser.role },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
};

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Iniciar sesión
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *               password:
 *                 type: string
 *     responses:
 *       200:
 *         description: Login exitoso
 */
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }

    // Generar Token
    const token = jwt.sign(
      { id: user.id, businessId: user.businessId, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: { id: user.id, name: user.name, role: user.role, businessId: user.businessId },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
};
