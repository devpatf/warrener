import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { loadConfig, validateConfig } from './config/configuration';
import { runMigrations } from './database/migrator';

async function bootstrap(): Promise<void> {
  const cfg = loadConfig();
  validateConfig(cfg);
  const mlog = new Logger('Migrations');
  await runMigrations(cfg.databaseUrl, 'up', (m) => mlog.log(m));

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  configureApp(app, cfg);
  app.enableShutdownHooks();
  const failsafe = (sig: string) =>
    setTimeout(() => {
      new Logger('Shutdown').error(`Forced exit after ${sig}`);
      process.exit(1);
    }, 8000).unref();
  process.on('SIGTERM', () => failsafe('SIGTERM'));
  process.on('SIGINT', () => failsafe('SIGINT'));
  await app.listen(cfg.port);
  new Logger('Bootstrap').log(`Warrener server listening on :${cfg.port} (public URL ${cfg.publicUrl})`);
}

void bootstrap();
