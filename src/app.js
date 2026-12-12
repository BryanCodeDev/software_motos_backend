const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const express = require('express');
const path = require('path');
const { errorHandler } = require('./middlewares/error-handler');
const { notFound } = require('./middlewares/not-found');

const config = require('./config');

const createApp = (apiRouter) => {
  const app = express();

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        const allowed = config.frontendUrls || [config.frontendUrl];
        if (!origin || allowed.includes(origin)) {
          callback(null, true);
        } else {
          callback(null, false);
        }
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Servir imágenes de diseños de stickers (disponible en local y producción).
  app.use('/img', express.static(path.join(__dirname, '../public/img')));

  app.use('/api', apiRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
};

module.exports = { createApp };

