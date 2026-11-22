import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { OverviewService } from './overview.service';

@ApiTags('overview')
@Controller('api/v1/overview')
export class OverviewController {
  constructor(private readonly svc: OverviewService) {}

  @Get()
  overview() {
    return this.svc.overview();
  }
}
