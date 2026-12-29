-- CreateEnum
CREATE TYPE "FatigueStatus" AS ENUM ('INSUFFICIENT_DATA', 'OK', 'WARNING', 'CRITICAL');

-- CreateEnum
CREATE TYPE "FatigueReason" AS ENUM ('LOW_FRESHNESS', 'LOAD_SPIKE', 'HIGH_MONOTONY');

-- CreateTable
CREATE TABLE "FatigueAssessment" (
    "activityId" TEXT NOT NULL,
    "status" "FatigueStatus" NOT NULL,
    "reasons" "FatigueReason"[],
    "freshness" DOUBLE PRECISION,
    "loadRatio" DOUBLE PRECISION,
    "monotony" DOUBLE PRECISION,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FatigueAssessment_pkey" PRIMARY KEY ("activityId")
);

-- AddForeignKey
ALTER TABLE "FatigueAssessment" ADD CONSTRAINT "FatigueAssessment_activityId_fkey" FOREIGN KEY ("activityId") REFERENCES "Activity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

