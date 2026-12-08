import { Controller, Get, UseInterceptors } from '@nestjs/common';
import { CacheInterceptor, CacheTTL } from '@nestjs/cache-manager';
import { AboutService } from './about.service';

@Controller('about')
@UseInterceptors(CacheInterceptor)
@CacheTTL(15 * 60_000) // 15 min — public stats page, staleness is fine (ms!)
export class AboutController {
  constructor(private readonly svc: AboutService) {}

  @Get()
  getStats() {
    return this.svc.getStats();
  }
}
