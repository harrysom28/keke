import helmet from 'helmet';
import mongoSanitize from 'express-mongo-sanitize';
import xss from 'xss-clean';
import hpp from 'hpp';

/**
 * Drop Mongo operator keys ({"$ne": ...}) from parsed bodies. Must be mounted AFTER the body parsers: the instance in
 * securityMiddleware runs before them and only ever sees the query string and params. Keys containing dots are left
 * alone because they are not operators and stripping them would change what the apps send.
 */
export const sanitizeBody = mongoSanitize({ allowDots: true });

/**
 * Security middleware setup
 */
export const securityMiddleware = (app) => {
  // Set security HTTP headers
  app.use(
    helmet({
      contentSecurityPolicy: false, // Disable CSP for API
      crossOriginEmbedderPolicy: false,
    })
  );

  // Data sanitization against NoSQL query injection
  app.use(mongoSanitize());

  // Data sanitization against XSS
  app.use(xss());

  // Prevent parameter pollution
  app.use(
    hpp({
      whitelist: ['sort', 'page', 'limit', 'fields'], // Allow these parameters
    })
  );
};
