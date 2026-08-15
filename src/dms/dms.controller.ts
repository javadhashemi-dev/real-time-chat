import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/auth.guard';
import { ChatService } from '../chat/chat.service';

type AuthedRequest = Request & {
  user: { id: string; email: string; createdAt: Date };
};

@UseGuards(JwtAuthGuard)
@Controller('dms')
export class DmsController {
  constructor(private readonly chatService: ChatService) {}

  @Get()
  list(@Req() req: AuthedRequest) {
    return this.chatService.getDirectMessageConversations(req.user.email);
  }

  @Get(':peerEmail/messages')
  async history(
    @Req() req: AuthedRequest,
    @Param('peerEmail') peerEmail: string,
  ) {
    const normalized = peerEmail.trim().toLowerCase();
    if (normalized === req.user.email) {
      throw new BadRequestException('You cannot open a DM with yourself');
    }
    const peer = await this.chatService.getUserByEmail(normalized);
    if (!peer) {
      throw new NotFoundException('User not found');
    }
    const { messages } = await this.chatService.getDirectMessageHistory(
      req.user.email,
      normalized,
    );
    return messages;
  }
}
