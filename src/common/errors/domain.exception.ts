import { HttpException, HttpStatus } from '@nestjs/common';

export type NightWatchErrorCode =
  | 'MALFORMED_JSON'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD'
  | 'UNKNOWN_TYPE'
  | 'UNKNOWN_SESSION'
  | 'UNKNOWN_ACCOUNT'
  | 'PAYLOAD_MISMATCH'
  | 'STALE_SEQ'
  | 'COMPILATION_FAILED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'UNAUTHORIZED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'INTERNAL_SERVER_ERROR';

export class DomainHttpException extends HttpException {
  public readonly code: NightWatchErrorCode;

  constructor(status: HttpStatus | number, code: NightWatchErrorCode) {
    super({ error: code }, status);
    this.code = code;
  }
}
