import { Module } from '@nestjs/common';
import { OverviewModule } from '../overview/overview.module';
import { PoliciesModule } from '../policies/policies.module';
import { UsersModule } from '../users/users.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';

@Module({ imports: [OverviewModule, PoliciesModule, UsersModule], controllers: [McpController], providers: [McpService] })
export class McpModule {}
