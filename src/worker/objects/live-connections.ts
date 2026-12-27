export type Viewer = {
    userId: number;
    sessionEnds: number;
    until: number;
};

const MAX_OWN_CONNECTIONS = 5;
const MAX_CONNECTIONS = 40;
const CLOSED = 4000;
const UNEXPECTED_MESSAGE = 1008;

export class LiveConnections {
    readonly #ctx: DurableObjectState;

    constructor(ctx: DurableObjectState) {
        this.#ctx = ctx;
    }

    open(viewer: Viewer, version: string): WebSocket | null {
        const open = this.#open();
        const own = open.filter(({ viewer: { userId } }) => userId === viewer.userId);
        if (open.length >= MAX_CONNECTIONS || own.length >= MAX_OWN_CONNECTIONS) return null;
        const { 0: client, 1: server } = new WebSocketPair();
        this.#ctx.acceptWebSocket(server);
        server.serializeAttachment(viewer);
        this.#ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
        server.send(version);
        return client;
    }

    send(version: string): void {
        for (const { socket } of this.#open()) socket.send(version);
    }

    close(userId?: number): void {
        for (const { socket, viewer } of this.#open()) {
            if (userId === undefined || viewer.userId === userId) socket.close(CLOSED);
        }
    }

    refuseMessage(socket: WebSocket): void {
        socket.close(UNEXPECTED_MESSAGE);
    }

    nextCheck(): number | null {
        const times = this.#open().map(({ viewer }) => checkedUntil(viewer));
        return times.length > 0 ? Math.min(...times) : null;
    }

    async check(allowedUntil: (userId: number) => Promise<number | null>): Promise<void> {
        const due = this.#open().filter(({ viewer }) => checkedUntil(viewer) <= Date.now());
        for (const userId of new Set(due.map(({ viewer }) => viewer.userId))) {
            const until = await allowedUntil(userId);
            for (const { socket, viewer } of this.#open()) {
                if (viewer.userId !== userId) continue;
                if (until !== null && viewer.sessionEnds > Date.now()) {
                    socket.serializeAttachment({
                        ...viewer,
                        until,
                    } satisfies Viewer);
                } else socket.close(CLOSED);
            }
        }
    }

    #open(): { socket: WebSocket; viewer: Viewer }[] {
        return this.#ctx
            .getWebSockets()
            .filter(({ readyState }) => readyState === WebSocket.OPEN)
            .map((socket) => ({
                socket,
                viewer: socket.deserializeAttachment() as Viewer,
            }));
    }
}

const checkedUntil = ({ until, sessionEnds }: Viewer): number => Math.min(until, sessionEnds);
