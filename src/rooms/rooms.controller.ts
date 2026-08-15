import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ChatService } from '../chat/chat.service';
import { RoomsService } from './rooms.service';

@Controller('rooms')
export class RoomsController {
  constructor(
    private readonly roomsService: RoomsService,
    private readonly chatService: ChatService,
  ) {}

  @Get()
  findAll() {
    return this.roomsService.findAll();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: { name?: string }) {
    if (typeof body?.name !== 'string' || !body.name.trim()) {
      throw new BadRequestException('Room name is required');
    }
    if (body.name.trim().length > 50) {
      throw new BadRequestException(
        'Room name is too long (max 50 characters)',
      );
    }
    return this.roomsService.create(body.name);
  }

  @Get(':roomId/messages')
  async findMessages(@Param('roomId') roomId: string) {
    const room = await this.roomsService.findById(roomId);
    if (!room) {
      throw new NotFoundException('Room not found');
    }
    return this.chatService.getHistory(roomId);
  }
}
