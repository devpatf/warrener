import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators';
import { VERSION } from '../version';

@ApiTags('health')
@Controller('api/v1/health')
export class HealthController {
  @Public()
  @Get()
  health() {
    return { status: 'ok', version: VERSION };
  }
}
