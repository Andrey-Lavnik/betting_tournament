import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { AppModule } from './app.module';

function disableTelemetryExportUnlessConfigured(): void {
  process.env.OTEL_TRACES_EXPORTER ||= 'none';
  process.env.OTEL_LOGS_EXPORTER ||= 'none';
  process.env.OTEL_METRICS_EXPORTER ||= 'none';
}

async function bootstrap(): Promise<void> {
  disableTelemetryExportUnlessConfigured();
  const telemetry = new NodeSDK({ instrumentations: [] });
  telemetry.start();

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false, trustProxy: false }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  app.get(Logger).log(`betting_tournament listening on ${process.env.PORT ?? 3000}`);

  process.once('beforeExit', () => void telemetry.shutdown());
}

void bootstrap();
