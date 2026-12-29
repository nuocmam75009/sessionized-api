import { Module } from '@nestjs/common';
import { FatigueQueueService } from './fatigue-queue.service';
import { TrainingLoadModule } from '../training-load/training-load.module';

@Module({
  imports: [TrainingLoadModule],
  providers: [FatigueQueueService],
  exports: [FatigueQueueService],
})
export class FatigueModule {}
