import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "whatsapp-chat-api",
    compatibilityDate: "2026-11-27",
    entrypoint,
    exports: {
      ChatRoom: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      CHAT_ROOM: bindings.durableObject({ worker: "whatsapp-chat-api", exportName: "ChatRoom" }),
    },
  },
});
