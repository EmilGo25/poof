import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { BedrockService } from './bedrock.service.js';

@Controller('integrations/bedrock')
export class BedrockController {
  constructor(private readonly bedrock: BedrockService) {}

  /** Last known status; never calls AWS. */
  @Get()
  status() {
    return this.bedrock.get();
  }

  /** Runs one tiny Converse call, at most every 5 minutes while access isn't ready. */
  @Post('check')
  @HttpCode(200)
  check() {
    return this.bedrock.check();
  }
}
