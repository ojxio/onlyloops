import { existsSync } from "node:fs";
import { manageService, servicePaths } from "./feishu-service.js";
import { CliError } from "./ui/result.js";

/** Probe only the selected service. A listener exit code alone does not prove contention. */
export async function listenerCheck(profile: string, selector: string) {
  let status = "unknown";
  let evidence = "Service manager unavailable";
  try {
    const service = servicePaths(profile);
    if (!existsSync(service.file)) {
      status = "not_installed";
      evidence = "No OnlyLoops service installed for this bot";
    } else {
      const report = await manageService(service, "status");
      const state = /^Status: (.+)$/m.exec(report)?.[1];
      evidence = `Service state: ${state ?? "unknown"}`;
      if (state) status = ["active", "running"].includes(state) ? "running" : "inactive";
    }
  } catch { /* The API can still work on hosts without a user service manager. */ }
  return { message: "Check for a second listener on the same bot.", status, evidence,
    check_command: `onlyloops feishu status ${selector}`, fix: `onlyloops feishu stop ${selector}` };
}

export async function listenerFailure(profile: string, selector: string, identity: string) {
  const check = await listenerCheck(profile, selector);
  const conflict = check.status === "running";
  const doctor = `onlyloops feishu doctor ${identity}`;
  return new CliError(conflict ? "feishu_listener_conflict" : "feishu_listener_exited", conflict ? 6 : 1, [
    check,
    { message: "Verify bot identity and API access.", check_command: doctor, fix: `onlyloops feishu auth ${identity}` },
    { message: "Verify long connections and the im.message.receive_v1 event.", check_command: doctor, fix: "Enable message events and card.action.trigger in the developer console." },
    { message: "Check message permissions and availability.", check_command: doctor, fix: "Grant private message read access and publish the app version." },
  ], [check.check_command, doctor]);
}
