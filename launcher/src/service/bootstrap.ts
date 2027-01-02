import * as fs from "fs";
import * as http from "http";

import releaseKey from "../../../tools/launcher-release-public-key.pem?raw";
import { LAUNCHER_RECORD, SERVICE_UPDATE_PATH } from "../shared/serviceUpdate";
import type { StoredLauncher } from "../shared/storedLauncher";
import { readStoredLauncher } from "../shared/storedLauncher";
import { isVersion } from "../shared/versions";

import * as installed from "./index";
import openHomeStore from "./openHomeStore";
import { LAUNCHER_APP_ID, LOOPBACK_HOST, WATCHER_PORT } from "./protocol";
import { verifyService } from "./verifyService";

type Stores = Parameters<Parameters<typeof openHomeStore>[1]>;
type Running = ReturnType<typeof installed.startHosted>;
declare const tizen: NonNullable<Parameters<typeof openHomeStore>[0]> & {
  application: { getAppInfo(id: string): { installDate: Date; version: string } };
};

const UNAVAILABLE = 503;
const OK = 200;
const STORE_TIMEOUT_MS = 5000;
const START_CHECK_MS = 1000;
// The TV can stop the service at any time, so one interrupted start is not enough to give up.
const MAX_INTERRUPTED_STARTS = 2;
const APP_INFO_RETRIES = 10;
const APP_INFO_RETRY_MS = 1000;
let server: http.Server | undefined;
let stop: (() => void) | undefined;

// Null when the TV doesn't say, which can happen while it starts up.
const readInstalled = () => {
  try {
    const info = tizen.application.getAppInfo(LAUNCHER_APP_ID);
    return Number(info.installDate) > 0 && isVersion(info.version) ? info : null;
  } catch {
    return null;
  }
};

const loadUpdate = (root: string, stored: StoredLauncher, info: NonNullable<ReturnType<typeof readInstalled>>) => {
  if (Number(info.installDate) !== stored.installedAt) {
    throw new Error("The installed launcher has changed");
  }
  const folder = root + "/launcher/" + stored.version + "/";
  verifyService(folder, stored.version, info.version, releaseKey);
  // A crash during module evaluation must not loop at the next boot.
  const marker = folder + "service-starting";
  const descriptor = fs.openSync(marker, "a");
  try {
    if (fs.fstatSync(descriptor).size >= MAX_INTERRUPTED_STARTS) {
      throw new Error("The stored service keeps stopping while it starts");
    }
    fs.writeSync(descriptor, "x");
  } finally {
    fs.closeSync(descriptor);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Only load the verified versioned module.
  const watcher = require(folder + "service/index.js") as typeof installed;
  if (typeof watcher.startHosted !== "function" || typeof watcher.onExit !== "function") {
    throw new Error("Missing service entry");
  }
  return { watcher, confirm: () => fs.unlinkSync(marker) };
};

const createHost = (
  stores: Stores,
  reply: (ok: boolean, version: string | null) => void,
  temporarySession?: ReturnType<Running["snapshot"]>,
) => {
  const [, , open, root] = stores;
  const record = open?.(LAUNCHER_RECORD);
  const read = () => record && readStoredLauncher({ getItem: () => record.getValue("") });
  let active: Running | undefined;
  let current = installed;
  let version: string | null = null;
  let checking: ReturnType<typeof setTimeout> | undefined;
  let cancelStart: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let bootVersion: string | null = null;
  const done = (ok: boolean) => reply(ok, version);

  // Only the private record selects code. The HTTP caller cannot supply a version or a path.
  const sync = () => {
    if (checking || retry) {
      return;
    }
    const saved = read();
    // A concurrent record write can leave a short read. Never drop a running update for that.
    if (active && !saved) {
      done(false);
      return;
    }
    const stored = saved?.service && !saved.failed ? saved : null;
    const target = stored?.version ?? null;
    if (!active) {
      bootVersion = target;
      retries = APP_INFO_RETRIES;
    } else if (target !== bootVersion) {
      bootVersion = null;
    }
    if (active && version === target) {
      done(true);
      return;
    }
    const info = stored && readInstalled();
    if (stored && !info) {
      // Keep the update. At startup the installed Watcher runs until the TV answers.
      if (!active) {
        active = installed.startHosted(stores, temporarySession);
      }
      if (bootVersion && retries > 0) {
        retries--;
        retry = setTimeout(() => {
          retry = undefined;
          sync();
        }, APP_INFO_RETRY_MS);
        return;
      }
      done(false);
      return;
    }
    const previous = current;
    const session = active?.snapshot() ?? temporarySession;
    const reject = () => {
      // During a live install the UI still owns the previous record. At boot only the
      // installed pair is guaranteed to be present.
      if (stored && bootVersion === stored.version && record) {
        bootVersion = null;
        try {
          const latest = read();
          if (latest?.version === stored.version && latest.installedAt === stored.installedAt) {
            record.setValue("", JSON.stringify({ ...latest, failed: true }));
          }
        } catch {
          /* An interrupted start still leaves its marker. */
        }
      }
      if (!active) {
        active = previous.startHosted(stores, session);
      }
      done(false);
    };
    try {
      if (stored && !root) {
        throw new Error("Private storage unavailable");
      }
      const update = stored && info && root ? loadUpdate(root, stored, info) : null;
      const next = update?.watcher ?? installed;
      active?.stop();
      active = undefined;
      const rollback = () => {
        const latest = active?.snapshot() ?? session;
        next.onExit();
        active = previous.startHosted(stores, latest);
        reject();
      };
      try {
        active = next.startHosted(stores, session);
      } catch {
        rollback();
        return;
      }
      if (!update) {
        current = installed;
        version = null;
        done(true);
        return;
      }
      // Continue serving requests while checking that the new Watcher actually runs.
      const complete = (failed: boolean) => {
        if (!checking) {
          return;
        }
        clearTimeout(checking);
        checking = undefined;
        cancelStart = undefined;
        try {
          if (failed || !active?.ready()) {
            throw new Error("Watcher did not start");
          }
          update.confirm();
        } catch {
          rollback();
          return;
        }
        version = target;
        bootVersion = null;
        current = next;
        done(true);
      };
      cancelStart = () => complete(true);
      checking = setTimeout(() => complete(false), START_CHECK_MS);
    } catch {
      reject();
    }
  };
  return {
    sync,
    snapshot: () => active?.snapshot(),
    handle(req: http.IncomingMessage, res: http.ServerResponse) {
      try {
        active?.handleRequest(req, res);
      } catch (error) {
        if (!cancelStart) {
          throw error;
        }
        // Do not replay a request that could already have launched an app.
        cancelStart();
        if (!res.headersSent) {
          res.writeHead(UNAVAILABLE);
        }
        res.end();
      }
    },
    stop() {
      clearTimeout(retry);
      clearTimeout(checking);
      checking = undefined;
      cancelStart = undefined;
      active?.stop();
    },
  };
};

export const onStart = () => {
  if (server) {
    return;
  }
  let host: ReturnType<typeof createHost> | undefined;
  // The page can ask for activation before either storage or app info is ready.
  // Wait for the final result so it can read the failure record before falling back.
  let opening = true;
  let waiting: http.ServerResponse | undefined;
  const reply = (ok: boolean, version: string | null) => {
    if (waiting && !opening) {
      const response = waiting;
      waiting = undefined;
      response.writeHead(ok ? OK : UNAVAILABLE, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ version }));
    }
  };
  const listener = http.createServer((req, res) => {
    if (host) {
      if (req.url !== SERVICE_UPDATE_PATH || req.method !== "POST") {
        return host.handle(req, res);
      }
      if (!waiting) {
        waiting = res;
        res.once("close", () => {
          if (waiting === res) {
            waiting = undefined;
          }
        });
        if (!opening) {
          host.sync();
        }
        return;
      }
    }
    res.writeHead(UNAVAILABLE);
    res.end();
  });
  server = listener;
  listener.on("error", () => {
    if (server === listener) {
      onExit();
    }
  });
  listener.on("listening", () => {
    const ready = (...stores: Stores) => {
      if (server !== listener) {
        return;
      }
      clearTimeout(timeout);
      // Keep commands accepted by the temporary Watcher while private storage was opening.
      const session = host?.snapshot();
      host?.stop();
      host = createHost(stores, reply, session);
      host.sync();
      stop = () => {
        opening = false;
        reply(false, null);
        host?.stop();
      };
    };
    const timeout = setTimeout(() => ready(null, true), STORE_TIMEOUT_MS);
    openHomeStore(typeof tizen === "undefined" ? null : tizen, (...stores) => {
      opening = false;
      ready(...stores);
    });
  });
  listener.listen(WATCHER_PORT, LOOPBACK_HOST);
};
export const onRequest = () => {};
export const onExit = () => {
  stop?.();
  stop = undefined;
  server?.close();
  server = undefined;
};
