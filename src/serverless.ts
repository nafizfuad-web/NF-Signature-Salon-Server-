import type { Request, Response } from "express";
import { getServerConfig } from "./config/env";
import connectDB from "./config/db";
import createApp from "./app";

const config = getServerConfig();
const app = createApp(config);

function requestPath(req: Request): string {
    try {
        return new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
        return "/";
    }
}

export default async function serverlessHandler(
    req: Request,
    res: Response,
): Promise<void> {
    const pathname = requestPath(req);
    if (
        req.method === "OPTIONS" ||
        pathname === "/" ||
        pathname.startsWith("/uploads/")
    ) {
        app(req, res);
        return;
    }

    try {
        await connectDB(config.mongoUri);
    } catch (error) {
        console.error("Serverless database connection failed.", {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
        res.status(503).json({
            success: false,
            message: "The database is temporarily unavailable.",
        });
        return;
    }

    app(req, res);
}
