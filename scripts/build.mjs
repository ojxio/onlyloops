import { fileURLToPath } from "node:url";
import { startBuild } from "./build-session.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const finish = startBuild();
finish();
