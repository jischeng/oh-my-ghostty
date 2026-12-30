// Only the dedicated Cloud environment supplies the isolated omgd host.
// Select by environment, never by a connection attempt: missing services
// in Cloud must fail their tests, and portable tests must not reach SSH.
import { homedir } from "os";
import { describe, test } from "nsh/test";

function isLiveSshEnv(): boolean {
  const envFlag = typeof process !== "undefined" ? process.env?.OMG_SSH_E2E : undefined;
  if (envFlag === "0") return false;
  if (envFlag === "1") return true;
  const home = homedir().replace(/\\/g, "/");
  return home.endsWith("/omg-dev/home");
}

const live = isLiveSshEnv();
export const cloudSshTest = live ? test : test.skip;
export const cloudSshSuite = live ? describe : describe.skip;
