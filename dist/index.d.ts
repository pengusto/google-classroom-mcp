#!/usr/bin/env node
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
export declare class GoogleClassroomServer {
    private server;
    private classroom?;
    private drive?;
    private slides?;
    constructor();
    private initApis;
    private registerTools;
    /** Sends MCP log messages and, when the client asked for progress, progress notifications. */
    private reporterFor;
    private callTool;
    private mapAttachments;
    private parseDueDateTime;
    private loadRoster;
    private handleToolCall;
    run(transport?: Transport): Promise<void>;
}
//# sourceMappingURL=index.d.ts.map