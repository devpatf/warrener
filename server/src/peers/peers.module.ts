import { Global, Module } from '@nestjs/common';
import { AgentController } from '../agent-api/agent.controller';
import { AgentGuard } from '../agent-api/agent.guard';
import { EnrollmentController } from '../enrollment/enrollment.controller';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { GatewaysController } from '../gateways/gateways.controller';
import { GatewaysService } from '../gateways/gateways.service';
import { RoutesController } from '../routes/routes.controller';
import { RoutesService } from '../routes/routes.service';
import { MeController, PeersController } from './peers.controller';
import { PeersService } from './peers.service';
import { ConfigPeersService } from './config-peers.service';

/** Peers, gateways, enrollment keys, routes and the agent API (tightly coupled by enrollment). */
@Global()
@Module({
  controllers: [PeersController, MeController, GatewaysController, EnrollmentController, RoutesController, AgentController],
  providers: [PeersService, ConfigPeersService, GatewaysService, EnrollmentService, RoutesService, AgentGuard],
  exports: [PeersService, ConfigPeersService, GatewaysService, EnrollmentService, RoutesService],
})
export class PeersModule {}
