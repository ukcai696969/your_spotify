import { rm } from "fs/promises";

import { Types } from "mongoose";

import { getUserFromField } from "../../database";
import {
  createImporterState,
  getImporterState,
  setImporterStateStatus,
} from "../../database/queries/importer";
import { User } from "../../database/schemas/user";
import { logger } from "../logger";
import { Metrics } from "../metrics";
import { clearCache } from "./cache";
import { FullPrivacyImporter } from "./full_privacy";
import { PrivacyImporter } from "./privacy";
import {
  HistoryImporter,
  ImporterStateFromType,
  ImporterStateType,
} from "./types";

const importers: {
  [typ in ImporterStateType]: (user: User) => HistoryImporter<typ>;
} = {
  privacy: (user: User) => new PrivacyImporter(user),
  "full-privacy": (user: User) => new FullPrivacyImporter(user),
} as const;

const userImporters: { [userId: string]: HistoryImporter<any> } = {};

export function canUserImport(userId: string) {
  return !(userId in userImporters);
}
/**
 * Remove uploaded import files, idempotently: rm force, per-file
 * catch. Cleanup failures are logged, never thrown — they must not
 * flip a successful import to failure or break a cleanup request.
 */
export async function cleanupUploadFiles(filePaths: unknown) {
  if (!Array.isArray(filePaths)) {
    return;
  }
  await Promise.all(
    filePaths
      .filter((f): f is string => typeof f === "string")
      .map(async (f) => {
        try {
          await rm(f, { force: true });
        } catch (error) {
          logger.warn(`Failed to remove import upload ${f}`, error);
        }
      }),
  );
}

export async function cleanupImport(existingStateId: string) {
  const importState = await getImporterState(existingStateId);
  if (!importState) {
    return;
  }
  const { type, status } = importState;
  if (status !== "failure") {
    return;
  }
  // Delete the files BEFORE marking failure-removed: if deletion (or
  // the process) fails midway, the state is still "failure" and
  // cleanup can be retried, instead of orphaned uploads behind a
  // state that refuses further cleanup.
  const instanceClass = importers[type];
  if (!instanceClass) {
    await cleanupUploadFiles(importState.metadata);
  } else {
    // The owning user is importState.user, not the state document's
    // own _id (looking the user up by the state id never matched, so
    // cleanup silently never deleted anything).
    const user = await getUserFromField("_id", importState.user, false).catch(
      () => null,
    );
    if (!user) {
      await cleanupUploadFiles(importState.metadata);
    } else {
      const instance = instanceClass(user);
      try {
        await instance.cleanup(importState.metadata);
      } catch (error) {
        logger.warn("Import cleanup failed; uploads may remain in /tmp", error);
        await cleanupUploadFiles(importState.metadata);
      }
    }
  }
  await setImporterStateStatus(existingStateId, "failure-removed");
}

export async function runImporter<T extends ImporterStateType>(
  existingStateId: string | null,
  name: T,
  userId: string,
  requiredInitData: ImporterStateFromType<T>["metadata"],
  initDone: (success: boolean) => void,
) {
  // initDone must fire exactly once on every path: the route holds
  // the HTTP response open until it does, so a throw in any early
  // lookup (user, importer class, state) before the old try block
  // hung the request forever and leaked the uploads.
  let initDoneFired = false;
  const fireInitDone = (success: boolean) => {
    if (!initDoneFired) {
      initDoneFired = true;
      initDone(success);
    }
  };
  let instance: HistoryImporter<T> | null = null;
  let registered = false;
  let existingState: ImporterStateFromType<T> | null = null;
  let statePersisted = Boolean(existingStateId);
  const failMetric = () =>
    Metrics.importsTotal
      .labels({ status: "failure", user: userId, type: name })
      .inc();
  try {
    const user = await getUserFromField(
      "_id",
      new Types.ObjectId(userId),
      true,
    );
    if (!user) {
      logger.error(`User with id ${userId} was not found`);
      failMetric();
      if (!existingStateId) {
        await cleanupUploadFiles(requiredInitData);
      }
      return fireInitDone(false);
    }
    const importerClass = importers[name];
    if (!importerClass) {
      logger.error(`${name} importer was not found`);
      failMetric();
      if (!existingStateId) {
        await cleanupUploadFiles(requiredInitData);
      }
      return fireInitDone(false);
    }
    // The Extended-history importer is file-first (zero Spotify
    // calls), so it must not fail for a missing/expired Spotify
    // token; the enrichment worker picks the tracks up once any user
    // has tokens.
    if (name !== "full-privacy" && (!user.accessToken || !user.refreshToken)) {
      logger.error(
        `User ${user.username} has no accessToken or no refreshToken`,
      );
      failMetric();
      if (!existingStateId) {
        await cleanupUploadFiles(requiredInitData);
      }
      return fireInitDone(false);
    }
    instance = importerClass(user) as unknown as HistoryImporter<T>;
    if (userId in userImporters) {
      if (!existingStateId) {
        await cleanupUploadFiles(requiredInitData);
      }
      return fireInitDone(false);
    }
    userImporters[userId] = instance;
    registered = true;
    clearCache(userId);
    if (existingStateId) {
      existingState = (await getImporterState<T>(existingStateId)) ?? null;
    }
    const initedMetadata = await instance.init(existingState, requiredInitData);
    if (!initedMetadata) {
      // Init failure unlinks the uploads: a fresh upload that cannot
      // be parsed will never become importable, and a failed retry's
      // stored files are removed with its state.
      if (existingState) {
        await setImporterStateStatus(existingState._id.toString(), "failure");
        await cleanupImport(existingState._id.toString());
      } else {
        await cleanupUploadFiles(requiredInitData);
      }
      return fireInitDone(false);
    }
    if (existingState) {
      await setImporterStateStatus(existingState._id.toString(), "progress");
    }
    if (!existingState) {
      const data = {
        type: name,
        current: 0,
        total: initedMetadata.total,
        metadata: requiredInitData,
        status: "progress",
      } as ImporterStateFromType<T>;
      existingState = (await createImporterState(
        userId,
        data,
      )) as any as ImporterStateFromType<T>;
      statePersisted = true;
    }
    fireInitDone(true);
    await instance.run(existingState._id.toString());
    // Success is recorded before cleanup, and cleanup failures are
    // swallowed (logged): removing temp uploads must never flip a
    // successful import to failure.
    await setImporterStateStatus(existingState._id.toString(), "success");
    Metrics.importsTotal
      .labels({ status: "success", user: userId, type: name })
      .inc();
    try {
      await instance.cleanup(requiredInitData);
    } catch (cleanupError) {
      logger.warn(
        "Import succeeded but upload cleanup failed; files may remain in /tmp",
        cleanupError,
      );
      await cleanupUploadFiles(requiredInitData);
    }
  } catch (e) {
    if (existingState && statePersisted) {
      // Run failure: metadata/files are kept so the import can be
      // retried from the stored position.
      await setImporterStateStatus(
        existingState._id.toString(),
        "failure",
      ).catch((statusError) =>
        logger.error("Failed to mark import state as failure", statusError),
      );
      failMetric();
    } else if (!existingStateId) {
      // Nothing was persisted to retry from: do not leak the uploads,
      // whatever stage failed.
      failMetric();
      await cleanupUploadFiles(requiredInitData).catch((cleanupError) =>
        logger.warn("Failed to remove import uploads", cleanupError),
      );
    } else {
      failMetric();
    }
    logger.error(e);
    logger.error(
      "This import failed, but metadata is kept so that you can retry it later in the settings",
    );
    // The route is still waiting if we failed before init completed.
    fireInitDone(false);
  } finally {
    // Only unregister our own instance: an early ALREADY_IMPORTING
    // return must not evict the import that is actually running.
    // Also when init fails, otherwise the user stays in
    // userImporters and every later import is refused until restart.
    if (registered && userImporters[userId] === instance) {
      clearCache(userId);
      delete userImporters[userId];
    }
  }
}
