import { Injectable, OnModuleInit } from '@nestjs/common';
import { ChatGateway } from '../chat/chat.gateway';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class RoomsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly chatGateway: ChatGateway,
  ) {}

  async onModuleInit() {
    const count = await this.prisma.room.count();
    if (count === 0) {
      await this.prisma.room.create({ data: { name: 'General' } });
    }
  }

  findAll() {
    return this.prisma.room.findMany({
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, createdAt: true },
    });
  }

  findById(roomId: string) {
    return this.prisma.room.findUnique({ where: { id: roomId } });
  }

  async create(name: string) {
    const trimmed = name.trim();
    const room = await this.prisma.room.upsert({
      where: { name: trimmed },
      update: {},
      create: { name: trimmed },
      select: { id: true, name: true, createdAt: true },
    });
    this.chatGateway.emitRoomCreated(room);
    return room;
  }
}
