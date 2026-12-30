import { createRequire } from "node:module";
import { z } from "zod";

// The package's own name finds package.json from dist/ and dist-test/ alike.
const manifest: unknown = createRequire(import.meta.url)("ego-browser-mcp/package.json");

export const VERSION = z.object({ version: z.string().min(1) }).parse(manifest).version;
