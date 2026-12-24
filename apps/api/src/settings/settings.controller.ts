import { Body, Controller, Get, HttpCode, Put } from '@nestjs/common';
import { z } from 'zod';
import { ClaudeTokenService } from './claude-token.service.js';

@Controller('settings')
export class SettingsController {
  constructor(private readonly claude: ClaudeTokenService) {}

  @Get('claude-token')
  claudeTokenStatus() {
    return this.claude.status();
  }

  @Put('claude-token')
  @HttpCode(204)
  async setClaudeToken(@Body() body: unknown) {
    const { token } = z.object({ token: z.string().min(1).max(500) }).parse(body);
    await this.claude.set(token);
  }
}
