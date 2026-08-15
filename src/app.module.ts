import { Module } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'node:path';
import { AuthModule } from './auth/auth.module';
import { ChatModule } from './chat/chat.module';
import { DmsModule } from './dms/dms.module';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { RoomsModule } from './rooms/rooms.module';

@Module({
  imports: [
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
    }),
    RedisModule,
    PrismaModule,
    AuthModule,
    ChatModule,
    RoomsModule,
    DmsModule,
    HealthModule,
  ],
})
export class AppModule {}
