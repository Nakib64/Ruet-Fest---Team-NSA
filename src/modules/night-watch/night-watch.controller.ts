import { Body, Controller, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { SessionManagerService } from './session-manager.service';

@Controller('decide')
export class NightWatchController {
  constructor(private readonly sessionManager: SessionManagerService) {}

  @Post()
  async decide(@Body() body: unknown, @Res() res: Response): Promise<void> {
    const result = await this.sessionManager.processEvent(body);
    res.status(result.status).json(result.body);
  }
}
