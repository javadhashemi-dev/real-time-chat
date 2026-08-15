import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import type { DefaultEventsMap, Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../auth/auth.service';
import { ChatService } from './chat.service';
import type { JoinRoomDto } from './dto/join-room.dto';
import type { SendMessageDto } from './dto/send-message.dto';
import type { TypingDto } from './dto/typing.dto';
import type { OpenDmDto } from './dto/open-dm.dto';
import type { SendDmDto } from './dto/send-dm.dto';
import type { DmTypingDto } from './dto/dm-typing.dto';

const MAX_MESSAGE_LENGTH = 2000;

interface SocketData {
  email: string;
  roomId?: string;
}

type ChatSocket = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  SocketData
>;

@WebSocketGateway({
  cors: { origin: true, credentials: true },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private server!: Server;

  constructor(
    private readonly chatService: ChatService,
    private readonly authService: AuthService,
    private readonly jwtService: JwtService,
  ) {}

  afterInit(): void {
    this.server.use((client: ChatSocket, next) => {
      this.authenticate(client)
        .then((email) => {
          client.data.email = email;
          next();
        })
        .catch((err: unknown) => {
          const message =
            err instanceof Error ? err.message : 'Invalid or expired token.';
          next(new Error(message));
        });
    });
  }

  private async authenticate(client: ChatSocket): Promise<string> {
    const auth = client.handshake.auth as Record<string, unknown> | undefined;
    const query = client.handshake.query as Record<string, unknown> | undefined;
    const raw = auth?.token ?? query?.token;
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new WsException(
        'A token is required. Connect with { auth: { token } } or { query: { token } }.',
      );
    }
    const payload = this.jwtService.verify<{ sub: string; email: string }>(
      raw.trim(),
    );
    const user = await this.authService.validateJwtPayload(payload);
    if (!user) {
      throw new WsException('Invalid or expired token. Log in again.');
    }
    return user.email;
  }

  private static roomName(roomId: string): string {
    return `room:${roomId}`;
  }

  private static userRoom(email: string): string {
    return `user:${email}`;
  }

  emitRoomCreated(room: { id: string; name: string; createdAt: Date }): void {
    this.server.emit('room:new', room);
  }

  private async broadcastOnlineUsers(): Promise<void> {
    this.server.emit('users:online', {
      users: await this.chatService.getOnlineUsers(),
    });
  }

  async handleConnection(client: ChatSocket): Promise<void> {
    const email = client.data.email;
    void client.join(ChatGateway.userRoom(email));
    await this.chatService.markOnline(email);
    client.emit('ready', { email });
    await this.broadcastOnlineUsers();
  }

  async handleDisconnect(client: ChatSocket): Promise<void> {
    const email = client.data.email;
    if (email) {
      await this.chatService.markOffline(email);
      await this.broadcastOnlineUsers();
    }
    const roomId = await this.chatService.removeUser(client.id);
    if (!roomId) {
      return;
    }
    const roomName = ChatGateway.roomName(roomId);
    this.server.to(roomName).emit('users:update', {
      roomId,
      users: await this.chatService.getUsers(roomId),
    });
    this.server.to(roomName).emit('system', {
      roomId,
      content: `${email} left the room`,
    });
  }

  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: JoinRoomDto,
  ): Promise<void> {
    const roomId = payload?.roomId;
    if (!roomId) {
      client.emit('error', { message: 'roomId is required' });
      return;
    }

    const room = await this.chatService.getRoomById(roomId);
    if (!room) {
      client.emit('error', { message: 'Room not found' });
      return;
    }

    const previousRoomId = client.data.roomId;
    if (previousRoomId) {
      const previousRoomName = ChatGateway.roomName(previousRoomId);
      void client.leave(previousRoomName);
      await this.chatService.leaveRoom(previousRoomId, client.id);
      this.server.to(previousRoomName).emit('users:update', {
        roomId: previousRoomId,
        users: await this.chatService.getUsers(previousRoomId),
      });
    }

    client.data.roomId = room.id;
    const roomName = ChatGateway.roomName(room.id);
    void client.join(roomName);
    await this.chatService.addUser(room.id, client.id, client.data.email);

    const [history, users] = await Promise.all([
      this.chatService.getHistory(room.id),
      this.chatService.getUsers(room.id),
    ]);

    client.emit('history', { roomId: room.id, messages: history });
    this.server.to(roomName).emit('users:update', { roomId: room.id, users });
    this.server.to(roomName).emit('system', {
      roomId: room.id,
      content: `${client.data.email} joined the room`,
    });
  }

  @SubscribeMessage('leaveRoom')
  async handleLeaveRoom(@ConnectedSocket() client: ChatSocket): Promise<void> {
    const roomId = client.data.roomId;
    if (!roomId) {
      return;
    }
    client.data.roomId = undefined;
    void client.leave(ChatGateway.roomName(roomId));
    await this.chatService.leaveRoom(roomId, client.id);
    this.server.to(ChatGateway.roomName(roomId)).emit('users:update', {
      roomId,
      users: await this.chatService.getUsers(roomId),
    });
    this.server.to(ChatGateway.roomName(roomId)).emit('system', {
      roomId,
      content: `${client.data.email} left the room`,
    });
  }

  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: SendMessageDto,
  ): Promise<void> {
    const roomId = payload?.roomId;
    const email = client.data.email;
    const content =
      typeof payload?.content === 'string' ? payload.content.trim() : '';

    if (!roomId || !email) {
      client.emit('error', {
        message: 'Join a room before sending messages',
      });
      return;
    }
    if (!content) {
      client.emit('error', { message: 'Message content cannot be empty' });
      return;
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      client.emit('error', {
        message: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`,
      });
      return;
    }

    const message = await this.chatService.createMessage(
      roomId,
      email,
      content,
    );
    this.server.to(ChatGateway.roomName(roomId)).emit('message:new', message);
  }

  @SubscribeMessage('typing')
  handleTyping(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: TypingDto,
  ): void {
    const roomId = payload?.roomId;
    const email = client.data.email;
    if (!roomId || !email) {
      return;
    }
    this.server
      .to(ChatGateway.roomName(roomId))
      .except(client.id)
      .emit('typing', {
        roomId,
        email,
        isTyping: Boolean(payload.isTyping),
      });
  }

  private static normalizePeerEmail(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  }

  @SubscribeMessage('openDm')
  async handleOpenDm(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: OpenDmDto,
  ): Promise<void> {
    const email = client.data.email;
    const peerEmail = ChatGateway.normalizePeerEmail(payload?.peerEmail);
    if (!peerEmail) {
      client.emit('error', { message: 'peerEmail is required' });
      return;
    }
    if (peerEmail === email) {
      client.emit('error', { message: 'You cannot open a DM with yourself' });
      return;
    }
    const peer = await this.chatService.getUserByEmail(peerEmail);
    if (!peer) {
      client.emit('error', { message: 'User not found' });
      return;
    }
    const { pairKey, messages } =
      await this.chatService.getDirectMessageHistory(email, peerEmail);
    client.emit('dm:history', { pairKey, peerEmail, messages });
  }

  @SubscribeMessage('sendDm')
  async handleSendDm(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: SendDmDto,
  ): Promise<void> {
    const email = client.data.email;
    const peerEmail = ChatGateway.normalizePeerEmail(payload?.peerEmail);
    const content =
      typeof payload?.content === 'string' ? payload.content.trim() : '';

    if (!email || !peerEmail || peerEmail === email) {
      client.emit('error', { message: 'Choose a user to message' });
      return;
    }
    if (!content) {
      client.emit('error', { message: 'Message content cannot be empty' });
      return;
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      client.emit('error', {
        message: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`,
      });
      return;
    }
    const peer = await this.chatService.getUserByEmail(peerEmail);
    if (!peer) {
      client.emit('error', { message: 'User not found' });
      return;
    }

    const message = await this.chatService.createDirectMessage(
      email,
      peerEmail,
      content,
    );
    const pairKey = ChatService.dmKey(email, peerEmail);
    this.server
      .to(ChatGateway.userRoom(email))
      .emit('dm:new', { pairKey, message });
    this.server
      .to(ChatGateway.userRoom(peerEmail))
      .emit('dm:new', { pairKey, message });
  }

  @SubscribeMessage('dm:typing')
  handleDmTyping(
    @ConnectedSocket() client: ChatSocket,
    @MessageBody() payload: DmTypingDto,
  ): void {
    const email = client.data.email;
    const peerEmail = ChatGateway.normalizePeerEmail(payload?.peerEmail);
    if (!email || !peerEmail) {
      return;
    }
    const pairKey = ChatService.dmKey(email, peerEmail);
    this.server
      .to(ChatGateway.userRoom(peerEmail))
      .except(client.id)
      .emit('dm:typing', {
        pairKey,
        email,
        isTyping: Boolean(payload.isTyping),
      });
  }
}
