"""Consomme la file Redis `fatigue` et écrit le résultat dans Postgres.

Le nom de file et la forme du job sont définis dans
src/fatigue/fatigue-queue.service.ts.
"""

import asyncio
import logging
import os
import signal

import psycopg
from bullmq import Worker
from dotenv import load_dotenv

from .detector import Assessment, detect_fatigue

QUEUE_NAME = "fatigue"

logger = logging.getLogger("fatigue-worker")

# Upsert : un job rejoué après un crash réécrit la même ligne.
UPSERT = """
INSERT INTO "FatigueAssessment"
  ("activityId", status, reasons, freshness, "loadRatio", monotony, "computedAt")
VALUES
  (%s, %s::"FatigueStatus", %s::"FatigueReason"[], %s, %s, %s,
   now() AT TIME ZONE 'UTC')
ON CONFLICT ("activityId") DO UPDATE SET
  status = EXCLUDED.status,
  reasons = EXCLUDED.reasons,
  freshness = EXCLUDED.freshness,
  "loadRatio" = EXCLUDED."loadRatio",
  monotony = EXCLUDED.monotony,
  "computedAt" = EXCLUDED."computedAt"
"""


def save(database_url: str, activity_id: str, result: Assessment) -> bool:
    """Renvoie False si l'activité a été supprimée entre-temps."""
    try:
        # prepare_threshold=None : la connexion poolée de Neon (PgBouncer) ne
        # garantit pas les requêtes préparées d'une transaction à l'autre.
        with psycopg.connect(
            database_url, connect_timeout=15, prepare_threshold=None
        ) as connection:
            connection.execute(
                UPSERT,
                (
                    activity_id,
                    result.status,
                    result.reasons,
                    result.freshness,
                    result.load_ratio,
                    result.monotony,
                ),
            )
        return True
    except psycopg.errors.ForeignKeyViolation:
        return False


async def main() -> None:
    database_url = os.environ["DATABASE_URL"]
    redis_url = os.environ["REDIS_URL"]

    async def process(job, _token):
        activity_id = job.data["activityId"]
        result = detect_fatigue(job.data["points"])
        # psycopg synchrone dans un thread : sa version asynchrone ne supporte
        # pas la boucle asyncio par défaut de Windows.
        if await asyncio.to_thread(save, database_url, activity_id, result):
            logger.info("Activité %s : %s %s", activity_id, result.status, result.reasons)
        else:
            logger.warning("Activité %s supprimée, analyse ignorée", activity_id)

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: loop.call_soon_threadsafe(stop.set))

    worker = Worker(QUEUE_NAME, process, {"connection": redis_url, "concurrency": 2})
    worker.on("failed", lambda job, error: logger.error("Job %s en échec : %s", job.id, error))
    worker.on("error", lambda error, *_: logger.error("Erreur worker : %s", error))
    logger.info("En attente de jobs sur la file « %s »", QUEUE_NAME)

    await stop.wait()
    logger.info("Arrêt : fin des jobs en cours")
    await worker.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    # Cherche le .env en remontant depuis ce fichier : celui de l'API convient.
    load_dotenv()
    asyncio.run(main())
