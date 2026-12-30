import { resolveSocketPath } from "@armorantigravity/protocol/socket";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { homedir } from "node:os";
import { daemonAsker } from "./daemon-client.ts";
import { createServer } from "./server.ts";

const socketPath = resolveSocketPath(process.env, homedir());
const server = createServer(daemonAsker(socketPath), "0.0.0");
await server.connect(new StdioServerTransport());
