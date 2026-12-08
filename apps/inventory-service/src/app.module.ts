import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CacheModule } from '@nestjs/cache-manager';
import { ScheduleModule } from '@nestjs/schedule';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';
import { InternalTokenGuard } from '@ff14/internal-auth';
import { BaseMaterial, CharacterInventory, CraftClaim, CraftClaimItem, CrafterBulkDiscount, MaterialIngredient, PartMaterial, RetainerInventory, SubmarinePart, TrustedCrafterCode } from '@ff14/entities';
import { HealthController } from './health/health.controller';
import { InventoryModule } from './inventory/inventory.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),

    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => {
        const password = cfg.get<string>('POSTGRES_PASSWORD');
        if (!password) {
          throw new Error('POSTGRES_PASSWORD env var is required');
        }
        return {
          type: 'postgres',
          host:     cfg.get<string>('POSTGRES_HOST', 'localhost'),
          port:     cfg.get<number>('POSTGRES_PORT', 5432),
          database: cfg.get<string>('POSTGRES_DB', 'ff14_db'),
          username: cfg.get<string>('POSTGRES_USER', 'ff14'),
          password,
          entities: [BaseMaterial, CraftClaim, CraftClaimItem, CrafterBulkDiscount, MaterialIngredient, PartMaterial, SubmarinePart, CharacterInventory, RetainerInventory, TrustedCrafterCode],
          migrations: [join(__dirname, '../../..', 'packages/entities/dist/migrations/*.js')],
          migrationsRun: true,
          namingStrategy: new SnakeNamingStrategy(),
          synchronize: false,
          logging: process.env.NODE_ENV !== 'production',
        };
      },
    }),
    CacheModule.registerAsync({
      isGlobal: true,
      imports: [ConfigModule],
      inject: [ConfigService],
      // cache-manager v5: ttl is in MILLISECONDS
      useFactory: async () => ({ ttl: 30_000 }),
    }),

    ScheduleModule.forRoot(),
    InventoryModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: InternalTokenGuard,
    },
  ],
})
export class AppModule {}
