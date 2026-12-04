import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { CorrelationRequest } from '@orderflow/common';
import type { Request } from 'express';
import { AssistantService } from './assistant.service';
import { AssistantChatDto } from './dto';
import type { AssistantChatResult } from './types';

@ApiTags('Assistant')
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Post('chat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ask the local AI shopping assistant for catalog recommendations' })
  @ApiOkResponse({ description: 'Assistant answer with real catalog products' })
  chat(@Body() input: AssistantChatDto, @Req() request: Request): Promise<AssistantChatResult> {
    return this.assistant.chat(input.message, (request as CorrelationRequest).correlationId);
  }
}
