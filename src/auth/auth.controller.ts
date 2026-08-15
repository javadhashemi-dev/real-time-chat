import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { CredentialsDto } from './dto/credentials.dto';
import { AuthService, normalizeEmail, normalizePassword } from './auth.service';
import { JwtAuthGuard, LocalAuthGuard } from './auth.guard';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';

@UseGuards(ThrottlerGuard)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() body: CredentialsDto) {
    const email = normalizeEmail(body?.email);
    const password = normalizePassword(body?.password);
    return this.authService.register(email, password);
  }

  @UseGuards(LocalAuthGuard)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(
    @Req()
    req: Request & { user: { id: string; email: string; createdAt: Date } },
  ) {
    return this.authService.login(req.user);
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Headers('authorization') authorization?: string,
  ): Promise<void> {
    const token =
      typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length).trim()
        : '';
    if (token) {
      await this.authService.logout(token);
    }
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  getProfile(
    @Req()
    req: Request & { user: { id: string; email: string; createdAt: Date } },
  ) {
    return req.user;
  }
}
