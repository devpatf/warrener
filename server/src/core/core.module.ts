import { Global, Module } from '@nestjs/common';
import { EventBus } from './event-bus';
import { SettingsService } from './settings.service';
import { TxService } from './tx.service';

@Global()
@Module({ providers: [EventBus, TxService, SettingsService], exports: [EventBus, TxService, SettingsService] })
export class CoreModule {}
