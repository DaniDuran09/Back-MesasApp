import express from 'express';
import cors from 'cors';
import path from 'path';
import { setupSwagger } from './config/swagger';
// Rutas (se irán importando conforme las creemos)
import authRoutes from './routes/auth.routes';

const app = express();
const PORT = process.env.PORT || 3000;

// Configuración de Middlewares
// CORS configurado para permitir peticiones desde cualquier origen (ideal para React Native en desarrollo)
app.use(cors());
app.use(express.json()); // Para poder leer JSON del body

// Archivos estáticos (Para servir imágenes locales temporalmente)
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Swagger Docs
setupSwagger(app);

// Rutas base
app.get('/', (req, res) => {
  res.send('MesasApp API funcionando correctamente 🚀');
});

app.use('/api/auth', authRoutes);

app.listen(PORT, () => {
  console.log(`🚀 Servidor corriendo en http://localhost:${PORT}`);
});