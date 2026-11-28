import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "https://esm.sh/@supabase/supabase-js@2": path.resolve(
        __dirname,
        "tests/helpers/supabaseJsStub.js",
      ),
    },
  },
  test: {
    environment: "node",
    globals: true,
    include: ["tests/**/*.test.js"],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
