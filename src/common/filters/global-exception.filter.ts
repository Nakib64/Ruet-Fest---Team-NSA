import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { DomainHttpException } from '../errors/domain.exception';
import { sanitizeErrorDetails } from '../utils/redact.util';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const requestId =
      (response.getHeader('X-Request-Id') as string | undefined) ??
      (request.headers['x-request-id'] as string | undefined) ??
      'unknown';

    if (exception instanceof DomainHttpException) {
      response.status(exception.getStatus()).json({ error: exception.code });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (
        typeof body === 'object' &&
        body !== null &&
        'error' in body &&
        typeof (body as { error: unknown }).error === 'string'
      ) {
        response.status(status).json({ error: (body as { error: string }).error });
        return;
      }
      if (status === HttpStatus.NOT_FOUND) {
        response.status(status).json({ error: 'NOT_FOUND' });
        return;
      }
      if (status === HttpStatus.METHOD_NOT_ALLOWED) {
        response.status(status).json({ error: 'METHOD_NOT_ALLOWED' });
        return;
      }
      response.status(status).json({ error: 'HTTP_ERROR' });
      return;
    }

    const rawMessage = exception instanceof Error ? exception.stack ?? exception.message : String(exception);
    this.logger.error(`[req:${requestId}] Unhandled error: ${sanitizeErrorDetails(rawMessage)}`);
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'INTERNAL_SERVER_ERROR' });
  }
}
