// Starting the background viewer when the port holds something that is not one.

import { describe, expect, spyOn, test } from "bun:test";
import type { Config } from "../config";
import { ensureViewer } from "../viewer-process";
import { tempDir } from "./support";

describe.serial("ensureViewer", () => {
  test("ends the viewer it started when interrupted before it answers, then dies by the same signal", async () => {
    using root = tempDir();
    // Something else holds the port, so the viewer it starts never answers.
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not a viewer") });
    const config: Config = { root: root.path, port: other.port ?? 0, publicUrl: null, configDir: root.path };
    const listening = process.listenerCount("SIGINT");
    const killed = spyOn(process, "kill").mockImplementation(() => true);
    try {
      const started = ensureViewer(config);
      await Bun.sleep(150);
      process.emit("SIGINT", "SIGINT");
      expect(killed).toHaveBeenCalledWith(process.pid, "SIGINT");
      expect(process.listenerCount("SIGINT")).toBe(listening);
      // This process lives on here, so the wait runs out and says where to look.
      expect((await started)?.why).toMatch(/^the viewer could not be reached or started from here\. Its log is /);
    } finally {
      killed.mockRestore();
      other.stop(true);
    }
  }, 10_000);
});
