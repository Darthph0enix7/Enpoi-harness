// src/index.ts
var name = "enpoi-connections-tools";
var inject = ["tools"];
var READ_ONLY = {
  schema: { type: "object", additionalProperties: true },
  render: (_args, value) => [
    { type: "text", text: JSON.stringify(value, null, 2) }
  ]
};
function serviceOf(ctx, key) {
  return ctx.get(key);
}
function errorResult(message) {
  return { ok: false, error: message };
}
function apply(ctx) {
  const pairing = () => serviceOf(ctx, "connectionsService");
  const remote = () => serviceOf(ctx, "connections");
  const sync = () => serviceOf(ctx, "connections");
  ctx.tools.register({
    name: "connections_status",
    description: "Read this device's connection identity, advertised endpoints, paired devices, and the remote switch status. Read-only.",
    parameters: { type: "object", properties: {}, required: [] },
    output: READ_ONLY,
    isConcurrencySafe: () => true,
    async execute() {
      const pairs = pairing();
      const remoteService = remote();
      if (pairs === void 0 && remoteService === void 0) return errorResult("connections services are not mounted");
      return {
        ok: true,
        ...pairs === void 0 ? {} : { device: pairs.list() },
        ...remoteService === void 0 ? {} : { remote: await remoteService.status().catch(() => void 0) }
      };
    }
  });
  ctx.tools.register({
    name: "connections_invite",
    description: "Create a single-use pairing code (10 minutes) for another device to join. Mutating: ask by default.",
    parameters: { type: "object", properties: {}, required: [] },
    output: READ_ONLY,
    async execute() {
      const service = pairing();
      if (service === void 0) return errorResult("connections service is not mounted");
      return { ok: true, invite: await service.invite() };
    }
  });
  ctx.tools.register({
    name: "connections_join",
    description: "Join another device from its enpoi-pair:v1 code. The remote device must confirm; this call waits for the join answer.",
    parameters: {
      type: "object",
      properties: { token: { type: "string", description: "The enpoi-pair:v1 code." } },
      required: ["token"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = pairing();
      if (service === void 0) return errorResult("connections service is not mounted");
      const token = args.token;
      if (typeof token !== "string" || token === "") return errorResult("join needs a pairing code");
      return { ok: true, join: await service.join({ token }) };
    }
  });
  ctx.tools.register({
    name: "connections_pending",
    description: "List join requests waiting for this device to accept or deny, including the requesting device fingerprint. Read-only.",
    parameters: { type: "object", properties: {}, required: [] },
    output: READ_ONLY,
    isConcurrencySafe: () => true,
    async execute() {
      const service = pairing();
      if (service === void 0) return errorResult("connections service is not mounted");
      return { ok: true, pending: service.pending() };
    }
  });
  for (const action of ["accept", "deny"]) {
    ctx.tools.register({
      name: `connections_${action}`,
      description: `${action === "accept" ? "Accept" : "Deny"} one pending pairing request. Always raises a human approval card naming the device and fingerprint.`,
      parameters: {
        type: "object",
        properties: { requestId: { type: "string", description: "Pending request id from connections_pending." } },
        required: ["requestId"]
      },
      output: READ_ONLY,
      async execute(args, exec) {
        const service = pairing();
        if (service === void 0) return errorResult("connections service is not mounted");
        const requestId = args.requestId;
        if (typeof requestId !== "string" || requestId === "") return errorResult(`${action} needs a request id`);
        const request = service.pending().find((row) => row.requestId === requestId);
        if (request === void 0) return errorResult(`no pending request ${requestId}`);
        const approval = serviceOf(ctx, "approval");
        if (approval === void 0 || exec.agent === void 0) {
          return errorResult("pairing confirmation needs a human: the approval service is unavailable");
        }
        let outcome;
        try {
          outcome = await approval.request({
            agent: exec.agent,
            toolName: `connections_${action}`,
            ...exec.callId === void 0 ? {} : { callId: exec.callId },
            reason: `${action === "accept" ? "Accept" : "Deny"} pairing with ${request.deviceName} \u2014 fingerprint ${request.fingerprint}`,
            ...exec.signal === void 0 ? {} : { signal: exec.signal }
          });
        } catch {
          return errorResult("pairing confirmation was not answered; nothing changed");
        }
        if (outcome !== "allowed-once" && outcome !== "allowed-always" && outcome !== "allowed-always-broad") {
          return errorResult(`pairing ${action} was refused (${outcome})`);
        }
        return { ok: true, result: action === "accept" ? await service.accept({ requestId }) : await service.deny({ requestId }) };
      }
    });
  }
  ctx.tools.register({
    name: "connections_remove",
    description: "Remove one paired device locally; its inbound token stops working immediately. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: { deviceId: { type: "string" } },
      required: ["deviceId"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = sync();
      if (service === void 0) return errorResult("connections sync service is not mounted");
      const deviceId = args.deviceId;
      if (typeof deviceId !== "string" || deviceId === "") return errorResult("remove needs a device id");
      return { ok: true, result: await service.remove({ deviceId }) };
    }
  });
  ctx.tools.register({
    name: "connections_rename",
    description: "Rename one paired device's local alias. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: { deviceId: { type: "string" }, name: { type: "string" } },
      required: ["deviceId", "name"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = pairing();
      if (service === void 0) return errorResult("connections service is not mounted");
      const { deviceId, name: name2 } = args;
      if (typeof deviceId !== "string" || deviceId === "" || typeof name2 !== "string" || name2 === "") {
        return errorResult("rename needs a device id and a name");
      }
      return { ok: true, result: await service.rename({ deviceId, name: name2 }) };
    }
  });
  ctx.tools.register({
    name: "connections_sync_status",
    description: "Read the selective-sync matrix, pins, conflicts, pending deletions, and the last log rows. Read-only.",
    parameters: { type: "object", properties: {}, required: [] },
    output: READ_ONLY,
    isConcurrencySafe: () => true,
    async execute() {
      const service = sync();
      if (service === void 0) return errorResult("connections sync service is not mounted");
      return { ok: true, status: service.syncStatus() };
    }
  });
  ctx.tools.register({
    name: "connections_sync_set",
    description: "Set one pair/category sync direction, and optionally the provider-key or standing-grant toggle. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: {
        deviceId: { type: "string" },
        category: { type: "string", description: "A sync category id, e.g. providers, skills, mcp, permissions." },
        mode: { type: "string", enum: ["off", "send", "receive", "both"] },
        withKeys: { type: "boolean", description: "Optional provider-key transfer toggle." },
        withGrants: { type: "boolean", description: "Optional standing-permission-grant transfer toggle." }
      },
      required: ["deviceId", "category", "mode"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = sync();
      if (service === void 0) return errorResult("connections sync service is not mounted");
      const input = args;
      if (typeof input.deviceId !== "string" || typeof input.category !== "string" || typeof input.mode !== "string") {
        return errorResult("sync set needs deviceId, category, and mode");
      }
      let status = await service.syncSetMode({ deviceId: input.deviceId, category: input.category, mode: input.mode });
      if (typeof input.withKeys === "boolean" && service.syncSetKeys !== void 0) {
        status = await service.syncSetKeys({ deviceId: input.deviceId, enabled: input.withKeys });
      }
      if (typeof input.withGrants === "boolean" && service.syncSetGrants !== void 0) {
        status = await service.syncSetGrants({ deviceId: input.deviceId, enabled: input.withGrants });
      }
      return { ok: true, status };
    }
  });
  ctx.tools.register({
    name: "connections_sync_now",
    description: "Pull then push selective sync now, for one pair or every pair. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: { deviceId: { type: "string", description: "Optional pair id; omit for every pair." } },
      required: []
    },
    output: READ_ONLY,
    async execute(args) {
      const service = pairing();
      if (service === void 0) return errorResult("connections service is not mounted");
      const deviceId = args.deviceId;
      return { ok: true, status: await service.syncNow(typeof deviceId === "string" && deviceId !== "" ? { deviceId } : {}) };
    }
  });
  ctx.tools.register({
    name: "connections_sync_resolve",
    description: "Resolve one sync conflict by keeping mine, taking theirs, or keeping both where meaningful. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: {
        deviceId: { type: "string" },
        id: { type: "string", description: "Conflict id." },
        choice: { type: "string", enum: ["mine", "theirs", "both"] }
      },
      required: ["deviceId", "id", "choice"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = sync();
      if (service === void 0) return errorResult("connections sync service is not mounted");
      const { deviceId, id, choice } = args;
      if (typeof deviceId !== "string" || typeof id !== "string" || choice !== "mine" && choice !== "theirs" && choice !== "both") {
        return errorResult("sync resolve needs deviceId, id, and choice mine|theirs|both");
      }
      return { ok: true, status: await service.syncResolve({ deviceId, id, choice }) };
    }
  });
  ctx.tools.register({
    name: "connections_remote_set",
    description: "Turn the LAN remote connection on or off. The listener needs a managed Host restart. Mutating: ask by default.",
    parameters: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"]
    },
    output: READ_ONLY,
    async execute(args) {
      const service = remote();
      if (service === void 0) return errorResult("the remote connections service is not mounted");
      const enabled = args.enabled;
      if (typeof enabled !== "boolean") return errorResult("remote set needs an enabled boolean");
      return { ok: true, status: await service.setRemote(enabled) };
    }
  });
}
export {
  apply,
  inject,
  name
};
