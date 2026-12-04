// src/index.ts
import { applyConnections, ConnectionsConfigSchema } from "@deepseek-ai/dsh-api-peer";
var name = "enpoi-connections";
var inject = [];
var Config = ConnectionsConfigSchema;
var apply = applyConnections;
export {
  Config,
  apply,
  inject,
  name
};
