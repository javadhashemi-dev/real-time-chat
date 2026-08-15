import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { DmsController } from './dms.controller';

@Module({
  imports: [AuthModule, ChatModule],
  controllers: [DmsController],
})
export class DmsModule {}
