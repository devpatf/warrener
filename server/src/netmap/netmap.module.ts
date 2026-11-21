import { Global, Module } from '@nestjs/common';
import { NetmapService } from './netmap.service';

@Global()
@Module({ providers: [NetmapService], exports: [NetmapService] })
export class NetmapModule {}
