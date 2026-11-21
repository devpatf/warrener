import { Global, Module } from '@nestjs/common';
import { IpamService } from '../ipam/ipam.service';
import { NetworksController } from './networks.controller';
import { NetworksService } from './networks.service';

@Global()
@Module({ controllers: [NetworksController], providers: [NetworksService, IpamService], exports: [NetworksService, IpamService] })
export class NetworksModule {}
