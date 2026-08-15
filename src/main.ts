import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

function lanIPv4(): string[] {
  const ips: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

function isWsl(): boolean {
  try {
    return /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  app.enableCors({ origin: true, credentials: true });
  app.setGlobalPrefix('api');

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`[chat] server ready at http://localhost:${port}`);
  if (isWsl()) {
    for (const ip of lanIPv4()) {
      console.log(`[chat] open in the Windows browser: http://${ip}:${port}`);
    }
  }
}
void bootstrap();
