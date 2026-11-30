import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { Observable } from 'rxjs';
import { MetricsService } from './metrics.service';

@Injectable()
export class MetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const route = request.routeOptions?.url ?? request.url.split('?')[0];
    const method = request.method;
    const start = process.hrtime.bigint();
    this.metrics.httpInFlight.inc();

    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      const duration = Number(process.hrtime.bigint() - start) / 1e9;
      const statusCode = reply.statusCode || reply.raw.statusCode || 200;
      this.metrics.httpInFlight.dec();
      this.metrics.httpDuration.observe({ route, method }, duration);
      this.metrics.httpRequests.inc({ route, method, status: String(statusCode) });
    };
    reply.raw.once('finish', record);
    reply.raw.once('close', record);

    return next.handle();
  }
}
