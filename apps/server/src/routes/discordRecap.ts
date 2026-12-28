import { Router } from "express";

import {
  DiscordWebhookNotConfiguredError,
  sendDiscordRecap,
} from "../tools/discordRecap";
import { logger } from "../tools/logger";
import { admin, logged } from "../tools/middleware";
import { LoggedRequest } from "../tools/types";

/**
 * Manual Discord recap trigger, mounted at /discord-recap.
 * Admin-only: it posts to the configured webhook for the requesting user,
 * which doubles as a way to verify DISCORD_WEBHOOK_URL is set up right.
 */
export const router = Router();

router.post("/test", logged, admin, async (req, res) => {
  const { user } = req as LoggedRequest;
  try {
    const recap = await sendDiscordRecap(user);
    res.status(200).send({ sent: true, recap });
  } catch (error) {
    if (error instanceof DiscordWebhookNotConfiguredError) {
      res
        .status(400)
        .send({
          code: "DISCORD_WEBHOOK_NOT_CONFIGURED",
          message: "Set DISCORD_WEBHOOK_URL on the server to enable the recap",
        });
      return;
    }
    logger.error("[DiscordRecap] test send failed", error);
    res
      .status(502)
      .send({
        code: "DISCORD_WEBHOOK_FAILED",
        message:
          error instanceof Error ? error.message : "Discord webhook failed",
      });
  }
});
