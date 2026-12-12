// Settings shared by the server and the CLI. Flags win over environment
// variables, which win over defaults.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ConfigError } from "./errors";

export interface Config {
  /** Real path of the artifact root. Nothing outside it is ever served. */
  root: string;
  port: number;
  /**
   * Base URL used in printed links, e.g. a Tailscale HTTPS address, so links
   * open from a phone. The server itself always listens on loopback.
   */
  publicUrl: string | null;
  configDir: string;
}

/** The options that override the environment, by their names on the command line. */
export interface ConfigFlags {
  root?: string;
  port?: string;
  "public-url"?: string;
  config?: string;
}

export function loadConfig(flags: ConfigFlags): Config {
  const rootInput = flags.root ?? process.env.KEYLIGHT_ROOT ?? resolve(homedir(), "Artifacts");
  const rootPath = resolve(rootInput.replace(/^~(?=\/|$)/, homedir()));
  const port = Number(flags.port ?? process.env.KEYLIGHT_PORT ?? 4747);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`Invalid port: ${port}`);
  const publicUrl = (flags["public-url"] ?? process.env.KEYLIGHT_PUBLIC_URL ?? "").replace(/\/+$/, "") || null;
  const configHome = process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config");
  const configDir = resolve(
    (flags.config ?? process.env.KEYLIGHT_CONFIG ?? resolve(configHome, "keylight")).replace(/^~(?=\/|$)/, homedir()),
  );
  return { root: existsSync(rootPath) ? realpathSync(rootPath) : rootPath, port, publicUrl, configDir };
}

export function localUrl(config: Config): string {
  return `http://localhost:${config.port}`;
}
