import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';

const REASONS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/** Error with the contract §0 body: { statusCode, error, message, code?, details? }. */
export class ApiError extends HttpException {
  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(
      {
        statusCode: status,
        error: REASONS[status] ?? 'Error',
        message,
        ...(code ? { code } : {}),
        ...(details !== undefined ? { details } : {}),
      },
      status,
    );
  }
}

export const badRequest = (m: string, code?: string, details?: unknown) => new ApiError(400, m, code, details);
export const unauthorized = (m: string, code?: string) => new ApiError(401, m, code);
export const forbidden = (m: string, code?: string) => new ApiError(403, m, code);
export const notFound = (m: string, code?: string) => new ApiError(404, m, code);
export const conflict = (m: string, code?: string, details?: unknown) => new ApiError(409, m, code, details);

/** RFC 6749 §5.2 error body ({ error, error_description }), used by /oauth/*. */
export class OAuthError extends HttpException {
  constructor(error: string, description?: string, status = 400) {
    super({ error, ...(description ? { error_description: description } : {}) }, status);
  }
}

/** Normalizes every error to the contract shape (OAuth errors pass through). */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) {
      res.end();
      return;
    }
    if (exception instanceof OAuthError) {
      res.status(exception.getStatus()).setHeader('Cache-Control', 'no-store').json(exception.getResponse());
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'object' && body !== null) {
        const b = body as Record<string, unknown>;
        const msg = b.message;
        const out: Record<string, unknown> = {
          statusCode: status,
          error: typeof b.error === 'string' ? b.error : (REASONS[status] ?? 'Error'),
          message: Array.isArray(msg) ? msg.join('; ') : typeof msg === 'string' ? msg : exception.message,
        };
        if (b.code) out.code = b.code;
        if (b.details !== undefined) out.details = b.details;
        else if (Array.isArray(msg)) out.details = msg;
        res.status(status).json(out);
        return;
      }
      res.status(status).json({ statusCode: status, error: REASONS[status] ?? 'Error', message: String(body) });
      return;
    }
    // Postgres unique violation → 409
    const pg = exception as { code?: string; detail?: string; constraint?: string };
    if (pg?.code === '23505') {
      res.status(409).json({
        statusCode: 409,
        error: 'Conflict',
        message: 'A resource with these values already exists',
        code: 'ALREADY_EXISTS',
        details: { constraint: pg.constraint },
      });
      return;
    }
    if (pg?.code === '22P02') {
      res.status(400).json({ statusCode: 400, error: 'Bad Request', message: 'Invalid identifier', code: 'INVALID_ID' });
      return;
    }
    this.logger.error(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'Internal server error',
    });
  }
}
