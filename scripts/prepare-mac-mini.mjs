import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const scripts = path.join(repo, "plugins", "whatsapp-relay", "scripts");
function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function prepareAgents(homeDir) {
  const config = path.join(homeDir, ".config", "whatsapp-relay");
  const output = path.join(config, "launchd");
  const envFile = path.join(config, "mini.env");
  const logs = path.join(homeDir, "Library", "Logs", "whatsapp-relay");

  await fs.mkdir(output, { recursive: true, mode: 0o700 });
  await fs.mkdir(logs, { recursive: true, mode: 0o700 });
  for (const [name, entry] of [["sync", "sync-daemon.mjs"], ["remote", "remote-server.mjs"]]) {
    const label = "com.whatsapp-relay." + name;
    const log = path.join(logs, name + ".log");
    const handle = await fs.open(log, "a", 0o600);
    await handle.close();
    const args = [process.execPath, "--env-file=" + envFile, path.join(scripts, entry)];
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(a => "<string>" + xml(a) + "</string>").join("")}</array>
<key>WorkingDirectory</key><string>${xml(repo)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
    await fs.writeFile(path.join(output, label + ".plist"), plist, {mode: 0o600});
  }
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = await prepareAgents(os.homedir());
  console.log("Prepared two launch agents in " + output);
  console.log("Follow docs/mac-mini.md to activate them at cutover.");
}
