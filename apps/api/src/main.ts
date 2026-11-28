import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './bootstrap';
import { APP_CONFIG, AppConfig, loadDotEnv } from './config/config';

async function main() {
  loadDotEnv();
  const app = await createApp();
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.PORT);
  Logger.log(
    `SHASHAT ERP API listening on :${config.PORT} (auth: ${config.AUTH_MODE})`,
    'Bootstrap',
  );
}

void main();
