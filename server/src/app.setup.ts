import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import * as fs from 'fs';
import * as path from 'path';
import { AppConfig } from './config/configuration';
import { AllExceptionsFilter } from './common/errors';
import { VERSION } from './version';

/** Shared app configuration for main.ts and e2e tests. */
export function configureApp(app: INestApplication, cfg: AppConfig): void {
  const ex = app as NestExpressApplication;
  ex.set('trust proxy', cfg.trustProxy);
  ex.disable('x-powered-by');
  ex.use(
    (req: express.Request, res: express.Response, next: express.NextFunction) =>
      req.path.startsWith('/api/explorer')
        ? next()
        : helmet({
            contentSecurityPolicy: {
              useDefaults: true,
              directives: {
                'default-src': ["'self'"],
                'script-src': ["'self'"],
                'style-src': ["'self'", "'unsafe-inline'"],
                'img-src': ["'self'", 'data:', 'blob:'],
                'font-src': ["'self'", 'data:'],
                'connect-src': ["'self'"],
                'frame-ancestors': ["'none'"],
                // CSP host-source grammar has no IPv6 literals ('http://[::1]:*' is ignored with a console
                // error); the OAuth consent page navigates to the loopback redirect via JS, not a form.
                'form-action': ["'self'", 'http://127.0.0.1:*'],
                'upgrade-insecure-requests': null,
              },
            },
            crossOriginEmbedderPolicy: false,
          })(req, res, next),
  );
  ex.use(cookieParser());
  ex.useBodyParser('json', { limit: '1mb' });
  ex.useBodyParser('urlencoded', { extended: false, limit: '64kb' });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  if (cfg.swaggerEnabled) {
    const doc = new DocumentBuilder()
      .setTitle('Warrener API')
      .setDescription('WireGuard network management — see docs/contracts.md')
      .setVersion(VERSION)
      .addBearerAuth()
      .addCookieAuth('wrn_session')
      .build();
    SwaggerModule.setup('api/explorer', app, SwaggerModule.createDocument(app, doc));
  }

  // Production static hosting: the dashboard (hash router, no SPA fallback needed) and downloads.
  if (cfg.production && fs.existsSync(cfg.webDistDir)) {
    ex.use('/', express.static(cfg.webDistDir, { index: 'index.html', maxAge: '1h' }));
  }
  if (cfg.downloadsDir && fs.existsSync(cfg.downloadsDir)) {
    const dir = cfg.downloadsDir;
    ex.use('/downloads', express.static(dir, { index: false, dotfiles: 'ignore' }));
    ex.use('/install.sh', (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const f = path.join(dir, 'install.sh');
      if (req.method !== 'GET' || req.path !== '/' || !fs.existsSync(f)) return next();
      // contracts §7: bake the public URL in so `curl … | sudo sh` needs no arguments.
      const script = fs.readFileSync(f, 'utf8').replaceAll('__WARRENER_URL__', cfg.publicUrl);
      res.type('text/x-shellscript').set('Cache-Control', 'no-cache').send(script);
    });
  }
}
